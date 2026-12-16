// 在裝置上即時預覽開機畫面：檔案只傳到裝置 RAM 並在 TFT 循環播放，確認後才寫入 Flash。
// 預覽從 start() 開始，持續把每次修改傳到裝置，直到 stop()、save() 或連線中斷。
// 裝置超過 15 秒沒收到預覽命令就結束預覽，所以預覽期間定時查詢一次狀態；
// 傳送偶爾失敗或裝置自行結束預覽時自動重送，連續失敗才放棄。
import { BootLogoError, fitBootLogo } from './boot-logo.mjs?v=20261216-device-preview';

export const LOGO_PREVIEW_HEARTBEAT_MS = 3000;
export const LOGO_PREVIEW_RETRY_MS = 1000;
export const LOGO_PREVIEW_MAX_FAILURES = 3;

// 重送也不會成功的錯誤：韌體不支援、電量不足、檔案連一幀都放不下。
const fatal = error => error instanceof BootLogoError && [3, 4, 11].includes(error.code);

// client：BootLogoClient。onUpdate(shown)：裝置換上新的預覽檔案；
// onRetry(error)：傳送失敗，稍後自動重送；onLost(error)：預覽因錯誤結束。
export class LogoPreview {
  #client;
  #onUpdate;
  #onRetry;
  #onLost;
  #heartbeatMs;
  #retryMs;
  #queue = Promise.resolve();
  #pending = Promise.resolve();
  #timer;
  #retryTimer;
  #active = false;
  #ready = false;
  #saving = false;
  #heartbeatQueued = false;
  #sendQueued = false;
  #failures = 0;
  #capacity = 0;
  #wanted = null;
  #shown = null;

  constructor(client, {
    onUpdate = () => {}, onRetry = () => {}, onLost = () => {},
    heartbeatMs = LOGO_PREVIEW_HEARTBEAT_MS, retryMs = LOGO_PREVIEW_RETRY_MS,
  } = {}) {
    this.#client = client;
    this.#onUpdate = onUpdate;
    this.#onRetry = onRetry;
    this.#onLost = onLost;
    this.#heartbeatMs = heartbeatMs;
    this.#retryMs = retryMs;
  }

  // 從 start() 開始到結束預覽為止都是 true，包括第一個檔案還在傳送時。
  get active() { return this.#active; }
  // { source, file, frames, truncated }：source 是編輯器的完整檔案，file 是實際傳到裝置的檔案。
  get shown() { return this.#shown; }

  #run(task) {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }

  #end() {
    this.#active = false;
    this.#ready = false;
    this.#sendQueued = false;
    this.#shown = null;
    clearInterval(this.#timer);
    clearTimeout(this.#retryTimer);
    this.#timer = this.#retryTimer = undefined;
  }

  #fail(error) {
    if (!this.#active) return;
    this.#end();
    void this.#run(() => this.#client.stopPreview()).catch(() => {});
    this.#onLost(error);
  }

  // 偶發的失敗（藍牙逾時、裝置暫時忙碌）不結束預覽；resend 為 true 時稍後重送目前的檔案。
  #failed(error, resend) {
    if (!this.#active) return;
    if (fatal(error) || ++this.#failures >= LOGO_PREVIEW_MAX_FAILURES) {
      this.#fail(error);
      return;
    }
    this.#onRetry(error);
    if (!resend) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(() => { void this.update(this.#wanted); }, this.#retryMs);
  }

  async #send() {
    const source = this.#wanted;
    if (!source || this.#shown?.source === source) return;
    const fitted = fitBootLogo(source, this.#capacity);
    if (!fitted) throw new BootLogoError(4, true);
    // 裝置收到新檔案時先停止播放舊檔；傳送失敗後就沒有可寫入的預覽檔案。
    this.#shown = null;
    const reply = await this.#client.preview(fitted.file);
    this.#capacity = reply.capacity;
    if (!this.#active) return;
    this.#shown = { source, ...fitted };
    this.#onUpdate(this.#shown);
  }

  #heartbeat() {
    if (this.#heartbeatQueued) return;
    this.#heartbeatQueued = true;
    void this.#run(async () => {
      this.#heartbeatQueued = false;
      if (!this.#active || this.#saving) return;
      try {
        const info = await this.#client.previewInfo();
        if (!info) throw new BootLogoError(11, true);
        this.#capacity = info.capacity;
        this.#failures = 0;
        // 裝置自行結束了預覽（例如網頁在背景太久而逾時）：重新傳送目前的畫面。
        if (!info.previewing) {
          this.#shown = null;
          void this.update(this.#wanted);
        }
      } catch (error) {
        this.#failed(error, false);
      }
    });
  }

  async start(file) {
    if (this.#active) return this.update(file);
    this.#active = true;
    this.#failures = 0;
    this.#wanted = file;
    this.#shown = null;
    try {
      const info = await this.#run(() => this.#client.previewInfo());
      if (!info) throw new BootLogoError(11, true);
      if (!this.#active) return;
      this.#capacity = info.capacity;
      await this.#run(() => (this.#active ? this.#send() : undefined));
    } catch (error) {
      if (this.#active) {
        this.#end();
        void this.#run(() => this.#client.stopPreview()).catch(() => {});
      }
      throw error;
    }
    if (!this.#active) return;
    this.#ready = true;
    this.#timer = setInterval(() => this.#heartbeat(), this.#heartbeatMs);
    // 第一個檔案傳送期間又有修改：接著送出最新的檔案。
    if (this.#shown?.source !== this.#wanted) void this.update(this.#wanted);
  }

  // 傳送中又有新的調整時，只在傳完後送出最後的檔案。
  // 失敗時不拋出錯誤，由 onRetry 或 onLost 通知。
  update(file) {
    if (!this.#active) return Promise.resolve();
    this.#wanted = file;
    // 還在傳送第一個檔案：start() 傳完後會補送最新的檔案。
    if (!this.#ready) return Promise.resolve();
    if (this.#sendQueued) return this.#pending;
    this.#sendQueued = true;
    clearTimeout(this.#retryTimer);
    this.#pending = this.#run(async () => {
      this.#sendQueued = false;
      if (!this.#active || this.#saving) return;
      try {
        await this.#send();
        this.#failures = 0;
      } catch (error) {
        this.#failed(error, true);
      }
    });
    return this.#pending;
  }

  // 裝置正在播放完整的 file 時直接寫入 Flash 並回傳 true。
  // 預覽只放得下部分幀或還沒傳完時結束預覽並回傳 false，由呼叫端改用一般上傳。
  async save(file) {
    if (!this.#active) return false;
    this.#saving = true;
    try {
      return await this.#run(async () => {
        if (this.#shown?.source === file && !this.#shown.truncated) {
          await this.#client.commitPreview();
          this.#end();
          return true;
        }
        this.#end();
        await this.#client.stopPreview();
        return false;
      });
    } finally {
      this.#saving = false;
    }
  }

  // 開始預覽後隨時可以結束，包括第一個檔案還在傳送時。
  async stop() {
    if (!this.#active) return;
    this.#end();
    await this.#run(() => this.#client.stopPreview());
  }

  // 連線已中斷：只停止計時，不再送命令。
  dispose() {
    this.#end();
  }
}
