import { writeBleCommand } from './ble-write.mjs';

const uuid = suffix => `c757000${suffix}-9040-4c7b-87b1-086ef858ace7`;
export const SETTINGS_SERVICE = uuid('1');
export const USB_SETTINGS = Object.freeze({ identify: 0x30, read: 0x31, release: 0x32 });
const command = {
  read: 1, stage: 2, save: 3, discard: 5,
  readPalette: 0x10, stagePalette: 0x11, savePalette: 0x12, discardPalette: 0x13,
  readScene: 0x15, stageScene: 0x16, clearScene: 0x17, previewPalette: 0x18,
};
// 在裝置上預覽配色需要的韌體版本。
export const PALETTE_PREVIEW_FIRST_VERSION = 'V1.2.0';
const status = { ok: 0, pending: 1, saved: 2, badCommand: 5 };
const settingsErrors = {
  3: '裝置拒絕了封包長度。', 4: '裝置的設定協定版本不相容。',
  5: '這版韌體尚未支援此項設定。', 6: '裝置無法識別指定的設定。',
  7: '數值超出裝置支援的範圍。', 8: '裝置忙碌，請停止量測或等待上一筆儲存完成。',
  9: '裝置儲存失敗，請重新讀取目前設定。', 10: '裝置無法識別設定封包。',
};

export const PARAMETERS = [
  { id: 5, label: '背光亮度', unit: '%', min: 10, max: 100, step: 10 },
  { id: 6, label: 'SP IR 功率', unit: '%', min: 0, max: 100, step: 1 },
  { id: 7, label: 'LOAD 感測門檻', unit: 'ADC', min: 1, max: 4095, step: 1 },
  { id: 3, label: '量測結束門檻', unit: '%', min: 1, max: 100, step: 1 },
];

// The optional third option entry is the first BPX firmware that accepts that value.
export const BPX_PARAMETERS = [
  { id: 1, label: '偵測模式', min: 0, max: 2, step: 1, options: [
    [0, '裝載偵測（LOAD）'], [1, '自動偵測（AUTO）'], [2, '觸發偵測（TRIGGER）', 'V2.0.1'],
  ] },
  { id: 2, label: '自動偵測門檻', unit: 'RPM', min: 1, max: 59999, step: 1 },
  { id: 3, label: '結束判定', unit: '%', min: 1, max: 100, step: 1 },
  { id: 6, label: '鎖定時間', unit: 'ms', min: 1000, max: 10000, step: 1 },
  { id: 4, label: '充電時關閉藍牙', min: 0, max: 1, step: 1, options: [[0, '關閉'], [1, '開啟']] },
  { id: 9, label: '藍牙功能', min: 0, max: 1, step: 1, options: [[0, '啟用'], [1, '停用']] },
  { id: 8, label: '螢幕顯示方向', min: 0, max: 1, step: 1, options: [[0, '正向'], [1, '反向（180°）']] },
  { id: 5, label: '電池容量', unit: 'mAh', min: 100, max: 5000, step: 1 },
  { id: 7, label: '充電補償電流', unit: 'mA', min: 10, max: 1000, step: 1 },
];
// 一代 BPX V2.1.0 起可停用藍牙。經由藍牙讀到的生效值一定是 0。
export const BPX_BLUETOOTH_DISABLED = 9;
const bpxExtendedParameters = [[5, '8'], [6, '9'], [7, 'a'], [8, 'b'], [9, 'c']];

function accept(reply, expected) {
  const code = reply.getUint8(4);
  if (code !== expected) throw new Error(settingsErrors[code] ?? `無法儲存設定（${code}）。`);
  return reply;
}

export class SettingsClient {
  #exchangePacket;
  #readOptional;
  #bpx;
  #sequence = crypto.getRandomValues(new Uint8Array(1))[0];
  // 藍牙與 USB 一次只能等一筆回覆；預覽的定時命令和使用者操作依序送出。
  #queue = Promise.resolve();

  constructor(exchangePacket, readOptional, { bpx = false } = {}) {
    this.#exchangePacket = exchangePacket;
    this.#readOptional = readOptional;
    this.#bpx = bpx;
  }

  static async connect(device, options) {
    const service = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
    const request = await service.getCharacteristic(uuid('2'));
    const response = await service.getCharacteristic(uuid('3'));
    await response.startNotifications();
    return new SettingsClient((packet, saving) => exchangeBle(device, request, response, packet, saving),
      (suffix, length) => {
        // Older BPX firmware has no extended fields, or only 0008 and 0009.
        if (options?.bpx && parseInt(suffix, 16) > options.lastBpxField) return null;
        return readOptional(service, suffix, length, options?.bpx);
      }, options);
  }

  #exchange(opcode, parameter = 0, value = 0, scene = 0) {
    const run = () => {
      this.#sequence = this.#sequence % 255 + 1;
      const packet = Uint8Array.of(0xc1, 1, opcode, this.#sequence, parameter, value & 255, value >> 8, scene);
      const saving = opcode === command.save || opcode === command.savePalette;
      return this.#exchangePacket(packet, saving);
    };
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => {});
    return result;
  }

  async readSettings() {
    if (!this.#readOptional) {
      const result = accept(await this.#exchange(USB_SETTINGS.read), status.ok);
      // 一代 BPX 的 USB 讀值一次回傳全部生效值。
      if (this.#bpx) {
        return new Map([
          [1, result.getUint8(6)], [2, result.getUint16(7, true)], [3, result.getUint8(9)], [4, result.getUint8(10)],
          [5, result.getUint16(11, true)], [6, result.getUint16(13, true)], [7, result.getUint16(15, true)],
          [8, result.getUint8(17)], [9, result.getUint8(18)],
        ]);
      }
      return new Map([[3, result.getUint8(10)], [5, result.getUint8(6)], [6, result.getUint8(7)], [7, result.getUint16(8, true)]]);
    }
    const result = accept(await this.#exchange(command.read), status.ok);
    if (this.#bpx) {
      const values = new Map([
        [1, result.getUint8(7)], [2, result.getUint16(8, true)],
        [3, result.getUint8(15)], [4, result.getUint8(10)],
      ]);
      for (const [id, suffix] of bpxExtendedParameters) {
        const value = await this.#readOptional(suffix, 4);
        if (value) values.set(id, value.getUint16(0, true));
      }
      return values;
    }
    const values = new Map([[3, result.getUint8(15)]]);
    const pwm = await this.#readOptional('5', 4);
    if (pwm) {
      values.set(5, pwm.getUint8(0));
      values.set(6, pwm.getUint8(1));
    }
    const load = await this.#readOptional('6', 4);
    if (load) values.set(7, load.getUint16(0, true));
    return values;
  }

  async readPalette(count, schema) {
    const colors = new Uint16Array(count);
    for (let first = 0; first < count; first += 6) {
      const result = await this.#exchange(command.readPalette, first);
      if (first === 0 && result.getUint8(4) === status.badCommand) return null;
      accept(result, status.ok);
      if (result.getUint8(6) !== count || result.getUint8(7) !== schema) {
        throw new Error('韌體的色票格式與網站版本不相容。');
      }
      for (let index = 0; index < 6 && first + index < count; ++index) {
        colors[first + index] = result.getUint16(8 + index * 2, true);
      }
    }
    return colors;
  }

  async readPaletteOverrides(sceneCount) {
    const overrides = [];
    for (let scene = 0; scene < sceneCount; scene++) {
      let count;
      let lastRole = -1;
      for (let chunk = 0; chunk === 0 || chunk * 4 < count; chunk++) {
        const result = await this.#exchange(command.readScene, chunk, 0, scene);
        if (scene === 0 && chunk === 0 && result.getUint8(4) === status.badCommand) return null;
        accept(result, status.ok);
        count ??= result.getUint8(7);
        if (result.getUint8(6) !== scene || result.getUint8(7) !== count || count > 127) {
          throw new Error('裝置回傳的畫面色票格式不相容。');
        }
        for (let slot = 0; slot < Math.min(4, count - chunk * 4); slot++) {
          const offset = 8 + slot * 3;
          const role = result.getUint8(offset);
          if (role <= lastRole || role >= 127) throw new Error('裝置回傳無效的畫面色票。');
          overrides.push({ scene, role, value: result.getUint16(offset + 1, true) });
          lastRole = role;
        }
      }
    }
    return overrides;
  }

  async #commit(changes, discard, save) {
    if (changes.length === 0) return;
    accept(await this.#exchange(discard), status.ok);
    try {
      for (const request of changes) {
        accept(await this.#exchange(...request), status.ok);
      }
      accept(await this.#exchange(save), status.saved);
    } catch (error) {
      await this.#exchange(discard).catch(() => {});
      throw error;
    }
  }

  async saveParameters(changes) {
    const parameters = this.#bpx ? BPX_PARAMETERS : PARAMETERS;
    for (const [id, value] of changes) {
      const parameter = parameters.find(item => item.id === id);
      const valid = parameter && value >= parameter.min && value <= parameter.max && (value - parameter.min) % parameter.step === 0;
      if (!Number.isInteger(value) || !valid) throw new Error('數值超出裝置支援的範圍。');
    }
    await this.#commit(changes.map(([id, value]) => [command.stage, id, value]), command.discard, command.save);
  }

  async savePalette(changes, sceneChanges = []) {
    await this.#commit(paletteRequests(changes, sceneChanges), command.discardPalette, command.savePalette);
  }

  // 以下用於在裝置上預覽：草稿逐筆暫存，確認後才儲存。
  async stagePalette(changes, sceneChanges = []) {
    for (const request of paletteRequests(changes, sceneChanges)) {
      accept(await this.#exchange(...request), status.ok);
    }
  }

  async previewPalette(enabled) {
    const result = await this.#exchange(command.previewPalette, enabled ? 1 : 0);
    if (result.getUint8(4) === status.badCommand) {
      throw new Error(`裝置韌體需更新至 ${PALETTE_PREVIEW_FIRST_VERSION} 以上才能在裝置上預覽配色。`);
    }
    accept(result, status.ok);
  }

  // 捨棄裝置上的配色草稿；預覽中時裝置同時恢復已儲存的配色。
  async discardPalette() {
    accept(await this.#exchange(command.discardPalette), status.ok);
  }

  async commitPalette() {
    accept(await this.#exchange(command.savePalette), status.saved);
  }
}

function paletteRequests(changes, sceneChanges) {
  for (const [id, value] of changes) {
    if (!Number.isInteger(id) || id < 0 || id >= 255 || !Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new Error('色號超出 RGB565 的範圍。');
    }
  }
  const requests = changes.map(([id, value]) => [command.stagePalette, id, value]);
  for (const { scene, role, value } of sceneChanges) {
    if (!Number.isInteger(scene) || scene < 0 || scene >= 12 || !Number.isInteger(role) || role < 0 || role >= 127 ||
        (value !== null && (!Number.isInteger(value) || value < 0 || value > 0xffff))) {
      throw new Error('畫面色票超出支援的範圍。');
    }
    requests.push([value === null ? command.clearScene : command.stageScene, role, value ?? 0, scene]);
  }
  return requests;
}

export function isSettingsReply(result, packet, saving) {
  return result?.byteLength === 20 && result.getUint8(0) === 0xc2 && result.getUint8(1) === 1 &&
    result.getUint8(2) === packet[2] && result.getUint8(3) === packet[3] && result.getUint8(5) === packet[4] &&
    (!saving || result.getUint8(4) !== status.pending);
}

async function exchangeBle(device, request, response, packet, saving) {
  if (!device.gatt.connected) throw new Error('藍牙已中斷，請重新連線確認設定。');
  const matches = value => isSettingsReply(value, packet, saving);
  let resolve, timeout;
  const result = new Promise(receive => { resolve = receive; });
  const onValue = () => { if (matches(response.value)) resolve(response.value); };
  const onDisconnect = () => resolve(null);
  response.addEventListener('characteristicvaluechanged', onValue);
  device.addEventListener('gattserverdisconnected', onDisconnect);
  try {
    await writeBleCommand(request, packet);
    timeout = setTimeout(onDisconnect, saving ? 5500 : 1600);
    const notification = await result;
    if (notification) return notification;
    if (!device.gatt.connected) throw new Error('藍牙已中斷，請重新連線確認設定。');
    const snapshot = await response.readValue();
    if (matches(snapshot)) return snapshot;
    throw new Error('等待設定回覆逾時。請重新連線確認目前的設定。');
  } finally {
    clearTimeout(timeout);
    response.removeEventListener('characteristicvaluechanged', onValue);
    device.removeEventListener('gattserverdisconnected', onDisconnect);
  }
}

async function readOptional(service, suffix, length, bpx) {
  try {
    const characteristic = await service.getCharacteristic(uuid(suffix));
    const value = await characteristic.readValue();
    if (value.byteLength !== length) throw new Error('裝置回傳的設定格式不相容。');
    return value;
  } catch (error) {
    if (error.name === 'NotFoundError' ||
        (bpx && error.name === 'Error' && /characteristic.*not found/i.test(error.message))) return null;
    throw error;
  }
}
