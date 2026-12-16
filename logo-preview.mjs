// 在裝置上即時預覽開機畫面：檔案只傳到裝置 RAM 並在 TFT 循環播放，確認後才寫入 Flash。
// 裝置超過 15 秒沒收到預覽命令就結束預覽，所以預覽期間定時查詢一次狀態。
import { BootLogoError, fitBootLogo } from './boot-logo.mjs?v=20261216-device-preview';

export const LOGO_PREVIEW_HEARTBEAT_MS = 3000;

// client：BootLogoClient。onUpdate(shown)：裝置換上新的預覽檔案；onLost(error)：預覽因錯誤結束。
export class LogoPreview {
  #client;
  #onUpdate;
  #onLost;
  #heartbeatMs;
  #queue = Promise.resolve();
  #timer;
  #active = false;
  #saving = false;
  #heartbeatQueued = false;
  #sendQueued = false;
  #capacity = 0;
  #wanted = null;
  #shown = null;

  constructor(client, { onUpdate = () => {}, onLost = () => {}, heartbeatMs = LOGO_PREVIEW_HEARTBEAT_MS } = {}) {
    this.#client = client;
    this.#onUpdate = onUpdate;
    this.#onLost = onLost;
    this.#heartbeatMs = heartbeatMs;
  }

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
    this.#sendQueued = false;
    this.#shown = null;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #fail(error) {
    if (!this.#active) return;
    this.#end();
    void this.#run(() => this.#client.stopPreview()).catch(() => {});
    this.#onLost(error);
  }

  async #send() {
    const source = this.#wanted;
    if (!source || this.#shown?.source === source) return;
    const fitted = fitBootLogo(source, this.#capacity);
    if (!fitted) throw new BootLogoError(4, true);
    const reply = await this.#client.preview(fitted.file);
    this.#capacity = reply.capacity;
    this.#shown = { source, ...fitted };
    this.#onUpdate(this.#shown);
  }

  #heartbeat() {
    if (this.#heartbeatQueued) return;
    this.#heartbeatQueued = true;
    this.#run(async () => {
      this.#heartbeatQueued = false;
      if (!this.#active || this.#saving) return;
      const info = await this.#client.previewInfo();
      if (!info?.previewing) throw new Error('裝置已結束預覽。');
      this.#capacity = info.capacity;
    }).catch(error => this.#fail(error));
  }

  async start(file) {
    if (this.#active) return this.update(file);
    const info = await this.#run(() => this.#client.previewInfo());
    if (!info) throw new BootLogoError(11, true);
    this.#capacity = info.capacity;
    this.#active = true;
    this.#timer = setInterval(() => this.#heartbeat(), this.#heartbeatMs);
    try {
      await this.update(file);
    } catch (error) {
      this.#fail(error);
      throw error;
    }
  }

  // 傳送中又有新的調整時，只在傳完後送出最後的檔案。
  update(file) {
    if (!this.#active) return Promise.resolve();
    this.#wanted = file;
    if (this.#sendQueued) return this.#queue;
    this.#sendQueued = true;
    return this.#run(async () => {
      this.#sendQueued = false;
      if (this.#active) await this.#send();
    }).catch(error => {
      this.#fail(error);
      throw error;
    });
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
