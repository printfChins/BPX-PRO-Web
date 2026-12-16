import { md5 } from './md5.mjs';
import { writeBleCommand } from './ble-write.mjs';

export const OTA_SERVICE = 'c7570010-9040-4c7b-87b1-086ef858ace7';
export const DEVICE_NAME = 'BEYBLADE_TOOL01';
export const SLOT_SIZE = 0x1f0000;
export const BPX_PRO_TARGET = 'BRD_BPX_PRO_C3_V1';
const CONTROL = 'c7570011-9040-4c7b-87b1-086ef858ace7';
const DATA = 'c7570012-9040-4c7b-87b1-086ef858ace7';
const STATUS = 'c7570013-9040-4c7b-87b1-086ef858ace7';
const TARGET = 'c7570014-9040-4c7b-87b1-086ef858ace7';
export { TARGET as OTA_TARGET_CHARACTERISTIC };
const VERSION = 'c7570015-9040-4c7b-87b1-086ef858ace7';
export { VERSION as OTA_VERSION_CHARACTERISTIC };
const BPX_TARGET = 'BRD_BPX_OTA_IMAGE_V1_C3';
const PROJECT = 'BRD_BPX_PRO_IDF';
const IMAGE_TAG_OFFSET = 288;
const IMAGE_TAG_END = IMAGE_TAG_OFFSET + BPX_PRO_TARGET.length;
const MAX_PAYLOAD = 240;
const DEFAULT_PAYLOAD = 14;
const WINDOW_PACKETS = 12;
const RETRIES = 3;
const OP = { INFO: 1, HASH: 2, BEGIN: 3, END: 4, ABORT: 5, SYNC: 6, DATA: 16 };
const PHASE = { IDLE: 0, RECEIVING: 1, COMPLETE: 2, ERROR: 3 };
const RESULT = { BUSY: 2, POWER: 3, SIZE: 4, IMAGE: 7, WRITE: 8 };
const resultMessages = [
  '', '裝置拒絕了封包長度。', '裝置忙碌，請停止量測並等候設定或紀錄儲存完成。',
  '電量不足，請先充電至 20% 以上。', '韌體大小超出裝置的可用更新空間。',
  '更新工作已中斷，請重新開始。', '裝置回報的傳輸位移不一致，請重新開始。',
  '裝置拒絕了韌體映像，請確認檔案適用於目前的裝置。', 'Flash 寫入失敗。', '裝置驗證失敗，請確認韌體檔案。',
  '裝置等待韌體資料逾時，請重新開始。', '裝置不支援這個更新命令。',
];

class DeviceError extends Error {
  constructor(code) {
    super(resultMessages[code] || `裝置回報 OTA 錯誤 ${code}。`);
    this.name = 'OtaDeviceError';
    this.code = code;
  }
}

export function inspectFirmware(bytes) {
  if (bytes.length <= IMAGE_TAG_END || bytes.length > SLOT_SIZE) {
    throw new Error('韌體檔案大小必須在 OTA 分區容量內，且包含應用程式標頭。');
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 0xe9 || header.getUint16(12, true) !== 5 ||
      header.getUint32(28, true) < IMAGE_TAG_END + 1 - 32 ||
      header.getUint32(32, true) !== 0xabcd5432) {
    throw new Error('韌體的 ESP32-C3 應用程式標頭無效。');
  }
  const decoder = new TextDecoder();
  const field = offset => decoder.decode(bytes.subarray(offset, offset + 32)).split('\0')[0];
  const target = decoder.decode(bytes.subarray(IMAGE_TAG_OFFSET, IMAGE_TAG_END));
  if (field(80) !== PROJECT || target !== BPX_PRO_TARGET || bytes[IMAGE_TAG_END] !== 0) {
    throw new Error('韌體缺少相容的 BPX PRO 專用標記。');
  }
  return { version: field(48), target };
}

// 各瀏覽器表示「沒有這個服務或特徵」的方式不同：Chrome 用 NotFoundError，
// Bluefy 等橋接瀏覽器可能丟出一般 Error，甚至只丟出字串。
export function isMissing(error) {
  if (error?.name === 'NotFoundError') return true;
  if (typeof error !== 'string' && error?.name !== 'Error') return false;
  const message = typeof error === 'string' ? error : String(error.message ?? '');
  return /service|characteristic/i.test(message) &&
    /not\s+found|no\s+\w+\s+matching|not\s+exist|unknown/i.test(message);
}

// 有完整特徵清單時直接查表，不探測早期韌體沒有的特徵。
async function findCharacteristic(service, channels, id) {
  if (channels) return channels.get(id) ?? null;
  try {
    return await service.getCharacteristic(id);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readDeviceTarget(service, channels) {
  // 型號是更新的前提，清單裡沒有時仍直接確認一次。
  const characteristic = channels?.get(TARGET) ?? await findCharacteristic(service, null, TARGET);
  if (!characteristic) {
    throw new Error('裝置未提供 BPX PRO 型號識別。已確認是 BPX PRO 的舊裝置請先使用 USB 更新。');
  }
  const target = new TextDecoder().decode(await characteristic.readValue());
  if (target === BPX_TARGET) throw new Error('這是一代 BPX，請改用一代 BPX 頁面。');
  if (target !== BPX_PRO_TARGET) throw new Error('裝置型號與 BPX PRO 專用韌體不相容。');
  return target;
}

// 早期韌體沒有版本特徵，或內容不是版本號時回傳 null，由網站當作已知的舊版處理。
async function readFirmwareVersion(service, channels) {
  const characteristic = await findCharacteristic(service, channels, VERSION);
  if (!characteristic) return null;
  const version = new TextDecoder().decode(await characteristic.readValue()).replace(/\0+$/, '').trim();
  return /^v?\d+\.\d+\.\d+$/i.test(version) ? version : null;
}

async function readProIdentity({ service }) {
  // 清單讀取失敗時改用逐一讀取特徵，與舊流程相同。
  const channels = await discoverOtaChannels(service).catch(() => null);
  const target = await readDeviceTarget(service, channels);
  return { target, version: await readFirmwareVersion(service, channels), channels };
}

// Only a complete OTA service can establish that the optional model ID is absent.
// Reuse the discovered characteristics instead of issuing three more BLE requests.
export async function discoverOtaChannels(service) {
  if (typeof service.getCharacteristics !== 'function') return null;
  let list;
  try { list = await service.getCharacteristics(); }
  catch (error) {
    if (error?.name === 'NotSupportedError' ||
        (error?.name === 'Error' && /not (?:implemented|supported)/i.test(error.message))) return null;
    throw error;
  }
  if (!Array.isArray(list) || !list.every(item => typeof item?.uuid === 'string')) return null;
  const byId = new Map(list.map(item => [item.uuid.toLowerCase(), item]));
  if (![CONTROL, DATA, STATUS].every(id => byId.has(id))) return null;
  return byId;
}

function decodeStatus(value) {
  if (value?.byteLength !== 20 || value.getUint8(19) !== 1) return null;
  const phase = value.getUint8(3);
  const flags = value.getUint8(18);
  return {
    opcode: value.getUint8(0), id: value.getUint8(1), result: value.getUint8(2),
    phase, offset: value.getUint32(4, true), total: value.getUint32(8, true),
    capacity: value.getUint32(12, true), maxData: value.getUint16(16, true),
    charging: Boolean(flags & 1), powerOkay: Boolean(flags & 2),
    ready: Boolean(flags & 4) && (phase === PHASE.IDLE || phase === PHASE.ERROR),
    batch: Boolean(flags & 8),
  };
}

function makeData(id, image, begin, end) {
  const packet = new Uint8Array(6 + end - begin);
  packet.set([OP.DATA, id]);
  new DataView(packet.buffer).setUint32(2, begin, true);
  packet.set(image.subarray(begin, end), 6);
  return packet;
}

function confirmOffset(reply, minimum, maximum, size) {
  if (reply.phase !== PHASE.RECEIVING || reply.total !== size ||
      reply.offset < minimum || reply.offset > maximum) {
    throw new Error('裝置回報的傳輸狀態不一致，請重新開始。');
  }
  return reply.offset;
}

function payloadSize(reply) {
  if (!reply.maxData) throw new Error('裝置沒有提供可用的藍牙傳輸大小。');
  return Math.min(MAX_PAYLOAD, reply.maxData);
}

export class OtaClient {
  #device;
  #control;
  #data;
  #status;
  #subscribed = false;
  #target;
  #firmwareVersion;
  #inspectImage;
  #windowPackets;
  #id = crypto.getRandomValues(new Uint8Array(1))[0];

  constructor(device, control, data, status, target, firmwareVersion, inspectImage = inspectFirmware, windowPackets = WINDOW_PACKETS) {
    this.#device = device;
    this.#control = control;
    this.#data = data;
    this.#status = status;
    this.#target = target;
    this.#firmwareVersion = firmwareVersion;
    this.#inspectImage = inspectImage;
    this.#windowPackets = windowPackets;
  }

  // An existing GATT session can outlive the update feature. The caller owns
  // that connection, including cleanup if any OTA channel is unavailable.
  static async fromService(device, service, { target, version, channels }, { inspectImage, windowPackets } = {}) {
    const control = channels?.get(CONTROL) ?? await service.getCharacteristic(CONTROL);
    const data = channels?.get(DATA) ?? await service.getCharacteristic(DATA);
    const status = channels?.get(STATUS) ?? await service.getCharacteristic(STATUS);
    const client = new OtaClient(device, control, data, status, target, version, inspectImage, windowPackets);
    client.#requireConnection();
    return client;
  }

  static async connect(device, {
    readIdentity = readProIdentity, inspectImage = inspectFirmware, windowPackets = WINDOW_PACKETS,
    deferNotifications = false, onStage = () => {},
  } = {}) {
    onStage('建立藍牙連線');
    const gatt = await device.gatt.connect();
    try {
      onStage('尋找韌體更新服務');
      const service = await gatt.getPrimaryService(OTA_SERVICE);
      const identity = await readIdentity({ device, gatt, service, onStage });
      onStage('確認韌體更新通道');
      const client = await OtaClient.fromService(device, service, identity, { inspectImage, windowPackets });
      if (!deferNotifications) await client.#subscribe();
      client.#requireConnection();
      return client;
    } catch (error) {
      if (!gatt.connected) {
        throw new DOMException(`藍牙已中斷。${error?.message || ''}`, 'NetworkError');
      }
      gatt.disconnect();
      throw error;
    }
  }

  get connected() { return this.#device.gatt.connected; }
  get firmwareVersion() { return this.#firmwareVersion; }
  disconnect() { this.#device.gatt.disconnect(); }

  #nextId() {
    this.#id = this.#id % 255 + 1;
    return this.#id;
  }

  #requireConnection() {
    if (!this.connected) throw new Error('藍牙連線已中斷，請重新連線。');
  }

  async #exchange(characteristic, packet, expectedOffset) {
    const [opcode, id] = packet;
    const matches = reply => reply?.opcode === opcode && reply.id === id &&
      (expectedOffset === undefined || reply.result !== 0 || reply.offset === expectedOffset);
    const responseMs = opcode === OP.BEGIN ? 4000 : opcode === OP.END ? 2400 : 900;

    for (let attempt = 0; attempt < RETRIES; attempt++) {
      this.#requireConnection();
      let timer;
      let receive;
      const notified = new Promise(resolve => { receive = resolve; });
      const onValue = () => {
        const reply = decodeStatus(this.#status.value);
        if (matches(reply)) receive(reply);
      };
      const onDisconnect = () => receive(null);
      this.#status.addEventListener('characteristicvaluechanged', onValue);
      this.#device.addEventListener('gattserverdisconnected', onDisconnect);
      try {
        await writeBleCommand(characteristic, packet);
        const deadline = new Promise(resolve => { timer = setTimeout(resolve, responseMs); });
        let reply = await Promise.race([notified, deadline]);
        if (!reply) {
          this.#requireConnection();
          reply = decodeStatus(await this.#status.readValue());
          if (!reply) throw new Error('裝置回覆與 OTA v1 協定不相容。');
        }
        if (matches(reply)) {
          if (reply.result !== 0) throw new DeviceError(reply.result);
          return reply;
        }
      } finally {
        clearTimeout(timer);
        this.#status.removeEventListener('characteristicvaluechanged', onValue);
        this.#device.removeEventListener('gattserverdisconnected', onDisconnect);
      }
    }
    throw new Error('等待裝置回覆逾時，請靠近裝置後重試。');
  }

  #command(opcode, id, payload = []) {
    const packet = new Uint8Array(2 + payload.length);
    packet.set([opcode, id]);
    packet.set(payload, 2);
    return this.#exchange(this.#control, packet);
  }

  async #subscribe() {
    if (this.#subscribed) return;
    await this.#status.startNotifications();
    this.#subscribed = true;
  }

  async info() {
    this.#requireConnection();
    await this.#subscribe();
    return this.#command(OP.INFO, this.#nextId());
  }

  async #sendWindows(id, image, signal, onProgress) {
    let reply = await this.#command(OP.SYNC, id);
    let offset = confirmOffset(reply, 0, 0, image.length);
    let stalled = 0;
    let fast = this.#data.properties?.writeWithoutResponse &&
      typeof this.#data.writeValueWithoutResponse === 'function';
    let limit = MAX_PAYLOAD;

    while (offset < image.length) {
      const size = Math.min(limit, payloadSize(reply));
      let sent = offset;
      for (let index = 0; index < this.#windowPackets && sent < image.length; index++) {
        signal?.throwIfAborted();
        const end = Math.min(sent + size, image.length);
        const packet = makeData(id, image, sent, end);
        sent = end;
        try {
          if (fast) await this.#data.writeValueWithoutResponse(packet);
          else await writeBleCommand(this.#data, packet);
        } catch (error) {
          if (!this.connected || (!fast && limit === DEFAULT_PAYLOAD)) throw error;
          if (fast) fast = false;
          else limit = DEFAULT_PAYLOAD;
          break;
        }
      }

      signal?.throwIfAborted();
      reply = await this.#command(OP.SYNC, id);
      const next = confirmOffset(reply, offset, sent, image.length);
      if (next === offset) {
        if (++stalled >= RETRIES) {
          if (!fast) throw new Error('裝置未確認收到資料，請重新連線後重試。');
          fast = false;
          stalled = 0;
        }
        continue;
      }
      offset = next;
      stalled = 0;
      onProgress(offset, image.length);
    }
  }

  async #sendPackets(id, image, reply, signal, onProgress) {
    let offset = confirmOffset(reply, 0, 0, image.length);
    let limit = MAX_PAYLOAD;
    while (offset < image.length) {
      signal?.throwIfAborted();
      const end = Math.min(offset + Math.min(limit, payloadSize(reply)), image.length);
      try {
        reply = await this.#exchange(this.#data, makeData(id, image, offset, end), end);
      } catch (error) {
        if (!this.connected || error.name !== 'NetworkError' || limit === DEFAULT_PAYLOAD) throw error;
        limit = DEFAULT_PAYLOAD;
        continue;
      }
      offset = confirmOffset(reply, end, end, image.length);
      onProgress(offset, image.length);
    }
  }

  async update(image, { signal, onInfo = () => {}, onProgress = () => {}, onStage = () => {} } = {}) {
    const { target } = this.#inspectImage(image);
    if (target !== this.#target) throw new Error('韌體與已連線裝置的型號不符。');
    signal?.throwIfAborted();
    const info = await this.info();
    onInfo(info);
    if (!info.powerOkay) throw new DeviceError(RESULT.POWER);
    if (!info.ready) throw new DeviceError(RESULT.BUSY);
    if (image.length > info.capacity) throw new DeviceError(RESULT.SIZE);
    const id = this.#nextId();
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, image.length, true);
    let submitted = false;
    let dataFailure;
    const onDataFailure = () => {
      const reply = decodeStatus(this.#status.value);
      if (reply?.opcode === OP.DATA && reply.id === id && reply.phase === PHASE.ERROR &&
          (reply.result === RESULT.IMAGE || reply.result === RESULT.WRITE)) {
        dataFailure ??= new DeviceError(reply.result);
      }
    };

    this.#status.addEventListener('characteristicvaluechanged', onDataFailure);
    try {
      signal?.throwIfAborted();
      await this.#command(OP.HASH, id, md5(image));
      signal?.throwIfAborted();
      const start = await this.#command(OP.BEGIN, id, length);
      confirmOffset(start, 0, 0, image.length);
      onStage('transferring');
      if (start.batch) await this.#sendWindows(id, image, signal, onProgress);
      else await this.#sendPackets(id, image, start, signal, onProgress);

      signal?.throwIfAborted();
      onStage('verifying');
      submitted = true;
      const reply = await this.#command(OP.END, id);
      if (reply.phase !== PHASE.COMPLETE || reply.offset !== image.length || reply.total !== image.length) {
        throw new Error('裝置未回報更新完成。');
      }
      return reply;
    } catch (error) {
      if (submitted && !(error instanceof DeviceError)) {
        const unknown = new Error('未收到最終確認，請查看裝置是否已完成更新並重新啟動。', { cause: error });
        unknown.name = 'OtaOutcomeUnknown';
        throw unknown;
      }
      if (this.connected) {
        try { await this.#command(OP.ABORT, id); }
        catch { this.disconnect(); }
      }
      throw dataFailure ?? error;
    } finally {
      this.#status.removeEventListener('characteristicvaluechanged', onDataFailure);
    }
  }
}
