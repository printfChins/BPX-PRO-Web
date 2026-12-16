// BPX PRO 自訂開機畫面：檔案編碼與上傳。
// 格式與 BPX_PRO_FW/main/brd_boot_logo_format.h 相同；上傳沿用 OTA v1 協定，
// 指令碼加上 0x40 即為開機畫面通道，藍牙與 USB 共用同一套流程。
// 再加上 0x20 為預覽通道：檔案只放在裝置 RAM 並在 TFT 循環播放，確認後才寫入 Flash。
import { crc32 } from './crc32.mjs';
import { md5 } from './md5.mjs';
import { writeBleCommand } from './ble-write.mjs';

export const LOGO_WIDTH = 160;
export const LOGO_HEIGHT = 80;
export const LOGO_PIXELS = LOGO_WIDTH * LOGO_HEIGHT;
export const LOGO_MAX_FRAMES = 300;
export const LOGO_MIN_FRAME_MS = 20;
export const LOGO_MAX_FRAME_MS = 10000;
export const LOGO_MAX_PLAY_MS = 8000;
export const LOGO_FIRST_VERSION = 'V1.1.0';
export const LOGO_PREVIEW_FIRST_VERSION = 'V1.2.0';

const HEADER_SIZE = 32;
const FRAME_HEADER_SIZE = 8;
const MAX_COUNT = 8192;
const OP = { SKIP: 0, RUN: 1, LITERAL: 2 };

// RGB888 轉 RGB565，與 TFT 配色網頁使用相同換算。
export function rgb565(red, green, blue) {
  return ((red >> 3) << 11) | ((green >> 2) << 5) | (blue >> 3);
}

const expand5 = Array.from({ length: 32 }, (_, value) => Math.round(value * 255 / 31));
const expand6 = Array.from({ length: 64 }, (_, value) => Math.round(value * 255 / 63));

export function rgb565ToRgb(color) {
  return [expand5[color >> 11], expand6[(color >> 5) & 63], expand5[color & 31]];
}

function pushOp(out, type, count) {
  const value = count - 1;
  if (value < 32) out.push((type << 6) | value);
  else out.push((type << 6) | 0x20 | (value >> 8), value & 255);
}

function pushColor(out, color) {
  out.push(color & 255, color >> 8);
}

// 以「沿用上一幀／單色連續／逐點」三種指令壓縮一幀。
export function encodeFrame(pixels, previous) {
  if (pixels.length !== LOGO_PIXELS) throw new Error('開機畫面每一幀必須是 160 × 80 像素。');
  const out = [];
  let index = 0;
  let literalStart = -1;
  const flushLiteral = end => {
    for (let start = literalStart; start < end;) {
      const count = Math.min(MAX_COUNT, end - start);
      pushOp(out, OP.LITERAL, count);
      for (let at = start; at < start + count; at++) pushColor(out, pixels[at]);
      start += count;
    }
    literalStart = -1;
  };
  while (index < LOGO_PIXELS) {
    let same = 0;
    if (previous) while (index + same < LOGO_PIXELS && pixels[index + same] === previous[index + same]) same++;
    let run = 1;
    while (index + run < LOGO_PIXELS && pixels[index + run] === pixels[index]) run++;
    // 一個沿用指令最多 2 bytes；連續 3 點同色後，單色指令就比逐點省空間。
    if (same >= 2 || (same === 1 && run === 1 && literalStart < 0)) {
      if (literalStart >= 0) flushLiteral(index);
      for (let left = same; left > 0;) {
        const count = Math.min(MAX_COUNT, left);
        pushOp(out, OP.SKIP, count);
        left -= count;
      }
      index += same;
    } else if (run >= 3) {
      if (literalStart >= 0) flushLiteral(index);
      for (let left = run; left > 0;) {
        const count = Math.min(MAX_COUNT, left);
        pushOp(out, OP.RUN, count);
        pushColor(out, pixels[index]);
        left -= count;
      }
      index += run;
    } else {
      if (literalStart < 0) literalStart = index;
      index++;
    }
  }
  if (literalStart >= 0) flushLiteral(LOGO_PIXELS);
  return Uint8Array.from(out);
}

function clampDelay(delay) {
  return Math.min(LOGO_MAX_FRAME_MS, Math.max(LOGO_MIN_FRAME_MS, Math.round(delay)));
}

// frames：[{ pixels: Uint16Array(12800) RGB565, delay: 毫秒 }]；plays：整段播放次數 1～255。
export function encodeBootLogo(frames, { plays = 1 } = {}) {
  if (!frames.length || frames.length > LOGO_MAX_FRAMES) {
    throw new Error(`開機畫面需要 1～${LOGO_MAX_FRAMES} 幀。`);
  }
  if (!Number.isInteger(plays) || plays < 1 || plays > 255) throw new Error('播放次數必須是 1～255。');
  const parts = [];
  let size = 0;
  let previous = null;
  for (const { pixels, delay } of frames) {
    const data = encodeFrame(pixels, previous);
    const header = new Uint8Array(FRAME_HEADER_SIZE);
    const view = new DataView(header.buffer);
    view.setUint16(0, clampDelay(delay), true);
    view.setUint32(4, data.length, true);
    parts.push(header, data);
    size += header.length + data.length;
    previous = pixels;
  }
  const file = new Uint8Array(HEADER_SIZE + size);
  let at = HEADER_SIZE;
  for (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  const view = new DataView(file.buffer);
  file.set([0x42, 0x50, 0x58, 0x4c, 1, HEADER_SIZE]);
  view.setUint16(6, LOGO_WIDTH, true);
  view.setUint16(8, LOGO_HEIGHT, true);
  view.setUint16(10, frames.length, true);
  file[12] = plays;
  view.setUint32(16, size, true);
  view.setUint32(20, crc32(file.subarray(HEADER_SIZE), 0), true);
  return file;
}

// 檔案超過裝置可預覽的空間時，只保留放得下的前幾幀。幀資料只參照前一幀，截斷後仍是有效檔案。
// 回傳 { file, frames, truncated }；連第一幀都放不下時回傳 null。
export function fitBootLogo(file, capacity) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const total = view.getUint16(10, true);
  if (file.length <= capacity) return { file, frames: total, truncated: false };
  let end = HEADER_SIZE;
  let frames = 0;
  while (frames < total) {
    const next = end + FRAME_HEADER_SIZE + view.getUint32(end + 4, true);
    if (next > capacity) break;
    end = next;
    frames++;
  }
  if (!frames) return null;
  const fitted = file.slice(0, end);
  const header = new DataView(fitted.buffer);
  header.setUint16(10, frames, true);
  header.setUint32(16, end - HEADER_SIZE, true);
  header.setUint32(20, crc32(fitted.subarray(HEADER_SIZE), 0), true);
  return { file: fitted, frames, truncated: true };
}

// 與韌體相同的解碼規則，供預覽與測試使用。回傳 { frames, plays }。
export function decodeBootLogo(file) {
  const invalid = () => new Error('開機畫面檔案無效。');
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file.length < HEADER_SIZE || String.fromCharCode(...file.subarray(0, 4)) !== 'BPXL' ||
      file[4] !== 1 || file[5] !== HEADER_SIZE || view.getUint16(6, true) !== LOGO_WIDTH ||
      view.getUint16(8, true) !== LOGO_HEIGHT || !file[12] || file[13] || view.getUint16(14, true) ||
      view.getUint32(16, true) !== file.length - HEADER_SIZE || file.subarray(24, 32).some(Boolean) ||
      view.getUint32(20, true) !== crc32(file.subarray(HEADER_SIZE), 0)) throw invalid();
  const count = view.getUint16(10, true);
  if (!count || count > LOGO_MAX_FRAMES) throw invalid();
  const frames = [];
  let offset = HEADER_SIZE;
  let pixels = new Uint16Array(LOGO_PIXELS);
  for (let frame = 0; frame < count; frame++) {
    if (offset + FRAME_HEADER_SIZE > file.length) throw invalid();
    const delay = view.getUint16(offset, true);
    const length = view.getUint32(offset + 4, true);
    let at = offset + FRAME_HEADER_SIZE;
    const end = at + length;
    if (delay < LOGO_MIN_FRAME_MS || delay > LOGO_MAX_FRAME_MS || !length || end > file.length) throw invalid();
    pixels = pixels.slice();
    let pixel = 0;
    while (at < end) {
      const type = file[at] >> 6;
      let amount = file[at] & 0x1f;
      if (file[at++] & 0x20) amount = (amount << 8) | file[at++];
      amount++;
      if (at > end || pixel + amount > LOGO_PIXELS || type === 3 || (type === OP.SKIP && frame === 0)) throw invalid();
      if (type === OP.RUN) {
        pixels.fill(view.getUint16(at, true), pixel, pixel + amount);
        at += 2;
      } else if (type === OP.LITERAL) {
        for (let index = 0; index < amount; index++) pixels[pixel + index] = view.getUint16(at + index * 2, true);
        at += amount * 2;
      }
      pixel += amount;
    }
    if (at !== end || pixel !== LOGO_PIXELS) throw invalid();
    frames.push({ pixels, delay });
    offset = end;
  }
  if (offset !== file.length) throw invalid();
  return { frames, plays: file[12] };
}

// ---- 影像處理 ----

const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(value => value / 16 - 0.5 + 1 / 32);

// 把 160×80 的 RGBA 畫面套用亮度、對比、飽和度後轉成 RGB565。
// brightness、contrast 為 -100～100；saturation 為 0～200（%）；dither 以 4×4 規則抖色。
export function adjustToRgb565(rgba, { brightness = 0, contrast = 0, saturation = 100, dither = false } = {}) {
  const output = new Uint16Array(LOGO_PIXELS);
  const offset = brightness * 2.55;
  const amount = contrast * 2.55;
  const factor = (259 * (amount + 255)) / (255 * (259 - amount));
  const chroma = saturation / 100;
  const level = (value, max, threshold) => {
    const scaled = Math.round(value * max / 255 + threshold);
    return scaled < 0 ? 0 : scaled > max ? max : scaled;
  };
  for (let pixel = 0; pixel < LOGO_PIXELS; pixel++) {
    const at = pixel * 4;
    let red = factor * (rgba[at] + offset - 128) + 128;
    let green = factor * (rgba[at + 1] + offset - 128) + 128;
    let blue = factor * (rgba[at + 2] + offset - 128) + 128;
    const luma = 0.299 * red + 0.587 * green + 0.114 * blue;
    red = luma + (red - luma) * chroma;
    green = luma + (green - luma) * chroma;
    blue = luma + (blue - luma) * chroma;
    const threshold = dither ? bayer[(((pixel / LOGO_WIDTH) | 0) & 3) * 4 + (pixel % LOGO_WIDTH & 3)] : 0;
    output[pixel] = (level(red, 31, threshold) << 11) | (level(green, 63, threshold) << 5) | level(blue, 31, threshold);
  }
  return output;
}

export function rgb565ToRgba(pixels, target = new Uint8ClampedArray(LOGO_PIXELS * 4)) {
  for (let pixel = 0; pixel < LOGO_PIXELS; pixel++) {
    const color = pixels[pixel];
    const at = pixel * 4;
    target[at] = expand5[color >> 11];
    target[at + 1] = expand6[(color >> 5) & 63];
    target[at + 2] = expand5[color & 31];
    target[at + 3] = 255;
  }
  return target;
}

// 由原始各幀間隔選出要寫入的幀。step 幀合併為一幀並累加間隔；speed 為播放倍速。
// 單次播放與重複播放的總長都不超過 LOGO_MAX_PLAY_MS。
export function buildTimeline(delays, { start = 0, end = delays.length - 1, step = 1, speed = 1, plays = 1 } = {}) {
  const first = Math.max(0, Math.min(start, delays.length - 1));
  const last = Math.max(first, Math.min(end, delays.length - 1));
  const frames = [];
  let duration = 0;
  let truncated = false;
  for (let index = first; index <= last; index += step) {
    if (frames.length >= LOGO_MAX_FRAMES || duration + LOGO_MIN_FRAME_MS > LOGO_MAX_PLAY_MS) {
      truncated = true;
      break;
    }
    let delay = 0;
    for (let merged = index; merged < Math.min(index + step, last + 1); merged++) delay += delays[merged];
    const wanted = Math.min(LOGO_MAX_FRAME_MS, Math.max(LOGO_MIN_FRAME_MS, Math.round(delay / speed)));
    delay = Math.min(wanted, LOGO_MAX_PLAY_MS - duration);
    if (delay < wanted) truncated = true;
    frames.push({ index, delay });
    duration += delay;
  }
  const maxPlays = Math.max(1, Math.floor(LOGO_MAX_PLAY_MS / duration));
  return { frames, duration, plays: Math.min(Math.max(1, plays), maxPlays, 255), maxPlays, truncated };
}

// ---- 上傳 ----

export const LOGO_CHANNEL = 0x40;
export const LOGO_PREVIEW = 0x20;
// 預覽通道的 7 結束預覽，8 把預覽中的檔案寫入 Flash。
const LOGO_OP = { INFO: 1, HASH: 2, BEGIN: 3, END: 4, ABORT: 5, SYNC: 6, ERASE: 7, STOP: 7, COMMIT: 8, DATA: 16 };
const PHASE = { IDLE: 0, RECEIVING: 1, COMPLETE: 2, ERROR: 3 };
const FLAG = { CHARGING: 1, POWER: 2, READY: 4, BATCH: 8, INSTALLED: 0x10, DEDICATED: 0x20, PREVIEWING: 0x40 };
const RETRIES = 3;
const resultMessages = [
  '', '裝置拒絕了封包長度。', '裝置忙碌，請停止量測並等候設定或紀錄儲存完成。',
  '電量過低，請先充電。', '開機畫面超出裝置的可用空間。',
  '傳輸已中斷，請重新開始。', '裝置回報的傳輸位移不一致，請重新開始。',
  '裝置拒絕了開機畫面檔案。', 'Flash 寫入失敗。', '裝置驗證開機畫面失敗，請重試。',
  '裝置等待資料逾時，請重新開始。', '這版韌體不支援自訂開機畫面，請先更新韌體。',
];
const previewMessages = {
  4: '裝置記憶體不足，無法預覽這個開機畫面。', 5: '裝置上的預覽已結束，請重新預覽。',
  8: '裝置記憶體不足，無法預覽這個開機畫面。', 9: '裝置驗證預覽檔案失敗，請重試。',
  11: `這版韌體不支援在裝置上預覽，請更新至 ${LOGO_PREVIEW_FIRST_VERSION} 以上。`,
};
const RESULT = { BUSY: 2, POWER: 3, SIZE: 4, BAD_COMMAND: 11 };

export class BootLogoError extends Error {
  constructor(code, preview = false) {
    super((preview && previewMessages[code]) || resultMessages[code] || `裝置回報開機畫面錯誤 ${code}。`);
    this.name = 'BootLogoError';
    this.code = code;
  }
}

export function decodeLogoStatus(value) {
  if (value?.byteLength !== 20 || value.getUint8(19) !== 1 || !(value.getUint8(0) & LOGO_CHANNEL)) return null;
  const flags = value.getUint8(18);
  const phase = value.getUint8(3);
  return {
    opcode: value.getUint8(0) & ~(LOGO_CHANNEL | LOGO_PREVIEW), preview: Boolean(value.getUint8(0) & LOGO_PREVIEW),
    id: value.getUint8(1), result: value.getUint8(2), phase,
    offset: value.getUint32(4, true), total: value.getUint32(8, true), capacity: value.getUint32(12, true),
    maxData: value.getUint16(16, true), charging: Boolean(flags & FLAG.CHARGING),
    powerOkay: Boolean(flags & FLAG.POWER), ready: Boolean(flags & FLAG.READY) && phase !== PHASE.RECEIVING,
    batch: Boolean(flags & FLAG.BATCH), installed: Boolean(flags & FLAG.INSTALLED),
    dedicated: Boolean(flags & FLAG.DEDICATED), previewing: Boolean(flags & FLAG.PREVIEWING),
  };
}

export function makeLogoPacket(opcode, id, payload = [], channel = LOGO_CHANNEL) {
  const packet = new Uint8Array(2 + payload.length);
  packet.set([opcode | channel, id]);
  packet.set(payload, 2);
  return packet;
}

// link：{ exchange(packet, timeout) → 狀態 DataView、send(packet) 不等回覆、maxData、windowPackets }
export class BootLogoClient {
  #link;
  #id = crypto.getRandomValues(new Uint8Array(1))[0];

  constructor(link) {
    this.#link = link;
  }

  #nextId() {
    this.#id = this.#id % 255 + 1;
    return this.#id;
  }

  async #command(opcode, id, payload = [], timeout = 1500, channel = LOGO_CHANNEL) {
    const packet = makeLogoPacket(opcode, id, payload, channel);
    const preview = channel !== LOGO_CHANNEL;
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      const value = await this.#link.exchange(packet, timeout);
      const reply = decodeLogoStatus(value);
      if (reply?.opcode !== opcode || reply.id !== id || reply.preview !== preview) {
        if (value === null) continue;
        throw new Error('裝置回覆與開機畫面協定不相容。');
      }
      if (reply.result !== 0) throw new BootLogoError(reply.result, preview);
      return reply;
    }
    throw new DOMException('等待裝置回覆逾時，請靠近裝置或重新連線後重試。', 'TimeoutError');
  }

  // 舊版韌體回覆「不支援的命令」或不回覆時回傳 null。
  async info() {
    try {
      return await this.#command(LOGO_OP.INFO, this.#nextId());
    } catch (error) {
      if (error instanceof BootLogoError && error.code === RESULT.BAD_COMMAND) return null;
      if (error.name === 'TimeoutError') return null;
      throw error;
    }
  }

  async erase() {
    return this.#command(LOGO_OP.ERASE, this.#nextId());
  }

  // 預覽通道的狀態；舊版韌體不支援時回傳 null。capacity 是裝置目前可預覽的檔案大小。
  async previewInfo() {
    try {
      return await this.#command(LOGO_OP.INFO, this.#nextId(), [], 1500, LOGO_CHANNEL | LOGO_PREVIEW);
    } catch (error) {
      if (error instanceof BootLogoError && error.code === RESULT.BAD_COMMAND) return null;
      throw error;
    }
  }

  async upload(file, options = {}) {
    const info = await this.info();
    if (!info) throw new BootLogoError(RESULT.BAD_COMMAND);
    return this.#transfer(file, info, LOGO_CHANNEL, options);
  }

  // 傳到裝置 RAM 並在 TFT 循環播放，不寫入 Flash。
  async preview(file, options = {}) {
    const info = await this.previewInfo();
    if (!info) throw new BootLogoError(RESULT.BAD_COMMAND, true);
    return this.#transfer(file, info, LOGO_CHANNEL | LOGO_PREVIEW, options);
  }

  // 把預覽中的檔案寫入 Flash；成功後裝置結束預覽。
  async commitPreview() {
    try {
      return await this.#command(LOGO_OP.COMMIT, this.#nextId(), [], 15000, LOGO_CHANNEL | LOGO_PREVIEW);
    } catch (error) {
      // 寫入 Flash 的錯誤沿用一般寫入的說明。
      if (error instanceof BootLogoError && error.code !== 5) throw new BootLogoError(error.code);
      throw error;
    }
  }

  async stopPreview() {
    return this.#command(LOGO_OP.STOP, this.#nextId(), [], 1500, LOGO_CHANNEL | LOGO_PREVIEW);
  }

  async #transfer(file, info, channel, { signal, onProgress = () => {}, onStage = () => {} } = {}) {
    signal?.throwIfAborted();
    const preview = channel !== LOGO_CHANNEL;
    if (!info.powerOkay) throw new BootLogoError(RESULT.POWER, preview);
    if (!info.ready) throw new BootLogoError(RESULT.BUSY, preview);
    if (file.length > info.capacity) throw new BootLogoError(RESULT.SIZE, preview);
    const id = this.#nextId();
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, file.length, true);
    const command = (opcode, payload, timeout) => this.#command(opcode, id, payload, timeout, channel);
    let submitted = false;
    try {
      await command(LOGO_OP.HASH, md5(file));
      signal?.throwIfAborted();
      onStage('erasing');
      await command(LOGO_OP.BEGIN, size, 4000);
      onStage('transferring');
      await this.#sendWindows(command, id, channel, file, signal, onProgress);
      signal?.throwIfAborted();
      onStage('verifying');
      submitted = true;
      const reply = await command(LOGO_OP.END, [], 6000);
      if (reply.phase !== PHASE.COMPLETE || reply.offset !== file.length) throw new Error('裝置未回報寫入完成。');
      return reply;
    } catch (error) {
      if (!submitted || error instanceof BootLogoError) {
        await command(LOGO_OP.ABORT).catch(() => {});
      }
      throw error;
    }
  }

  async #sendWindows(command, id, channel, file, signal, onProgress) {
    let reply = await command(LOGO_OP.SYNC);
    let offset = this.#confirm(reply, 0, 0, file.length);
    let stalled = 0;
    const payload = Math.min(240, reply.maxData || 240, this.#link.maxData ?? 240);
    if (payload < 1) throw new Error('裝置沒有提供可用的傳輸大小。');
    while (offset < file.length) {
      let sent = offset;
      for (let index = 0; index < this.#link.windowPackets && sent < file.length; index++) {
        signal?.throwIfAborted();
        const end = Math.min(sent + payload, file.length);
        const packet = new Uint8Array(6 + end - sent);
        packet.set([LOGO_OP.DATA | channel, id]);
        new DataView(packet.buffer).setUint32(2, sent, true);
        packet.set(file.subarray(sent, end), 6);
        await this.#link.send(packet);
        sent = end;
      }
      signal?.throwIfAborted();
      reply = await command(LOGO_OP.SYNC, [], 4000);
      const next = this.#confirm(reply, offset, sent, file.length);
      if (next === offset) {
        if (++stalled >= RETRIES) throw new Error('裝置未確認收到資料，請重新連線後重試。');
        continue;
      }
      stalled = 0;
      offset = next;
      onProgress(offset, file.length);
    }
  }

  #confirm(reply, minimum, maximum, size) {
    if (reply.phase !== PHASE.RECEIVING || reply.total !== size || reply.offset < minimum || reply.offset > maximum) {
      throw new Error('裝置回報的傳輸狀態不一致，請重新開始。');
    }
    return reply.offset;
  }
}

// 藍牙：使用 OTA 服務的控制、資料與狀態特徵值。
const OTA_SERVICE = 'c7570010-9040-4c7b-87b1-086ef858ace7';
const CONTROL = 'c7570011-9040-4c7b-87b1-086ef858ace7';
const DATA = 'c7570012-9040-4c7b-87b1-086ef858ace7';
const STATUS = 'c7570013-9040-4c7b-87b1-086ef858ace7';

export async function connectBleLogoLink(device) {
  const service = await device.gatt.getPrimaryService(OTA_SERVICE);
  const control = await service.getCharacteristic(CONTROL);
  const data = await service.getCharacteristic(DATA);
  const status = await service.getCharacteristic(STATUS);
  await status.startNotifications();
  const fast = data.properties?.writeWithoutResponse && typeof data.writeValueWithoutResponse === 'function';
  const requireConnection = () => {
    if (!device.gatt.connected) throw new Error('藍牙連線已中斷，請重新連線。');
  };
  return {
    windowPackets: 12,
    maxData: 240,
    async exchange(packet, timeout) {
      requireConnection();
      const matches = value => decodeLogoStatus(value) !== null && value.getUint8(0) === packet[0] &&
        value.getUint8(1) === packet[1];
      let receive;
      let timer;
      const notified = new Promise(resolve => { receive = resolve; });
      const onValue = () => { if (matches(status.value)) receive(status.value); };
      const onDisconnect = () => receive(null);
      status.addEventListener('characteristicvaluechanged', onValue);
      device.addEventListener('gattserverdisconnected', onDisconnect);
      try {
        await writeBleCommand((packet[0] & ~(LOGO_CHANNEL | LOGO_PREVIEW)) === LOGO_OP.DATA ? data : control, packet);
        const deadline = new Promise(resolve => { timer = setTimeout(resolve, timeout); });
        const value = await Promise.race([notified, deadline]);
        if (value) return value;
        requireConnection();
        const snapshot = await status.readValue();
        return matches(snapshot) ? snapshot : null;
      } finally {
        clearTimeout(timer);
        status.removeEventListener('characteristicvaluechanged', onValue);
        device.removeEventListener('gattserverdisconnected', onDisconnect);
      }
    },
    async send(packet) {
      requireConnection();
      if (fast) await data.writeValueWithoutResponse(packet);
      else await writeBleCommand(data, packet);
    },
  };
}
