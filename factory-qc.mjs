import { crc32 } from './crc32.mjs';

const PAGE_SIZE = 0x1000;
const ENTRY_SIZE = 32;
const BITMAP_OFFSET = 32;
const ENTRIES_OFFSET = 64;
const ENTRY_COUNT = (PAGE_SIZE - ENTRIES_OFFSET) / ENTRY_SIZE;
const ACTIVE = 0xfffffffe;
const FULL = 0xfffffffc;
const FREEING = 0xfffffff8;
const WRITTEN = 2;
const U8 = 0x01;
const BLOB = 0x41;
const BLOB_DATA = 0x42;
const BLOB_INDEX = 0x48;
const CRC_SEED = 0xffffffff;

const qcNamespace = 'bpx_factory_qc';
const qcKey = 'result';
// Keep the QC schema in sync with main/brd_factory_qc_storage.cpp.
const qcHeader = [0x42, 0x50, 0x51, 0x43, 1, 0xa5, 3, 5]; // BPQC, format, complete marker, LOAD and SP counts
const qcSize = qcHeader.length + 10;
const text = new TextDecoder();
const encoder = new TextEncoder();
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const entryKey = bytes => text.decode(bytes.subarray(8, 24)).split('\0')[0];
const entryCrc = bytes => crc32(bytes.subarray(8), crc32(bytes.subarray(0, 4), CRC_SEED));

export function isCompletedQc(record) {
  if (record.length !== qcSize || !qcHeader.every((byte, index) => record[index] === byte)) return false;
  const data = view(record);
  const [battery, loadMin, loadMax, spinMin, spinMax] = [8, 10, 12, 14, 16].map(offset => data.getUint16(offset, true));
  return battery <= 4095 && loadMin <= loadMax && loadMax <= 4095 && spinMin <= spinMax && spinMax <= 4095;
}

function entryState(page, index) {
  return (page[BITMAP_OFFSET + (index >> 2)] >> (index % 4 * 2)) & 3;
}

function readEntries(partition) {
  const pages = [];
  for (let offset = 0; offset + PAGE_SIZE <= partition.length; offset += PAGE_SIZE) {
    const page = partition.subarray(offset, offset + PAGE_SIZE);
    const data = view(page);
    const state = data.getUint32(0, true);
    if (![ACTIVE, FULL, FREEING].includes(state) || page[8] < 0xfe ||
        data.getUint32(28, true) !== crc32(page.subarray(4, 28), CRC_SEED)) continue;
    pages.push({ page, sequence: data.getUint32(4, true) });
  }

  const entries = [];
  for (const { page } of pages.sort((a, b) => a.sequence - b.sequence)) {
    for (let index = 0; index < ENTRY_COUNT; index++) {
      if (entryState(page, index) !== WRITTEN) continue;
      const offset = ENTRIES_OFFSET + index * ENTRY_SIZE;
      const item = page.subarray(offset, offset + ENTRY_SIZE);
      const span = item[2];
      if (!span || index + span > ENTRY_COUNT || view(item).getUint32(4, true) !== entryCrc(item)) continue;
      let complete = true;
      for (let slot = index + 1; slot < index + span; slot++) {
        if (entryState(page, slot) !== WRITTEN) complete = false;
      }
      if (complete) entries.push({ item, data: page.subarray(offset + ENTRY_SIZE, offset + span * ENTRY_SIZE) });
      index += span - 1;
    }
  }
  return entries;
}

export function readCompletedQc(partition) {
  const entries = readEntries(partition);
  const namespace = entries.findLast(({ item }) =>
    item[0] === 0 && item[1] === U8 && item[2] === 1 && entryKey(item) === qcNamespace);
  const id = namespace?.item[24];
  if (!id || id === 0xff) return null;

  const results = entries.filter(({ item }) => item[0] === id && entryKey(item) === qcKey);
  const index = results.findLast(({ item }) => item[1] !== BLOB_DATA);
  if (!index) return null;

  let chunk = index;
  if (index.item[1] === BLOB_INDEX) {
    // ESP-IDF commits the index after the data chunk and alternates chunk numbers on rewrites.
    const start = index.item[29];
    if (index.item[2] !== 1 || view(index.item).getUint32(24, true) !== qcSize ||
        index.item[28] !== 1 || (start !== 0 && start !== 0x80)) return null;
    chunk = results.findLast(({ item }) => item[1] === BLOB_DATA && item[3] === start);
  } else if (index.item[1] !== BLOB) {
    return null;
  }

  if (!chunk || chunk.item[2] !== 2 || view(chunk.item).getUint16(24, true) !== qcSize) return null;
  const record = chunk.data.subarray(0, qcSize);
  return view(chunk.item).getUint32(28, true) === crc32(record, CRC_SEED) && isCompletedQc(record) ? record : null;
}

function startEntry(page, index, namespace, type, key, span = 1, chunk = 0xff) {
  const offset = ENTRIES_OFFSET + index * ENTRY_SIZE;
  const item = page.subarray(offset, offset + ENTRY_SIZE);
  item.set([namespace, type, span, chunk]);
  item.fill(0, 8, 24);
  item.set(encoder.encode(key), 8);
  return item;
}

export function createQcNvsPage(record) {
  const page = new Uint8Array(PAGE_SIZE).fill(0xff);
  const header = view(page);
  header.setUint32(0, ACTIVE, true);
  header.setUint32(4, 0, true);
  page[8] = 0xfe; // ESP-IDF NVS format v2
  header.setUint32(28, crc32(page.subarray(4, 28), CRC_SEED), true);

  const namespace = startEntry(page, 0, 0, U8, qcNamespace);
  namespace[24] = 1;
  const chunk = startEntry(page, 1, 1, BLOB_DATA, qcKey, 2, 0);
  view(chunk).setUint16(24, qcSize, true);
  view(chunk).setUint32(28, crc32(record, CRC_SEED), true);
  page.set(record, ENTRIES_OFFSET + 2 * ENTRY_SIZE);
  const index = startEntry(page, 3, 1, BLOB_INDEX, qcKey);
  view(index).setUint32(24, qcSize, true);
  index.set([1, 0], 28); // One chunk, starting at index 0.

  for (const item of [namespace, chunk, index]) view(item).setUint32(4, entryCrc(item), true);
  page[BITMAP_OFFSET] = 0xaa; // Mark all four slots, including the chunk payload, as written.
  return page;
}
