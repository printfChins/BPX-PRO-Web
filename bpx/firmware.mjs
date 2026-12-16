import { BPX_PRO_TARGET, SLOT_SIZE } from '../ota.mjs?v=20261216-ota-no-version';
import { inspectPartitions, inspectUsbDevicePartitions, otaSequence } from '../usb.mjs?v=20261216-ota-no-version';

const firmwareDirectory = new URL('../firmware/bpx/', import.meta.url);
export const BPX_TARGET = 'BRD_BPX_OTA_IMAGE_V1_C3';
export const FULL_IMAGE_SIZE = 4 * 1024 * 1024;
const PARTITION_ADDRESS = 0x8000;
const PARTITION_SIZE = 0xc00;
const DESCRIPTOR_OFFSET = 32;
const PREFIX_SIZE = DESCRIPTOR_OFFSET + 256;
const CATALOG_BATCH_SIZE = 4;
const decoder = new TextDecoder('latin1');
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const erased = bytes => bytes.every(byte => byte === 0xff);
const incompatible = () => new Error('映像無法識別為一代 BPX 韌體。請選擇 BRD_BPX 的相容檔案。');

function hasC3Header(bytes) {
  return bytes.length >= 24 && bytes[0] === 0xe9 && bytes[1] >= 1 && bytes[1] <= 16 &&
    view(bytes).getUint16(12, true) === 5;
}

function inspectHeader(bytes, capacity) {
  if (bytes.length < PREFIX_SIZE || !hasC3Header(bytes)) throw incompatible();
  const header = view(bytes);
  const size = header.getUint32(28, true);
  if (size < 256 || size > capacity - DESCRIPTOR_OFFSET || header.getUint32(DESCRIPTOR_OFFSET, true) !== 0xabcd5432) {
    throw incompatible();
  }
  const field = offset => decoder.decode(bytes.subarray(offset, offset + 32)).split('\0')[0].trim();
  if (field(80).toUpperCase().includes('BPX_PRO')) throw new Error('這是 BPX PRO 韌體，請切換至 BPX PRO 頁面。');
  const version = field(48);
  return { size, version: /^[\x20-\x7e]{1,32}$/.test(version) ? version : null };
}

function checkBpxMarker(bytes) {
  const rodata = decoder.decode(bytes);
  if (rodata.includes(BPX_PRO_TARGET) || /\bBPX[ _-]+PRO\b/.test(rodata)) {
    throw new Error('已辨識為 BPX PRO，請切換至 BPX PRO 頁面。');
  }
  if (!rodata.includes(BPX_TARGET + '\0')) throw incompatible();
  return findVersion(rodata.match(/(?:^|\0)FW VER ([^\0]+)\0/i)?.[1]);
}

// The ESP ROM checksum covers segment data and is stored at the end of the next aligned block.
function checkImage(bytes) {
  if (!hasC3Header(bytes)) throw incompatible();
  const header = view(bytes);
  let offset = 24;
  let checksum = 0xef;
  for (let index = 0; index < bytes[1]; index++) {
    if (offset + 8 > bytes.length) throw incompatible();
    const size = header.getUint32(offset + 4, true);
    offset += 8;
    const end = offset + size;
    if (end > bytes.length) throw incompatible();
    for (; offset < end; offset++) checksum ^= bytes[offset];
  }
  const checksumOffset = Math.floor(offset / 16) * 16 + 15;
  if (bytes[checksumOffset] !== checksum || (bytes[23] === 1 && checksumOffset + 33 > bytes.length)) {
    throw new Error('ESP32-C3 韌體映像校驗失敗。');
  }
}

function inspectApp(bytes, capacity) {
  const { size, version } = inspectHeader(bytes, capacity);
  checkImage(bytes);
  const displayVersion = checkBpxMarker(bytes.subarray(DESCRIPTOR_OFFSET, DESCRIPTOR_OFFSET + size));
  return { target: BPX_TARGET, version: displayVersion ?? version };
}

export function inspectBpxImage(bytes, kind) {
  if (kind === 'ble') {
    if (!(bytes instanceof Uint8Array) || bytes.length > SLOT_SIZE || bytes.length < PREFIX_SIZE) {
      throw new Error('藍牙 OTA 請選擇一代 BPX 的應用程式 BIN。');
    }
    return inspectApp(bytes, SLOT_SIZE);
  }
  if (kind !== 'usb' || !(bytes instanceof Uint8Array) || bytes.length !== FULL_IMAGE_SIZE) {
    throw new Error('USB 完整燒錄請選擇一代 BPX 的 4 MB 映像。');
  }
  checkImage(bytes.subarray(0, PARTITION_ADDRESS));
  const { apps } = inspectPartitions(bytes.subarray(PARTITION_ADDRESS, PARTITION_ADDRESS + PARTITION_SIZE), 'BPX');
  const inspectSlot = ({ address, size }) => inspectApp(bytes.subarray(address, address + size), size);
  const first = inspectSlot(apps[0]);
  if (!erased(bytes.subarray(apps[1].address, apps[1].address + PREFIX_SIZE))) inspectSlot(apps[1]);
  return first;
}

// The image checks word their errors for a chosen file. Reword them for the installed firmware.
function installedApp(check) {
  try { return check(); }
  catch (error) {
    const pro = /BPX PRO/.test(error.message);
    throw new Error(pro ? '裝置上是 BPX PRO 的韌體。' : '裝置上的韌體無法識別為一代 BPX。', { cause: error });
  }
}

export async function inspectBpxUsbDevice(read) {
  const layout = await inspectUsbDevicePartitions(read, 'BPX');
  if (!layout) return { blank: true, version: null };
  const { apps, otaAddress } = layout;
  const versions = [];
  let blank = true;
  for (const [slot, { address, size }] of apps.entries()) {
    const header = await read(address, PREFIX_SIZE);
    if (erased(header)) continue;
    const app = installedApp(() => inspectHeader(header, size));
    const descriptor = await read(address + DESCRIPTOR_OFFSET, app.size);
    versions[slot] = installedApp(() => checkBpxMarker(descriptor)) ?? app.version;
    blank = false;
  }
  if (blank) return { blank, version: null };
  const primary = otaSequence(await read(otaAddress, 32));
  const backup = otaSequence(await read(otaAddress + 0x1000, 32));
  const sequence = Math.max(primary ?? 0, backup ?? 0);
  const slot = sequence ? (sequence - 1) % apps.length : 0;
  return { blank, version: versions[slot] ?? null };
}

export function findVersion(value) {
  return String(value ?? '').match(/(?:^|[^a-z\d])(v\d+(?:\.\d+){0,3})(?=\.bin$|$|[^\d.])/i)?.[1].toUpperCase() ?? null;
}

export function compareBpxVersions(first, second) {
  const split = value => findVersion(value)?.slice(1).split('.').map(Number) ?? [];
  const a = split(first), b = split(second);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

function catalogEntry(item) {
  const { file, kind, sha256 } = item ?? {};
  if (typeof file !== 'string' || !/^[^/\\:\u0000-\u001f]+\.bin$/i.test(file) ||
      (kind !== 'usb' && kind !== 'ble') ||
      (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)))) return null;
  return { file, kind, sha256: sha256?.toLowerCase(), version: findVersion(file) };
}

export function normalizeBpxFirmware(manifest) {
  if (manifest?.target !== BPX_TARGET || !Array.isArray(manifest.files)) {
    throw new Error('一代 BPX 的 firmware/bpx/manifest.json 清單格式錯誤。');
  }
  const releases = manifest.files.map(catalogEntry);
  if (releases.includes(null) || new Set(releases.map(release => release.file.toLowerCase())).size !== releases.length) {
    throw new Error('一代 BPX 的韌體清單含有無效或重複的檔案。');
  }
  return releases.sort((a, b) =>
    compareBpxVersions(b.version, a.version) || a.file.localeCompare(b.file, 'en', { numeric: true }));
}

const firmwareUrl = file => new URL(encodeURIComponent(file), firmwareDirectory);

export async function listBpxFirmware({ fetchFile = fetch, signal } = {}) {
  const response = await fetchFile(new URL('manifest.json', firmwareDirectory), { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`無法讀取 BPX 的 firmware/bpx/manifest.json（HTTP ${response.status}）。`);
  const releases = normalizeBpxFirmware(await response.json());
  const available = [];
  for (let offset = 0; offset < releases.length; offset += CATALOG_BATCH_SIZE) {
    const batch = releases.slice(offset, offset + CATALOG_BATCH_SIZE);
    const checked = await Promise.all(batch.map(async release => {
      const file = await fetchFile(firmwareUrl(release.file), { method: 'HEAD', cache: 'no-store', signal });
      if (file.status === 404) return null;
      if (!file.ok) throw new Error(`無法讀取 ${release.file}（HTTP ${file.status}）。`);
      return release;
    }));
    available.push(...checked.filter(Boolean));
  }
  return available;
}

export async function loadBpxFirmware(entry, { fetchFile = fetch, signal } = {}) {
  const release = catalogEntry(entry);
  if (!release) throw new Error('請選擇有效的一代 BPX 網站韌體。');
  const response = await fetchFile(firmwareUrl(release.file), { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`無法載入 ${release.file}（HTTP ${response.status}）。`);
  if (!response.body) throw new Error('沒有收到韌體內容。');
  const buffer = new Uint8Array(release.kind === 'usb' ? FULL_IMAGE_SIZE : SLOT_SIZE);
  const reader = response.body.getReader();
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (value.length > buffer.length - length) throw new Error('韌體檔案超出此模式可用的大小。');
      buffer.set(value, length);
      length += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const image = buffer.subarray(0, length);
  if (release.sha256) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', image));
    const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    signal?.throwIfAborted();
    if (hash !== release.sha256) throw new Error(`${release.file} 的韌體檔案校驗失敗。`);
  }
  const version = findVersion(inspectBpxImage(image, release.kind).version);
  if (version && release.version && compareBpxVersions(version, release.version) !== 0) {
    throw new Error(`${release.file} 的韌體版本與檔名不符。`);
  }
  return { image, version: version ?? release.version };
}

export async function loadLatestBpxUsbFirmware(releases, options) {
  const release = releases.find(candidate => candidate.kind === 'usb');
  if (!release) throw new Error('網站尚未提供一代 BPX USB 韌體。');
  return { ...await loadBpxFirmware(release, options), release };
}
