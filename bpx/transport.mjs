import { discoverOtaChannels, OTA_SERVICE, OTA_TARGET_CHARACTERISTIC, OtaClient } from '../ota.mjs?v=20261215-bpx-ble';
import { SETTINGS_SERVICE } from '../settings.mjs?v=20261215-bpx-ble';
import { flashUsbFirmware } from '../usb.mjs?v=20261211-board-check';
import { withUsbSerialJtagPort } from '../usb-serial.mjs?v=20261210-usb-flash';
import { BPX_TARGET, inspectBpxImage, inspectBpxUsbDevice } from './firmware.mjs?v=20261211-bpx-catalog';

const DISCOVERY = '55c40000-f8eb-11ec-b939-0242ac120002';
const SETTINGS_VERSION = 'c7570005-9040-4c7b-87b1-086ef858ace7';
const USB_SETTINGS = { flashSize: '4MB', flashMode: 'keep', flashFreq: 'keep' };
const text = new TextDecoder();

export function requestBpxBluetooth(bluetooth = navigator.bluetooth) {
  return bluetooth.requestDevice({
    filters: [{ namePrefix: 'BRD' }, { namePrefix: 'BEYBLADE_TOOL' }, { services: [DISCOVERY] }],
    optionalServices: [OTA_SERVICE, SETTINGS_SERVICE],
  });
}

async function optional(operation) {
  try { return await operation(); }
  catch (error) { if (error.name !== 'NotFoundError') throw error; return null; }
}

// BPX V1.5.2 only has 0011–0013. Discover the optional model ID without
// asking the BLE bridge to open a characteristic that is absent on BPX.
async function findModelId(service, channels) {
  if (channels) return channels.get(OTA_TARGET_CHARACTERISTIC);
  try {
    return await service.getCharacteristic(OTA_TARGET_CHARACTERISTIC);
  } catch (error) {
    // Only a missing characteristic is optional. Access, link and read errors remain fatal.
    if (error?.name === 'NotFoundError' ||
        (error?.name === 'Error' && /\bcharacteristic\b.*\bnot found\b/i.test(error.message))) return null;
    throw error;
  }
}

async function readBpxIdentity({ device, gatt, service, onStage }) {
  onStage('確認 BPX 型號');
  const channels = await discoverOtaChannels(service);
  const identity = await findModelId(service, channels);
  if (identity && text.decode(await identity.readValue()).trim() !== BPX_TARGET) {
    throw new Error('此裝置型號與一代 BPX 不符。請選擇對應的產品頁面。');
  }

  onStage('讀取 BPX 韌體版本');
  const settings = await optional(() => gatt.getPrimaryService(SETTINGS_SERVICE));
  const characteristic = settings ? await optional(() => settings.getCharacteristic(SETTINGS_VERSION)) : null;
  const value = characteristic ? text.decode(await characteristic.readValue()).trim() : '';
  const version = /^V\d+(?:\.\d+){0,3}$/i.test(value) ? value.toUpperCase() : null;
  const legacyName = /^(?:BEYBLADE_TOOL_BRD_[\da-f]{4}|BRD_BPX(?:[_-][\da-f]{4})?)$/i.test(device.name ?? '');
  if (!identity && !version && !legacyName) {
    throw new Error('無法確認這台裝置是一代 BPX。請使用 USB 有線燒錄。');
  }
  return { target: BPX_TARGET, version, channels };
}

export async function connectBpxBluetooth(device, { onStage = () => {} } = {}) {
  let stage;
  try {
    return await OtaClient.connect(device, {
      readIdentity: readBpxIdentity,
      inspectImage: bytes => inspectBpxImage(bytes, 'ble'),
      windowPackets: 8,
      deferNotifications: true,
      onStage(next) { stage = next; onStage(next); },
    });
  } catch (error) {
    const detail = error?.name === 'NotFoundError'
      ? '找不到必要的藍牙服務或欄位。請確認選擇的是一代 BPX，或改用 USB 有線連線。'
      : error?.message || String(error);
    throw new Error(`${stage}失敗（${error?.name || 'Error'}）。${detail}`, { cause: error });
  }
}

export async function flashBpxUsb(image, {
  environment = navigator, signal, onStage = () => {}, onProgress, onDevice = () => {}, loadTools,
}) {
  const preflight = new AbortController();
  const active = signal ? AbortSignal.any([signal, preflight.signal]) : preflight.signal;
  let deviceMac;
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
          onDevice(await inspectBpxUsbDevice(read));
        } catch (error) {
          if (!attempt.aborted) preflight.abort(error);
          throw error;
        }
      },
    },
  ), { environment, signal: active, onStage, productName: 'BPX' });
}
