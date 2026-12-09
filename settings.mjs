const uuid = suffix => `c757000${suffix}-9040-4c7b-87b1-086ef858ace7`;
export const SETTINGS_SERVICE = uuid('1');
const command = {
  read: 1, stage: 2, save: 3, discard: 5,
  readPalette: 0x10, stagePalette: 0x11, savePalette: 0x12, discardPalette: 0x13,
};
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
  { id: 4, label: '充電時停用藍牙', toggle: true },
  { id: 8, label: '藍牙啟用', toggle: true },
];

function accept(reply, expected) {
  const code = reply.getUint8(4);
  if (code !== expected) throw new Error(settingsErrors[code] ?? `無法儲存設定（${code}）。`);
  return reply;
}

export class SettingsClient {
  #device;
  #service;
  #request;
  #response;
  #sequence = crypto.getRandomValues(new Uint8Array(1))[0];

  constructor(device, service, request, response) {
    this.#device = device;
    this.#service = service;
    this.#request = request;
    this.#response = response;
  }

  static async connect(device) {
    const service = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
    const request = await service.getCharacteristic(uuid('2'));
    const response = await service.getCharacteristic(uuid('3'));
    await response.startNotifications();
    return new SettingsClient(device, service, request, response);
  }

  async #exchange(opcode, parameter = 0, value = 0) {
    this.#sequence = this.#sequence % 255 + 1;
    const sequence = this.#sequence;
    const packet = Uint8Array.of(0xc1, 1, opcode, sequence, parameter, value & 255, value >> 8, 0);
    const saving = opcode === command.save || opcode === command.savePalette;
    const matches = result => result?.byteLength === 20 && result.getUint8(0) === 0xc2 &&
      result.getUint8(1) === 1 && result.getUint8(2) === opcode && result.getUint8(3) === sequence &&
      result.getUint8(5) === parameter && (!saving || result.getUint8(4) !== status.pending);

    let resolve, timeout;
    const result = new Promise(receive => { resolve = receive; });
    const onValue = () => {
      if (matches(this.#response.value)) resolve(this.#response.value);
    };
    const onDisconnect = () => resolve(null);
    this.#response.addEventListener('characteristicvaluechanged', onValue);
    this.#device.addEventListener('gattserverdisconnected', onDisconnect);
    try {
      await this.#request.writeValueWithResponse(packet);
      timeout = setTimeout(onDisconnect, saving ? 5500 : 1600);
      const notification = await result;
      if (notification) return notification;
      if (!this.#device.gatt.connected) throw new Error('藍牙已中斷，請重新連線確認設定。');
      const snapshot = await this.#response.readValue();
      if (matches(snapshot)) return snapshot;
      throw new Error('等待設定回覆逾時。請重新連線確認目前的設定。');
    } finally {
      clearTimeout(timeout);
      this.#response.removeEventListener('characteristicvaluechanged', onValue);
      this.#device.removeEventListener('gattserverdisconnected', onDisconnect);
    }
  }

  async #readOptional(suffix, length) {
    try {
      const characteristic = await this.#service.getCharacteristic(uuid(suffix));
      const value = await characteristic.readValue();
      if (value.byteLength !== length) throw new Error('裝置回傳的設定格式不相容。');
      return value;
    } catch (error) {
      if (error.name === 'NotFoundError') return null;
      throw error;
    }
  }

  async readSettings() {
    const result = accept(await this.#exchange(command.read), status.ok);
    const values = new Map([[3, result.getUint8(15)], [4, result.getUint8(10)]]);
    const pwm = await this.#readOptional('5', 4);
    if (pwm) {
      values.set(5, pwm.getUint8(0));
      values.set(6, pwm.getUint8(1));
    }
    const load = await this.#readOptional('6', 4);
    if (load) values.set(7, load.getUint16(0, true));
    const ble = await this.#readOptional('7', 2);
    if (ble) values.set(8, ble.getUint8(0));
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

  async #commit(changes, discard, stage, save) {
    if (changes.length === 0) return;
    accept(await this.#exchange(discard), status.ok);
    try {
      for (const [parameter, value] of changes) {
        accept(await this.#exchange(stage, parameter, value), status.ok);
      }
      accept(await this.#exchange(save), status.saved);
    } catch (error) {
      if (this.#device.gatt.connected) await this.#exchange(discard).catch(() => {});
      throw error;
    }
  }

  async saveParameters(changes) {
    for (const [id, value] of changes) {
      const parameter = PARAMETERS.find(item => item.id === id);
      const valid = parameter?.toggle ? value === 0 || value === 1 :
        parameter && value >= parameter.min && value <= parameter.max && (value - parameter.min) % parameter.step === 0;
      if (!Number.isInteger(value) || !valid) throw new Error('數值超出裝置支援的範圍。');
    }
    await this.#commit(changes, command.discard, command.stage, command.save);
  }

  async savePalette(changes) {
    for (const [id, value] of changes) {
      if (!Number.isInteger(id) || id < 0 || id >= 255 || !Number.isInteger(value) || value < 0 || value > 0xffff) {
        throw new Error('色號超出 RGB565 的範圍。');
      }
    }
    await this.#commit(changes, command.discardPalette, command.stagePalette, command.savePalette);
  }
}
