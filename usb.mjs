import { crc32 } from './crc32.mjs';
import { createQcNvsPage, isCompletedQc, readCompletedQc } from './factory-qc.mjs';
import { md5 } from './md5.mjs';
import { BPX_PRO_TARGET, inspectFirmware, SLOT_SIZE } from './ota.mjs?v=20261216-bluefy-missing';
import { ESPRESSIF_VID, USB_SERIAL_JTAG_PID, withUsbSerialJtagPort } from './usb-serial.mjs?v=20261210-usb-flash';

export { requestUsbPort, USB_SERIAL_JTAG_NAME, usbSupported } from './usb-serial.mjs?v=20261210-usb-flash';

export const APP_IMAGE = 'BRD_BPX_PRO_IDF.bin';
export const USB_FLASH_SETTINGS = { flashMode: 'dio', flashFreq: '80m', flashSize: '4MB' };
export const USB_FLASH_LAYOUT = [
  { file: 'bootloader.bin', address: 0x0, maxSize: 0x8000 },
  { file: 'partition-table.bin', address: 0x8000, maxSize: 0x1000 },
  { file: 'ota_data_initial.bin', address: 0xe000, maxSize: 0x2000 },
  { file: APP_IMAGE, address: 0x10000, maxSize: SLOT_SIZE },
];

// BPX PRO 燒錄檔與 usb-manifest.json 的資料夾，相對於網站根目錄。
export const USB_FIRMWARE_FOLDER = 'firmware/bpx-pro/';
const firmwareDirectory = new URL(USB_FIRMWARE_FOLDER, import.meta.url);
const ROM_BAUD_RATE = 115200;
const FLASH_SECTOR_SIZE = 0x1000;
const PARTITION_TABLE_SIZE = 0xc00;
const PARTITION_ENTRY_SIZE = 32;
const OTA_RECORD_SIZE = 32;
const APP_PREFIX_SIZE = 320;
const APP_DESCRIPTOR_OFFSET = 32;
const APP_DESCRIPTOR_SIZE = 256;
const NVS_ADDRESS = 0x9000;
const NVS_SIZE = 0x5000;
const LEGACY_OTA1_ADDRESS = 0x150000;
const OTA1_ADDRESS = 0x200000;
// V1.1.0 起的分區表：縮小兩個 OTA 分區，騰出 704 KiB 自訂開機畫面分區。
const LOGO_TABLE_SLOT_SIZE = 0x1a0000;
const LOGO_TABLE_OTA1_ADDRESS = 0x1b0000;
const APP_SLOT_ADDRESSES = [LEGACY_OTA1_ADDRESS, LOGO_TABLE_OTA1_ADDRESS, OTA1_ADDRESS];
const METADATA_READ_TIMEOUT = 3000;
const CLEANUP_TIMEOUT = 1800;
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const isErased = bytes => bytes.every(byte => byte === 0xff);

async function loadEsptool() {
  const { ESPLoader, Transport } = await import('./vendor/esptool-js-0.7.1.mjs');
  // Version 0.7.1 leaves its writer locked when a transfer fails.
  class UsbTransport extends Transport {
    connect(...options) {
      this.connectionSignal?.throwIfAborted();
      return super.connect(...options);
    }

    setDTR(active) {
      this.connectionSignal?.throwIfAborted();
      return super.setDTR(active);
    }

    setRTS(active) {
      this.connectionSignal?.throwIfAborted();
      return super.setRTS(active);
    }

    read(timeout) {
      // The bundled reader polls its buffer until the command deadline even after USB detach.
      return runUntilAbort(() => super.read(timeout), this.connectionSignal);
    }

    async write(data) {
      this.connectionSignal?.throwIfAborted();
      const writer = this.device.writable?.getWriter();
      if (!writer) throw new Error('USB 連線已中斷，請重新連線。');
      try {
        await writer.write(this.slipWriter(data));
      } finally {
        writer.releaseLock();
      }
    }

    async waitForUnlock(timeout) {
      const deadline = Date.now() + CLEANUP_TIMEOUT;
      while (this.device.readable?.locked || this.device.writable?.locked) {
        if (Date.now() >= deadline) throw new Error('無法釋放 USB 連線。');
        await new Promise(resolve => setTimeout(resolve, timeout));
      }
    }
  }
  return { ESPLoader, Transport: UsbTransport };
}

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

export async function loadUsbManifest(fetchFile = fetch, signal) {
  const response = await fetchFile(new URL('usb-manifest.json', firmwareDirectory), { cache: 'no-cache', signal });
  if (!response.ok) throw new Error('無法載入發布的韌體清單。');
  return validateManifest(await response.json());
}

async function loadImage(manifest, part, fetchFile, signal) {
  const response = await fetchFile(new URL(part.file, firmwareDirectory), { cache: 'no-cache', signal });
  if (!response.ok) throw new Error(`無法下載韌體檔案 ${part.file}。`);
  const data = new Uint8Array(await response.arrayBuffer());
  const hash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
  signal?.throwIfAborted();
  if (data.length !== part.size || hash !== part.sha256) {
    throw new Error(`韌體檔案校驗失敗 ${part.file}。`);
  }
  if (part.file === APP_IMAGE) {
    const { version, target } = inspectFirmware(data);
    if (version !== manifest.version || target !== manifest.target) {
      throw new Error('韌體型號或版本與清單不符。');
    }
  }
  return { address: part.address, data };
}

export async function loadUsbImages(manifest, fetchFile = fetch, signal) {
  const { parts } = validateManifest(manifest);
  const images = await Promise.all(parts.map(part => loadImage(manifest, part, fetchFile, signal)));
  // 應用程式必須放得進同捆分區表的開機槽：V1.1.0 起開機槽縮小為 1664 KiB。
  const { apps } = inspectPartitions(images[1].data);
  if (images[3].data.length > Math.min(...apps.map(({ size }) => size))) {
    throw new Error('USB 韌體超出分區表的開機槽大小。');
  }
  return images;
}

export async function loadUsbApplication(manifest, fetchFile = fetch, signal) {
  const application = validateManifest(manifest).parts.at(-1);
  const { data } = await loadImage(manifest, application, fetchFile, signal);
  return data;
}

async function createLoader(port, loadTools) {
  const { Transport, ESPLoader } = await loadTools();
  const transport = new Transport(port);
  const info = port.getInfo?.();
  const nativeUsb = info?.usbVendorId === ESPRESSIF_VID && info.usbProductId === USB_SERIAL_JTAG_PID;
  const loader = new ESPLoader({ transport, romBaudrate: ROM_BAUD_RATE,
    baudrate: nativeUsb ? ROM_BAUD_RATE : 460800,
  });
  return { transport, loader };
}

async function enterDownloadMode(loader, onStage) {
  onStage('connecting');
  await loader.main();
  if (loader.chip.CHIP_NAME !== 'ESP32-C3') throw new Error('請選擇 BRD BPX PRO 的 ESP32-C3 序列埠。');
  if (await loader.detectFlashSize() !== USB_FLASH_SETTINGS.flashSize) {
    throw new Error('無法確認裝置使用本韌體所需的 4 MB Flash。');
  }
}

async function cleanup(operation) {
  let timeout;
  try {
    return await Promise.race([
      Promise.resolve().then(operation).then(() => true),
      new Promise(resolve => { timeout = setTimeout(() => resolve(false), CLEANUP_TIMEOUT); }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function restartUsbDevice(loader, transport) {
  // The bundled hard reset deasserts RTS. Assert it first to actually pulse reset.
  if (!await cleanup(() => transport.setDTR?.(false))) return false;
  if (!await cleanup(() => transport.setRTS?.(true))) return false;
  return cleanup(() => loader.after('hard_reset'));
}

async function readFlashMetadata(loader, transport, address, size) {
  const bytes = await loader.readFlash(address, size);
  if (bytes.length !== size) throw new Error('USB 韌體資訊讀取不完整。');
  // The stub sends a separate MD5 packet which readFlash in 0.7.1 leaves pending.
  const digest = await transport.read(METADATA_READ_TIMEOUT);
  if (hex(digest) !== hex(md5(bytes))) throw new Error('USB 韌體資訊校驗失敗。');
  return bytes;
}

export function inspectPartitions(bytes, productName = 'BPX PRO') {
  const invalid = () => new Error(`無法辨識 ${productName} 的 Flash 分區表。`);
  const table = view(bytes);
  const entries = [];
  for (let offset = 0; offset < bytes.length; offset += PARTITION_ENTRY_SIZE) {
    const magic = table.getUint16(offset, true);
    if (magic === 0xffff && isErased(bytes.subarray(offset))) break;
    if (magic === 0xebeb && isErased(bytes.subarray(offset + 2, offset + 16)) &&
        isErased(bytes.subarray(offset + PARTITION_ENTRY_SIZE)) &&
        hex(bytes.subarray(offset + 16, offset + 32)) === hex(md5(bytes.subarray(0, offset)))) {
      break;
    }
    if (magic !== 0x50aa || table.getUint32(offset + 28, true) !== 0) throw invalid();
    entries.push({ type: bytes[offset + 2], subtype: bytes[offset + 3],
      address: table.getUint32(offset + 4, true), size: table.getUint32(offset + 8, true),
    });
  }

  const app0 = entries.find(({ type, subtype }) => type === 0 && subtype === 0x10);
  const app1 = entries.find(({ type, subtype }) => type === 0 && subtype === 0x11);
  const otaAddress = USB_FLASH_LAYOUT[2].address;
  const shared = [
    [1, 2, NVS_ADDRESS, NVS_SIZE], // NVS
    [1, 0, otaAddress, 0x2000], // OTA selection records
  ];
  const apps = (ota1Address, slotSize) => [
    [0, 0x10, USB_FLASH_LAYOUT[3].address, slotSize],
    [0, 0x11, ota1Address, slotSize],
  ];
  const layouts = [
    // 最早的板子：兩個 1.25 MiB 應用程式分區、core dump 與 SPIFFS。
    [...shared, ...apps(LEGACY_OTA1_ADDRESS, 0x140000), [1, 3, 0x3f0000, 0x10000], [1, 0x82, 0x290000, 0x160000]],
    // V1.0.x：兩個 1984 KiB 應用程式分區與 core dump。
    [...shared, ...apps(OTA1_ADDRESS, SLOT_SIZE), [1, 3, 0x3f0000, 0x10000]],
    // V1.1.0 起：兩個 1664 KiB 應用程式分區與自訂開機畫面分區。
    [...shared, ...apps(LOGO_TABLE_OTA1_ADDRESS, LOGO_TABLE_SLOT_SIZE), [1, 0x40, 0x350000, 0xb0000]],
  ];
  const matches = layout => entries.length === layout.length && layout.every(([type, subtype, address, size]) =>
    entries.some(entry => entry.type === type && entry.subtype === subtype &&
      entry.address === address && entry.size === size));
  if (!layouts.some(matches)) throw invalid();
  return { otaAddress, apps: [app0, app1] };
}

export async function inspectUsbDevicePartitions(read, productName) {
  const table = await read(USB_FLASH_LAYOUT[1].address, PARTITION_TABLE_SIZE);
  if (!isErased(table)) return inspectPartitions(table, productName);

  // An interrupted erase can leave an application even when the partition table is gone.
  for (const address of [USB_FLASH_LAYOUT[0].address, USB_FLASH_LAYOUT[3].address, ...APP_SLOT_ADDRESSES]) {
    if (!isErased(await read(address, APP_PREFIX_SIZE))) {
      throw new Error(`無法辨識 ${productName} 的 Flash 分區表，裝置仍有韌體資料。`);
    }
  }
  return null;
}

export function otaSequence(bytes) {
  const record = view(bytes);
  const sequence = record.getUint32(0, true);
  const state = record.getUint32(24, true);
  if (sequence === 0xffffffff || state === 3 || state === 4) return null;

  return crc32(bytes.subarray(0, 4), 0xffffffff) === record.getUint32(28, true) ? sequence : null;
}

const decoder = new TextDecoder();
function descriptorField(bytes, offset) {
  const value = bytes.subarray(offset, offset + 32);
  const end = value.indexOf(0);
  return end >= 0 ? decoder.decode(value.subarray(0, end)) : '';
}

function verifyInstalledAppTarget(bytes, slotSize, allowDamaged = false) {
  const application = view(bytes);
  const segmentSize = application.getUint32(28, true);
  if (bytes[0] !== 0xe9 || bytes[1] < 1 || bytes[1] > 16 || application.getUint16(12, true) !== 5 ||
      segmentSize < APP_DESCRIPTOR_SIZE || segmentSize > slotSize - APP_DESCRIPTOR_OFFSET ||
      application.getUint32(APP_DESCRIPTOR_OFFSET, true) !== 0xabcd5432) {
    if (allowDamaged) return;
    throw new Error('無法讀取 BPX PRO 的應用程式標頭。');
  }
  const markerOffset = APP_DESCRIPTOR_OFFSET + APP_DESCRIPTOR_SIZE;
  const markerBytes = bytes.subarray(markerOffset);
  const markerEnd = markerBytes.indexOf(0);
  const marker = decoder.decode(markerEnd < 0 ? markerBytes : markerBytes.subarray(0, markerEnd));
  const explicitBoard = marker.startsWith('BRD_BPX_') && marker !== 'BRD_BPX_OTA_IMAGE_V1_C3';
  if (descriptorField(bytes, 80) !== 'BRD_BPX_PRO_IDF' || (explicitBoard && marker !== BPX_PRO_TARGET)) {
    throw new Error('裝置上的韌體無法辨識為 BPX PRO，可能是舊版韌體或其他產品。');
  }
}

function inspectInstalledApp(bytes, slotSize) {
  verifyInstalledAppTarget(bytes, slotSize);
  const version = descriptorField(bytes, 48).trim();
  if (!/^[\x20-\x7e]+$/.test(version)) throw new Error('無法辨識 BPX PRO 的韌體版本。');
  return { version, target: BPX_PRO_TARGET };
}

// Runs a check of the installed firmware and returns its failure instead of throwing it.
// A failed read still throws: it puts the USB link in doubt, not the firmware.
export async function findDeviceProblem(read, check) {
  let readFailure;
  const tracked = async (address, size) => {
    try { return await read(address, size); }
    catch (error) { readFailure = error; throw error; }
  };
  try {
    await check(tracked);
    return null;
  } catch (error) {
    if (error === readFailure) throw error;
    return error;
  }
}

// A board that cannot be identified can still be flashed over USB once the user agrees.
export async function confirmUnverifiedDevice(problem, confirm) {
  if (!confirm) throw problem;
  if (!await confirm(problem.message)) throw new DOMException('已取消燒錄。', 'AbortError');
}

async function verifyProUsbDevice(read, recovering) {
  let apps;
  if (recovering) {
    const table = await read(USB_FLASH_LAYOUT[1].address, PARTITION_TABLE_SIZE);
    try {
      ({ apps } = inspectPartitions(table));
    } catch {
      // The previous attempt may have erased the table before the USB connection was lost.
      apps = [USB_FLASH_LAYOUT[3].address, ...APP_SLOT_ADDRESSES].map(address => ({ address, size: SLOT_SIZE }));
    }
  } else {
    apps = (await inspectUsbDevicePartitions(read, 'BPX PRO'))?.apps ?? [];
  }
  for (const { address, size } of apps) {
    const bytes = await read(address, APP_PREFIX_SIZE);
    if (!isErased(bytes)) verifyInstalledAppTarget(bytes, size, recovering);
  }
}

async function readInstalledFirmware(loader, transport) {
  loader.FLASH_READ_TIMEOUT = METADATA_READ_TIMEOUT; // The bundled default is for bulk reads.
  const read = (address, size) => readFlashMetadata(loader, transport, address, size);
  const { otaAddress, apps } = inspectPartitions(await read(USB_FLASH_LAYOUT[1].address, PARTITION_TABLE_SIZE));
  const first = otaSequence(await read(otaAddress, OTA_RECORD_SIZE));
  const second = otaSequence(await read(otaAddress + FLASH_SECTOR_SIZE, OTA_RECORD_SIZE));
  const sequence = Math.max(first ?? -1, second ?? -1);
  // These layouts have no factory partition. ESP-IDF defaults to ota_0 when both records are invalid.
  const slot = sequence === -1 ? 0 : ((sequence - 1) >>> 0) % apps.length;
  const { address, size } = apps[slot];
  const selected = inspectInstalledApp(await read(address, APP_PREFIX_SIZE), size);

  // ESP-IDF can boot the other slot if verification of the selected image fails.
  const alternate = apps[1 - slot];
  const bytes = await read(alternate.address, APP_PREFIX_SIZE);
  if (bytes[0] !== 0xe9) return selected;
  try {
    return { ...selected, alternateVersion: inspectInstalledApp(bytes, alternate.size).version };
  } catch {
    return { ...selected, alternateVersion: null };
  }
}

function validateImages(images) {
  if (!Array.isArray(images) || images.length !== USB_FLASH_LAYOUT.length ||
      !USB_FLASH_LAYOUT.every(({ address, maxSize }, index) => {
        const part = images[index];
        return part?.address === address && part.data instanceof Uint8Array &&
          part.data.length > 0 && part.data.length <= maxSize;
      })) {
    throw new Error('USB 韌體檔案與本裝置的分區配置不符。');
  }
}

async function writeImages(loader, transport, images, {
  onStage = () => {}, onProgress = () => {}, flashSettings = USB_FLASH_SETTINGS, eraseAll = false,
} = {}) {
  let size = 0;
  const offsets = images.map(({ data }) => {
    const start = size;
    size += data.length;
    return start;
  });

  onStage('writing');
  await loader.writeFlash({
    ...flashSettings,
    fileArray: images,
    eraseAll,
    compress: true,
    calculateMD5Hash: image => hex(md5(image)),
    reportProgress(index, written, total) {
      const bytes = Math.floor(images[index].data.length * written / total);
      onProgress(offsets[index] + bytes, size);
    },
  });

  onStage('restarting');
  return { restarted: await restartUsbDevice(loader, transport) };
}

export async function connectUsbDevice(port, { loadTools = loadEsptool, onStage = () => {} } = {}) {
  const { loader, transport } = await createLoader(port, loadTools);
  let closed;
  let flashing;
  const close = restart => {
    closed ??= (async () => {
      const restarted = restart && await restartUsbDevice(loader, transport);
      await cleanup(() => transport.disconnect());
      return { restarted };
    })();
    return closed;
  };

  try {
    await enterDownloadMode(loader, onStage);
    onStage('checking');
    const firmware = await readInstalledFirmware(loader, transport);
    return {
      ...firmware,
      async flash(images, options) {
        if (closed || flashing) throw new Error('USB 連線無法開始更新，請重新連線。');
        validateImages(images);
        flashing = Promise.resolve().then(async () => {
          try {
            return await writeImages(loader, transport, images, options);
          } finally {
            await close(false);
          }
        });
        return flashing;
      },
      async disconnect() {
        if (flashing) await flashing.catch(() => {});
        return close(true);
      },
    };
  } catch (error) {
    await close(loader.chip?.CHIP_NAME === 'ESP32-C3');
    throw error;
  }
}

export async function flashUsbFirmware(port, images, {
  loadTools = loadEsptool, onStage = () => {}, onProgress = () => {}, checkDevice, beginWrite, signal,
  validate = validateImages, flashSettings = USB_FLASH_SETTINGS, eraseAll = false,
} = {}) {
  const prepareImages = typeof images === 'function';
  if (!prepareImages) validate(images);
  const { loader, transport } = await createLoader(port, loadTools);
  let ready = false;
  let writing = false;
  transport.connectionSignal = signal;
  try {
    signal?.throwIfAborted();
    await enterDownloadMode(loader, onStage);
    ready = true;
    signal?.throwIfAborted();
    if (checkDevice) {
      onStage('checking');
      loader.FLASH_READ_TIMEOUT = METADATA_READ_TIMEOUT;
      await checkDevice(loader, (address, size) => readFlashMetadata(loader, transport, address, size));
    }
    if (prepareImages) {
      onStage('preparing');
      images = await images();
      validate(images);
    }
    signal?.throwIfAborted();
    if (beginWrite) await beginWrite();
    signal?.throwIfAborted();
    transport.connectionSignal = undefined;
    writing = true;
    return await writeImages(loader, transport, images, { onStage, onProgress, flashSettings, eraseAll });
  } finally {
    transport.connectionSignal = undefined;
    if (ready && !writing && signal?.aborted && signal.reason?.name !== 'NetworkError') {
      await restartUsbDevice(loader, transport);
    }
    // Native USB can disconnect during reset. Keep the original write result.
    await cleanup(() => transport.disconnect());
  }
}

async function runUntilAbort(operation, signal) {
  if (!signal) return operation();
  signal.throwIfAborted();
  let abort;
  const interrupted = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([operation(), interrupted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function browserQcStorage() {
  try { return globalThis.window?.localStorage; }
  catch { return null; }
}

const pendingErase = 'pending';

function readFlashRecovery(storage, key) {
  const saved = key && storage?.getItem(key);
  if (!saved) return null;
  if (saved === pendingErase) return { qc: null };
  try {
    const record = Uint8Array.from(atob(saved), char => char.charCodeAt(0));
    if (isCompletedQc(record)) return { qc: record };
  } catch {
    // Invalid base64 is handled like an invalid QC record.
  }
  throw new Error('瀏覽器中的工廠 QC 備份無法校驗。');
}

export async function installUsbFirmware({
  environment = globalThis.navigator, fetchFile = fetch, loadTools = loadEsptool,
  onStage = () => {}, onProgress, signal, qcStorage = browserQcStorage(), confirmUnverified,
} = {}) {
  const installation = new AbortController();
  const active = signal ? AbortSignal.any([signal, installation.signal]) : installation.signal;
  const fetchSignal = AbortSignal.any([active, AbortSignal.timeout(60000)]);
  // Prepare the release alongside USB discovery so downloads never delay entering the bootloader.
  const release = loadUsbManifest(fetchFile, fetchSignal).then(async manifest => ({
    version: manifest.version,
    images: await loadUsbImages(manifest, fetchFile, fetchSignal),
  }));
  const tools = Promise.resolve().then(loadTools);
  void release.catch(error => installation.abort(error));
  void tools.catch(error => installation.abort(error));

  let deviceMac;
  let backupKey;
  let qcRecord;
  let forced = false;
  try {
    const result = await withUsbSerialJtagPort((port, attempt, beginWrite) =>
      flashUsbFirmware(port, async () => {
        const { images } = await runUntilAbort(() => release, attempt);
        if (!qcRecord) return images;
        inspectPartitions(images[1].data);
        return [{ address: NVS_ADDRESS, data: createQcNvsPage(qcRecord) }, ...images];
      }, {
        loadTools: () => tools,
        signal: attempt,
        eraseAll: true,
        validate: images => validateImages(qcRecord ? images.slice(1) : images),
        async checkDevice(loader, read) {
          const mac = await loader.chip.readMac?.(loader);
          if (deviceMac && deviceMac !== mac) throw new Error('請重新接上原本要燒錄的 BPX PRO。');
          deviceMac = mac;
          try {
            backupKey = mac && `bpx-pro-flash:${mac}`;
            const recovery = readFlashRecovery(qcStorage, backupKey);
            const problem = await findDeviceProblem(read, checked => verifyProUsbDevice(checked, Boolean(recovery)));
            if (problem && !forced) {
              await confirmUnverifiedDevice(problem, confirmUnverified);
              forced = true;
            }
            qcRecord = readCompletedQc(await read(NVS_ADDRESS, NVS_SIZE)) ?? recovery?.qc;
          } catch (error) {
            if (!attempt.aborted) installation.abort(error);
            throw error;
          }
        },
        async beginWrite() {
          await beginWrite();
          // Keep a retry record even when there is no QC to restore. A partial erase can remove the model metadata.
          if (!qcRecord && (!qcStorage || !backupKey)) return;
          try {
            if (!qcStorage || !backupKey) throw new Error('無法使用裝置識別碼或瀏覽器儲存空間。');
            qcStorage.setItem(backupKey, qcRecord ? btoa(String.fromCharCode(...qcRecord)) : pendingErase);
          } catch (error) {
            if (!qcRecord) return;
            installation.abort(new Error('無法備份已完成的工廠 QC，請允許網站使用瀏覽器儲存空間後重試。', { cause: error }));
            throw installation.signal.reason;
          }
        },
        onStage,
        onProgress,
      }), { environment, signal: active, onStage });
    if (qcStorage && backupKey) {
      try { qcStorage.removeItem(backupKey); }
      catch { /* The flash write has already been verified. */ }
    }
    return { ...result, version: (await release).version, qcPreserved: Boolean(qcRecord) };
  } finally {
    installation.abort();
  }
}
