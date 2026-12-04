import { md5 } from './md5.mjs';
import { BPX_PRO_TARGET, inspectFirmware, SLOT_SIZE } from './ota.mjs';

export const APP_IMAGE = 'BRD_BPX_PRO_IDF.bin';
export const USB_FLASH_SETTINGS = { flashMode: 'dio', flashFreq: '80m', flashSize: '4MB' };
export const USB_FLASH_LAYOUT = [
  { file: 'bootloader.bin', address: 0x0, maxSize: 0x8000 },
  { file: 'partition-table.bin', address: 0x8000, maxSize: 0x1000 },
  { file: 'ota_data_initial.bin', address: 0xe000, maxSize: 0x2000 },
  { file: APP_IMAGE, address: 0x10000, maxSize: SLOT_SIZE },
];

const firmwareDirectory = new URL('./firmware/', import.meta.url);
const loadEsptool = () => import('./vendor/esptool-js-0.7.1.mjs');
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

function validateManifest(manifest) {
  if (manifest?.target !== BPX_PRO_TARGET) throw new Error('USB 韌體清單缺少相容的 BPX PRO 型號。');
  if (manifest.chip !== 'ESP32-C3' || typeof manifest.version !== 'string' || !manifest.version ||
      !Array.isArray(manifest.parts) || manifest.parts.length !== USB_FLASH_LAYOUT.length) {
    throw new Error('USB 韌體清單與本裝置的分區配置不符。');
  }
  for (const [index, expected] of USB_FLASH_LAYOUT.entries()) {
    const part = manifest.parts[index];
    if (part?.file !== expected.file || part.address !== expected.address ||
        !Number.isSafeInteger(part.size) || part.size <= 0 || part.size > expected.maxSize ||
        !/^[a-f\d]{64}$/.test(part.sha256)) {
      throw new Error('USB 韌體清單與本裝置的分區配置不符。');
    }
  }
  return manifest;
}

export async function loadUsbManifest(fetchFile = fetch) {
  const response = await fetchFile(new URL('usb-manifest.json', firmwareDirectory), { cache: 'no-cache' });
  if (!response.ok) throw new Error('無法下載 USB 韌體清單。');
  return validateManifest(await response.json());
}

export async function loadUsbImages(manifest, fetchFile = fetch) {
  const images = await Promise.all(validateManifest(manifest).parts.map(async part => {
    const response = await fetchFile(new URL(part.file, firmwareDirectory), { cache: 'no-cache' });
    if (!response.ok) throw new Error(`無法下載 USB 韌體檔案 ${part.file}。`);
    const data = new Uint8Array(await response.arrayBuffer());
    const hash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
    if (data.length !== part.size || hash !== part.sha256) {
      throw new Error(`USB 韌體檔案校驗失敗 ${part.file}。`);
    }
    if (part.file === APP_IMAGE) {
      const { version, target } = inspectFirmware(data);
      if (version !== manifest.version || target !== manifest.target) {
        throw new Error('USB 韌體型號或版本與清單不符。');
      }
    }
    return { address: part.address, data };
  }));
  return images;
}

export async function flashUsbFirmware(port, images, {
  loadTools = loadEsptool,
  onStage = () => {},
  onProgress = () => {},
} = {}) {
  const { Transport, ESPLoader } = await loadTools();
  const transport = new Transport(port);
  try {
    const loader = new ESPLoader({ transport, baudrate: 460800, romBaudrate: 115200 });
    onStage('connecting');
    await loader.main();
    if (loader.chip.CHIP_NAME !== 'ESP32-C3') throw new Error('請選擇 BRD BPX PRO 的 ESP32-C3 序列埠。');
    if (await loader.detectFlashSize() !== USB_FLASH_SETTINGS.flashSize) {
      throw new Error('無法確認裝置使用本韌體所需的 4 MB Flash。');
    }

    let size = 0;
    const offsets = images.map(({ data }) => {
      const start = size;
      size += data.length;
      return start;
    });

    onStage('writing');
    await loader.writeFlash({
      ...USB_FLASH_SETTINGS,
      fileArray: images,
      eraseAll: false,
      compress: true,
      calculateMD5Hash: image => hex(md5(image)),
      reportProgress(index, written, total) {
        const bytes = Math.floor(images[index].data.length * written / total);
        onProgress(offsets[index] + bytes, size);
      },
    });

    onStage('restarting');
    try {
      await loader.after('hard_reset');
      return { restarted: true };
    } catch {
      return { restarted: false };
    }
  } finally {
    // Native USB may disconnect as the chip resets. Keep the original write result.
    await transport.disconnect().catch(() => {});
  }
}
