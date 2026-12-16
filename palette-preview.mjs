// 在裝置上即時預覽配色：草稿逐筆暫存到裝置，TFT 改用草稿顯示，確認後才寫入 Flash。
// 裝置超過 15 秒沒收到預覽命令就恢復已儲存的配色，所以預覽期間定時再送一次。
import { diffPaletteStates } from './palette-editor.mjs?v=20261216-device-preview';

export const PALETTE_PREVIEW_HEARTBEAT_MS = 3000;

// client：SettingsClient；onLost(error)：預覽因錯誤結束時呼叫。
export class PalettePreview {
  #client;
  #onLost;
  #heartbeatMs;
  #queue = Promise.resolve();
  #staged = null;
  #wanted = null;
  #syncQueued = false;
  #timer;
  #active = false;
  #saving = false;

  constructor(client, { onLost = () => {}, heartbeatMs = PALETTE_PREVIEW_HEARTBEAT_MS } = {}) {
    this.#client = client;
    this.#onLost = onLost;
    this.#heartbeatMs = heartbeatMs;
  }

  get active() { return this.#active; }

  #run(task) {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }

  async #sync() {
    const target = this.#wanted;
    const { changes, sceneChanges } = diffPaletteStates(this.#staged, target);
    if (!changes.length && !sceneChanges.length) return;
    await this.#client.stagePalette(changes, sceneChanges);
    this.#staged = target;
  }

  #end() {
    this.#active = false;
    this.#syncQueued = false;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  // 預覽中發生錯誤時結束預覽，並盡量讓裝置恢復已儲存的配色。
  #fail(error) {
    if (!this.#active) return;
    this.#end();
    void this.#client.discardPalette().catch(() => {});
    this.#onLost(error);
  }

  // baseline 是裝置上已儲存的配色，state 是網頁上的草稿。
  async start(baseline, state) {
    if (this.#active) return this.update(state);
    this.#wanted = state;
    await this.#run(async () => {
      await this.#client.discardPalette();
      this.#staged = baseline;
      await this.#sync();
      await this.#client.previewPalette(true);
    }).catch(async error => {
      await this.#client.discardPalette().catch(() => {});
      throw error;
    });
    this.#active = true;
    // 儲存期間裝置忙碌，不送預覽命令；儲存或結束後已排隊的命令也略過。
    this.#timer = setInterval(() => {
      this.#run(() => (this.#active && !this.#saving ? this.#client.previewPalette(true) : undefined))
        .catch(error => this.#fail(error));
    }, this.#heartbeatMs);
  }

  // 連續調色時只送出最後的狀態。
  update(state) {
    if (!this.#active) return Promise.resolve();
    this.#wanted = state;
    if (this.#syncQueued) return this.#queue;
    this.#syncQueued = true;
    return this.#run(async () => {
      this.#syncQueued = false;
      if (this.#active) await this.#sync();
    }).catch(error => {
      this.#fail(error);
      throw error;
    });
  }

  // 儲存成功後裝置結束預覽，畫面已是新配色。
  async save(state) {
    this.#wanted = state;
    this.#saving = true;
    try {
      await this.#run(async () => {
        await this.#sync();
        await this.#client.commitPalette();
        this.#end();
      });
    } finally {
      this.#saving = false;
    }
  }

  async stop() {
    if (!this.#active) return;
    this.#end();
    await this.#run(() => this.#client.discardPalette());
  }

  // 連線已中斷：只停止計時，不再送命令。
  dispose() {
    this.#end();
  }
}
