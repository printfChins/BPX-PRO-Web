import { loadUsbApplication } from './usb.mjs?v=20261216-bluefy-missing';

const lastTaggedLegacyBleVersion = 'V1.0.2';

function versionNumbers(value) {
  if (typeof value !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/i.exec(value.trim());
  if (!match) return null;
  const numbers = match.slice(1).map(Number);
  return numbers.every(Number.isSafeInteger) ? numbers : null;
}

export function firmwareUpdateState(installed, latest, { taggedLegacyBle = false } = {}) {
  const published = versionNumbers(latest);
  const legacy = installed === null && taggedLegacyBle;
  const current = versionNumbers(legacy ? lastTaggedLegacyBleVersion : installed);
  if (!current || !published) return 'unknown';
  for (const [index, number] of current.entries()) {
    if (published[index] > number) return 'available';
    if (published[index] < number) return legacy ? 'unknown' : 'ahead';
  }
  return legacy ? 'unknown' : 'current';
}

export async function loadReleaseApplication(manifest, { fetchFile = fetch, signal } = {}) {
  if (!versionNumbers(manifest?.version)) {
    throw new Error('發布清單缺少相容的 BPX PRO 韌體。');
  }
  return loadUsbApplication(manifest, fetchFile, signal);
}
