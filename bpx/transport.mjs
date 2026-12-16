import {
  discoverOtaChannels, isMissing, OTA_SERVICE, OTA_TARGET_CHARACTERISTIC, OTA_VERSION_CHARACTERISTIC, OtaClient,
} from '../ota.mjs?v=20261216-bluefy-missing';
import { SETTINGS_SERVICE, SettingsClient } from '../settings.mjs?v=20261216-device-preview';
import { confirmUnverifiedDevice, findDeviceProblem, flashUsbFirmware } from '../usb.mjs?v=20261216-bluefy-missing';
import { connectUsbConfiguration } from '../usb-settings.mjs?v=20261216-device-preview';
import { withUsbSerialJtagPort } from '../usb-serial.mjs?v=20261210-usb-flash';
import { BPX_TARGET, compareBpxVersions, inspectBpxImage, inspectBpxUsbDevice } from './firmware.mjs?v=20261216-bluefy-missing';

const DISCOVERY = '55c40000-f8eb-11ec-b939-0242ac120002';
const SETTINGS_VERSION = 'c7570005-9040-4c7b-87b1-086ef858ace7';
// 每一版設定服務都有的命令與回覆特徵；清單少了它們就不完整。
const SETTINGS_CORE = ['c7570002-9040-4c7b-87b1-086ef858ace7', 'c7570003-9040-4c7b-87b1-086ef858ace7'];
const USB_SETTINGS = { flashSize: '4MB', flashMode: 'keep', flashFreq: 'keep' };
const text = new TextDecoder();
const parseVersion = value => {
  const version = value.replace(/\0+$/, '').trim();
  return /^V\d+(?:\.\d+){0,3}$/i.test(version) ? version.toUpperCase() : null;
};

export function requestBpxBluetooth(bluetooth = navigator.bluetooth) {
  return bluetooth.requestDevice({
    filters: [{ namePrefix: 'BRD' }, { namePrefix: 'BEYBLADE_TOOL' }, { services: [DISCOVERY] }],
    optionalServices: [OTA_SERVICE, SETTINGS_SERVICE],
  });
}

async function optional(operation) {
  try { return await operation(); }
  catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

// 能列出完整的設定特徵時直接查表，不必探測舊韌體沒有的 0005。
async function listSettings(service) {
  if (typeof service.getCharacteristics !== 'function') return null;
  let list;
  try { list = await service.getCharacteristics(); }
  catch { return null; }
  if (!Array.isArray(list) || !list.every(item => typeof item?.uuid === 'string')) return null;
  const byId = new Map(list.map(item => [item.uuid.toLowerCase(), item]));
  return SETTINGS_CORE.every(id => byId.has(id)) ? byId : null;
}

function stageError(stage, error) {
  const detail = error?.message || String(error);
  return new Error(stage + '失敗（' + (error?.name || 'Error') + '）。' + detail, { cause: error });
}

// The device picker may have already established GATT. Opening the workspace
// never requires discovery, subscriptions or a command to the peripheral.
export async function connectBpxBluetooth(device) {
  try {
    if (!device.gatt.connected) await device.gatt.connect();
    if (!device.gatt.connected) throw new DOMException('藍牙已中斷。', 'NetworkError');
  } catch (error) {
    throw stageError('建立藍牙連線', error);
  }
  return new BpxLink(device);
}

class BpxLink {
  #device;
  #legacy;
  #version;
  #identity;
  #closed = false;

  constructor(device) {
    this.#device = device;
    // V1.2–V1.4.2 advertise a distinct name and have no 0005. The newer
    // BEYBLADE_TOOL01 name is shared with PRO and cannot identify a model.
    // A cached name can hide an old device; #readVersionField then checks for 0005.
    this.#legacy = /^(?:BEYBLADE_TOOL_BRD_[\da-f]{4}|BRD_BPX(?:[_-][\da-f]{4})?)$/i.test(device.name ?? '');
    device.addEventListener('gattserverdisconnected', () => { this.#closed = true; }, { once: true });
  }

  get connected() { return !this.#closed && this.#device.gatt.connected; }
  get legacy() { return this.#legacy; }
  get firmwareVersion() { return this.#version; }
  disconnect() {
    if (this.connected) this.#device.gatt.disconnect();
    this.#closed = true;
  }

  #requireConnection() {
    if (!this.connected) throw new DOMException('藍牙已中斷。', 'NetworkError');
  }

  async #readVersionField() {
    const gatt = this.#device.gatt;
    const settings = await optional(() => gatt.getPrimaryService(SETTINGS_SERVICE));
    this.#requireConnection();
    const listed = settings && await listSettings(settings);
    this.#requireConnection();
    const field = listed ? listed.get(SETTINGS_VERSION) ?? null :
      settings && await optional(() => settings.getCharacteristic(SETTINGS_VERSION));
    this.#requireConnection();
    // V1.2–V1.4.2 有設定服務但沒有 0005；PRO 從第一版起都有 0005。手機快取了
    // 舊名稱（例如曾經是 V1.4.4 以後的版本）時，仍可由此認出這些舊版。
    if (settings && !field) this.#legacy = true;
    return field ? text.decode(await field.readValue()) : '';
  }

  async readVersion() {
    this.#requireConnection();
    if (this.#legacy) return null;
    if (this.#version) return this.#version;
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new DOMException('等待裝置回覆逾時。', 'TimeoutError')), 5000);
      });
      const value = await Promise.race([this.#readVersionField(), timeout]);
      this.#requireConnection();
      this.#version = parseVersion(value);
      return this.#version;
    } catch (error) {
      if (!this.connected) error = new DOMException('藍牙已中斷。', 'NetworkError');
      throw stageError('讀取 BPX 韌體版本', error);
    } finally {
      clearTimeout(timer);
    }
  }

  // A live link alone never authorizes a write. Check for a conflicting model
  // before opening either protocol. A failed check leaves the link reusable.
  async #identify(requireOta) {
    this.#requireConnection();
    if (this.#identity) return this.#identity;
    const service = await optional(() => this.#device.gatt.getPrimaryService(OTA_SERVICE));
    if (!service && requireOta) throw new Error('找不到韌體更新服務。可使用參數設定，或改用 USB 更新。');
    // 清單讀取失敗時改用逐一讀取特徵。
    const channels = service && await discoverOtaChannels(service).catch(() => null);
    const characteristic = id => channels ? channels.get(id) :
      service && optional(() => service.getCharacteristic(id));
    const model = await characteristic(OTA_TARGET_CHARACTERISTIC);
    if (model && text.decode(await model.readValue()).trim() !== BPX_TARGET) {
      throw new Error('此裝置型號與一代 BPX 不符。請選擇對應的產品頁面。');
    }
    // V2.0.0 publishes its version beside the model. Older firmware has neither, so it is never probed.
    if (model && !this.#version) {
      const field = await characteristic(OTA_VERSION_CHARACTERISTIC);
      this.#requireConnection();
      if (field) this.#version = parseVersion(text.decode(await field.readValue()));
    }
    const version = await this.readVersion();
    if (!model && !version && !this.#legacy) {
      throw new Error('無法確認這台裝置是一代 BPX。請重試讀取版本，或改用 USB 有線連線。');
    }
    this.#requireConnection();
    const identity = { service, channels, version, target: BPX_TARGET };
    if (service) this.#identity = identity;
    return identity;
  }

  async openOta() {
    const identity = await this.#identify(true);
    return OtaClient.fromService(this.#device, identity.service, identity, {
      inspectImage: bytes => inspectBpxImage(bytes, 'ble'), windowPackets: 8,
    });
  }

  async openSettings() {
    const { version } = await this.#identify(false);
    const lastBpxField = !version || compareBpxVersions(version, 'V1.4.4') < 0 ? 4 :
      compareBpxVersions(version, 'V1.5.2') < 0 ? 9 : compareBpxVersions(version, 'V2.1.0') < 0 ? 11 : 12;
    return SettingsClient.connect(this.#device, { bpx: true, lastBpxField });
  }
}

// USB 參數設定（V2.1.0 起）。裝置沒有回應時回傳 null；回報為 BPX PRO 時拋出錯誤。
export function connectBpxUsbSettings(port, options = {}) {
  return connectUsbConfiguration(port, { ...options, product: 'bpx' });
}

// The image is always validated. A board that cannot be identified is flashed only after confirmUnverified agrees.
export async function flashBpxUsb(image, {
  environment = navigator, signal, onStage = () => {}, onProgress, onDevice = () => {}, confirmUnverified, loadTools,
}) {
  const preflight = new AbortController();
  const active = signal ? AbortSignal.any([signal, preflight.signal]) : preflight.signal;
  let deviceMac;
  let forced = false;
  return withUsbSerialJtagPort((port, attempt, beginWrite) => flashUsbFirmware(
    port, async () => [{ address: 0, data: await image }], {
      signal: attempt,
      onStage,
      onProgress,
      loadTools,
      beginWrite,
      flashSettings: USB_SETTINGS,
      eraseAll: true,
      validate: ([{ data }]) => inspectBpxImage(data, 'usb'),
      async checkDevice(loader, read) {
        try {
          const mac = await loader.chip.readMac(loader);
          if (deviceMac && deviceMac !== mac) throw new Error('請重新接上原本要燒錄的 BPX。');
          deviceMac = mac;
          let device = { blank: false, version: null, unverified: true };
          const problem = await findDeviceProblem(read, async checked => { device = await inspectBpxUsbDevice(checked); });
          if (problem && !forced) {
            await confirmUnverifiedDevice(problem, confirmUnverified);
            forced = true;
          }
          onDevice(device);
        } catch (error) {
          if (!attempt.aborted) preflight.abort(error);
          throw error;
        }
      },
    },
  ), { environment, signal: active, onStage, productName: 'BPX' });
}
