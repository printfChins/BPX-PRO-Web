import { UNSUPPORTED_BROWSER_NOTICE } from './connection-notice.mjs';
import { DEVICE_NAME, OTA_SERVICE, OtaClient } from './ota.mjs?v=20261216-bluefy-missing';
import {
  connectUsbDevice, installUsbFirmware, loadUsbImages, loadUsbManifest, requestUsbPort, USB_SERIAL_JTAG_NAME, usbSupported,
} from './usb.mjs?v=20261216-bluefy-missing';
import { connectUsbConfiguration } from './usb-settings.mjs?v=20261216-device-preview';
import { firmwareUpdateState, loadReleaseApplication } from './release.mjs?v=20261216-bluefy-missing';
import {
  PALETTE_PREVIEW_FIRST_VERSION, PARAMETERS, SETTINGS_SERVICE, SettingsClient,
} from './settings.mjs?v=20261216-device-preview';
import { PALETTE_COLORS, PALETTE_SCHEMA } from './palette.mjs';
import { createPaletteEditor } from './palette-editor.mjs?v=20261216-device-preview';
import { PalettePreview } from './palette-preview.mjs?v=20261216-device-preview';
import { TFT_PREVIEW_FRAMES } from './tft-preview-frames.mjs';
import {
  BootLogoClient, connectBleLogoLink, LOGO_FIRST_VERSION, LOGO_PREVIEW_FIRST_VERSION,
} from './boot-logo.mjs?v=20261216-device-preview';
import { createBootLogoEditor } from './boot-logo-editor.mjs?v=20261216-device-preview';
import { LogoPreview } from './logo-preview.mjs?v=20261216-live-preview';
import { collectElements, createSettingField, panelButtons, showMessage, showPanel } from './hub.mjs?v=20261216-unified-hub';

const ui = collectElements([
  'connect-ble', 'connect-usb', 'connection-status', 'device-name', 'device-transport',
  'device-version', 'latest-version', 'firmware-message', 'update-firmware', 'cancel-update',
  'update-progress', 'progress-text', 'progress-region', 'notice', 'tft-preview', 'palette-fields',
  'palette-form', 'palette-save', 'palette-defaults', 'palette-status', 'palette-preview', 'settings-form',
  'settings-status', 'settings-save', 'settings-fields',
  'device-picker', 'device-workspace', 'hub-views', 'back-to-connect', 'retry-usb', 'inspect-usb-firmware',
  'preview-scene', 'palette-download', 'palette-upload', 'palette-import',
  'flash-firmware', 'cancel-flash', 'flash-progress', 'flash-progress-region', 'flash-status',
  'panel-logo', 'logo-form', 'logo-save', 'logo-restore', 'logo-reset', 'logo-status', 'logo-progress',
  'logo-progress-region', 'logo-size', 'logo-duration', 'logo-device', 'logo-usage', 'logo-device-preview',
]);
const bluetoothReady = isSecureContext && typeof navigator.bluetooth?.requestDevice === 'function';
const usbReady = isSecureContext && usbSupported();
const legacyVersionLabel = '舊版（未回報版本）';
const connectionLabels = {
  idle: '尚未連線', connecting: '正在連線…', connected: '已連線',
  waiting: '等待裝置開機', download: '下載模式',
};
const panels = panelButtons();
const preventExit = event => { event.preventDefault(); event.returnValue = true; };
// USB flashing must stay possible on a board that cannot be identified, after a warning.
const confirmUnverified = reason => window.confirm(`${reason}\n\n仍要清除整個 Flash 並燒錄 BPX PRO 韌體嗎？` +
  '若這台不是 BPX PRO，燒錄後將無法正常使用，需改到對應產品的頁面重新燒錄。');
const canDisconnect = () => !busy || (busy.kind === 'connecting' && isConnected(connection));

let connection;
let busy;
let progressStage;
let progressPercent = 0;
let updateAbort;

function message(id, text, tone = 'info') {
  showMessage(ui[id], text, tone);
}

function makeSettingField(parameter) {
  const { input } = createSettingField(ui['settings-fields'], parameter);
  input.addEventListener('input', render);
  return input;
}

const settingsInputs = new Map(PARAMETERS.map(parameter => [parameter.id, makeSettingField(parameter)]));
const palette = createPaletteEditor(ui['tft-preview'], ui['palette-fields'], () => {
  render();
  updatePalettePreview();
});
const bootLogo = createBootLogoEditor(ui['panel-logo'], {
  onChange() {
    render();
    updateLogoPreview();
  },
});
const formatBytes = bytes => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;

function selectPanel(panel) {
  showPanel(panels, panel);
  // 離開開機畫面設定就結束裝置預覽，裝置回到一般畫面。
  if (panel !== 'logo') void leaveLogoPreview();
}

function isConnected(current) {
  return Boolean(current?.ready && !current.detached &&
    (current.usb || current.ota?.connected));
}

function availableUpdate(current) {
  return isConnected(current) && current.releaseState === 'available' && !current.finished;
}

function logoReady(current) {
  return isConnected(current) && current.logoState === 'ready' && !current.finished;
}

function supports(current, version) {
  const support = firmwareUpdateState(current?.installed, version);
  return support === 'current' || support === 'ahead';
}

function logoDeviceLabel(current) {
  if (!isConnected(current)) return '未連線';
  if (current.logoState === 'ready') {
    const { installed, capacity } = current.logoInfo;
    return `${installed ? '自訂畫面' : '預設畫面'}・可用 ${formatBytes(capacity)}`;
  }
  return { checking: '讀取中…', unsupported: `需 ${LOGO_FIRST_VERSION} 以上韌體`, error: '無法讀取' }[current.logoState] ?? '—';
}

function renderBootLogo(current) {
  const ready = logoReady(current);
  const summary = bootLogo.summary();
  const capacity = ready ? current.logoInfo.capacity : 0;
  const size = summary?.size ?? null;
  const tooLarge = size !== null && capacity > 0 && size > capacity;
  const previewing = Boolean(current?.logoPreview?.active);
  // 開始預覽時第一個檔案可能要傳好幾秒，期間仍可調整，傳完後會接著送出最新的畫面。
  bootLogo.setBusy(Boolean(busy) && busy.kind !== 'logo-preview');
  ui['logo-save'].disabled = !ready || Boolean(busy) || size === null || tooLarge;
  ui['logo-restore'].disabled = !ready || Boolean(busy) || !current.logoInfo.installed;
  ui['logo-device-preview'].hidden = !ready;
  ui['logo-device-preview'].disabled = Boolean(busy) || !supports(current, LOGO_PREVIEW_FIRST_VERSION) ||
    (!previewing && size === null);
  ui['logo-device-preview'].textContent = previewing ? '結束裝置預覽' : '在裝置上預覽';
  ui['logo-device-preview'].setAttribute('aria-pressed', String(previewing));
  ui['logo-device-preview'].title = ready && !supports(current, LOGO_PREVIEW_FIRST_VERSION) ?
    `需 ${LOGO_PREVIEW_FIRST_VERSION} 以上韌體` : '';
  ui['logo-size'].textContent = !summary ? '—' : size === null ? '壓縮中…' :
    formatBytes(size) + (tooLarge ? `（超出可用的 ${formatBytes(capacity)}）` : '');
  ui['logo-size'].dataset.tone = tooLarge ? 'error' : '';
  ui['logo-duration'].textContent = !summary ? '—' : `${(summary.duration / 1000).toFixed(1)} 秒・${summary.frames} 幀` +
    (summary.truncated ? '（超過 8 秒的部分已截掉）' : '');
  ui['logo-device'].textContent = logoDeviceLabel(current);
  ui['logo-usage'].hidden = size === null || !capacity;
  ui['logo-usage'].value = capacity ? Math.min(1, (size ?? 0) / capacity) : 0;
}

function parameterChanges(current) {
  if (!current?.parameters) return [];
  const changes = [];
  for (const [id, stored] of current.parameters) {
    const input = settingsInputs.get(id);
    const value = input.valueAsNumber;
    if (Number.isFinite(value) && value !== stored) changes.push([id, value]);
  }
  return changes;
}

function render() {
  const current = connection;
  const connected = isConnected(current);
  const inWorkspace = Boolean(current?.port || current?.ready);
  const connecting = busy?.kind === 'connecting';
  const waitingForUsb = Boolean(current?.port && !current.detached && !connected);
  const downloading = connected && current.kind === 'usb' && !current.configuration;
  const status = downloading ? 'download' : connected ? 'connected' :
    connecting ? 'connecting' : waitingForUsb ? 'waiting' : 'idle';
  ui['device-picker'].hidden = inWorkspace;
  ui['device-workspace'].hidden = !inWorkspace;
  ui['device-picker'].setAttribute('aria-busy', String(connecting && !inWorkspace));
  ui['connection-status'].dataset.connected = String(status === 'connected');
  ui['connection-status'].dataset.state = status;
  ui['connection-status'].textContent = connectionLabels[status];
  ui['device-name'].textContent = current?.device?.name || 'BPX PRO';
  ui['device-transport'].textContent = current ? (current.kind === 'usb' ? 'USB 有線' : '藍牙') : '—';
  ui['device-version'].textContent = current?.installed === null ? legacyVersionLabel : current?.installed || '—';
  ui['latest-version'].textContent = current?.release?.version || (current?.checkingRelease ? '讀取中…' : '—');

  ui['connect-ble'].disabled = !bluetoothReady || connected || Boolean(busy);
  ui['connect-usb'].disabled = !usbReady || connected || Boolean(busy);
  ui['connect-ble'].dataset.working = String(connecting && current?.kind === 'ble');
  ui['connect-usb'].dataset.working = String(connecting && current?.kind === 'usb');
  ui['flash-firmware'].disabled = !usbReady || Boolean(busy);
  ui['flash-firmware'].dataset.working = String(busy?.kind === 'flashing');
  ui['cancel-flash'].hidden = busy?.kind !== 'flashing' ||
    ['permission', 'writing', 'restarting'].includes(busy.stage);
  ui['cancel-flash'].disabled = Boolean(busy?.flashAbort?.signal.aborted);
  ui['back-to-connect'].hidden = !inWorkspace;
  ui['back-to-connect'].disabled = !canDisconnect();
  ui['retry-usb'].hidden = !current?.port || connected || connecting;
  ui['retry-usb'].disabled = Boolean(busy);
  ui['inspect-usb-firmware'].hidden = !waitingForUsb || connecting;
  ui['inspect-usb-firmware'].disabled = Boolean(busy);
  ui['update-firmware'].hidden = !availableUpdate(current);
  ui['update-firmware'].disabled = Boolean(busy);
  ui['progress-region'].hidden = !progressStage;
  const cancellableStage = progressStage === 'preparing' || progressStage === 'transferring';
  ui['cancel-update'].hidden = !updateAbort || !cancellableStage;
  ui['cancel-update'].disabled = Boolean(updateAbort?.signal.aborted);

  const configurable = connected && current.configuration && !current.finished;
  ui['palette-save'].disabled = !configurable || !current.paletteAvailable || Boolean(busy) ||
    !palette.valid() || (palette.changes().length === 0 && palette.sceneChanges().length === 0);
  ui['palette-defaults'].disabled = Boolean(busy);
  const palettePreviewing = Boolean(current?.palettePreview?.active);
  ui['palette-preview'].hidden = !configurable || !current.paletteAvailable;
  ui['palette-preview'].disabled = Boolean(busy) || !supports(current, PALETTE_PREVIEW_FIRST_VERSION) ||
    (!palettePreviewing && !palette.valid());
  ui['palette-preview'].textContent = palettePreviewing ? '結束裝置預覽' : '在裝置上預覽';
  ui['palette-preview'].setAttribute('aria-pressed', String(palettePreviewing));
  ui['palette-preview'].title = configurable && !supports(current, PALETTE_PREVIEW_FIRST_VERSION) ?
    `需 ${PALETTE_PREVIEW_FIRST_VERSION} 以上韌體` : '';
  ui['palette-download'].disabled = Boolean(busy) || !palette.valid();
  ui['palette-upload'].disabled = Boolean(busy);
  palette.setBusy(Boolean(busy));

  for (const [id, input] of settingsInputs) {
    input.disabled = !configurable || !current.parameters?.has(id) || Boolean(busy);
  }
  ui['settings-save'].disabled = !configurable || Boolean(busy) || parameterChanges(current).length === 0;
  renderBootLogo(current);
}

function setParameters(current, values) {
  current.parameters = values;
  for (const [id, input] of settingsInputs) {
    const value = values?.get(id);
    input.value = value ?? '';
  }
}

function showDisconnectedSettings() {
  setParameters({}, null);
  palette.load();
  message('settings-status', '透過 USB 有線或藍牙連線 BPX PRO 後可讀取與修改設定。');
  message('palette-status', '連線支援的裝置後可儲存配色。');
  message('logo-status', bootLogo.hasImage() ? `連線 ${LOGO_FIRST_VERSION} 以上的 BPX PRO 後即可寫入開機畫面。` :
    `選擇圖片或 GIF 開始編輯。連線 ${LOGO_FIRST_VERSION} 以上的 BPX PRO 後即可寫入裝置。`);
}

function endPreviews(current) {
  current.palettePreview?.dispose();
  current.logoPreview?.dispose();
}

async function closeConnection(current, keepSummary = false) {
  if (connection === current && !keepSummary) connection = undefined;
  endPreviews(current);
  current.unlisten?.();
  current.releaseAbort?.abort();
  current.detached = true;
  const usb = current.usb;
  current.usb = null;
  if (current.device?.gatt.connected) current.device.gatt.disconnect();
  return usb?.disconnect();
}

function watchConnection(current, source, eventType) {
  const disconnected = () => {
    if (current !== connection || current.detached) return;
    current.detached = true;
    endPreviews(current);
    current.releaseAbort?.abort();
    if (busy?.kind === 'updating') {
      if (progressStage === 'preparing') updateAbort?.abort(new Error('更新前裝置已中斷連線。'));
      render();
      return;
    }
    current.unlisten?.();
    const usb = current.usb;
    current.usb = null;
    void usb?.disconnect().catch(() => {});
    showDisconnectedSettings();
    if (current.finished) {
      message('notice', '更新完成。可重新連線確認裝置版本。', 'success');
      render();
      return;
    }
    connection = undefined;
    message('notice', '裝置已中斷連線。');
    message('firmware-message', '重新連線後會再次檢查版本。');
    render();
  };
  source.addEventListener(eventType, disconnected);
  current.unlisten = () => source.removeEventListener(eventType, disconnected);
  return disconnected;
}

async function checkRelease(current) {
  current.releaseAbort = new AbortController();
  const signal = AbortSignal.any([current.releaseAbort.signal, AbortSignal.timeout(12000)]);
  current.checkingRelease = true;
  message('firmware-message', '正在檢查已發布的韌體…');
  render();
  try {
    current.release = await loadUsbManifest(fetch, signal);
    if (connection !== current || current.detached) return;
    current.releaseState = firmwareUpdateState(current.installed, current.release.version, {
      taggedLegacyBle: current.kind === 'ble',
    });
    if (current.releaseState === 'available' && current.usb?.alternateVersion !== undefined &&
        firmwareUpdateState(current.usb.alternateVersion, current.release.version) !== 'available') {
      current.releaseState = 'alternate';
    }
    const descriptions = {
      available: '有新版韌體可更新。',
      current: '裝置已是最新版本。',
      ahead: '裝置版本已高於目前發布版本。',
      unknown: '無法確認裝置與發布版本，請重新連線檢查。',
      alternate: '備用開機槽已有相同或較新的韌體，或版本無法確認。暫無可用更新。',
    };
    message('firmware-message', descriptions[current.releaseState],
      ['unknown', 'alternate'].includes(current.releaseState) ? 'warning' : 'info');
  } catch (error) {
    if (connection === current && !current.detached) {
      message('firmware-message', '無法讀取最新版本。請確認網路後重新連線。' + (error.message ? ' ' + error.message : ''), 'error');
    }
  } finally {
    current.checkingRelease = false;
    current.releaseAbort = undefined;
    render();
  }
}

async function readConfiguration(current) {
  message('palette-status', '正在讀取裝置配色…');
  message('settings-status', '正在讀取裝置設定…');
  try {
    current.configuration ??= await SettingsClient.connect(current.device);
  } catch (error) {
    if (connection !== current || current.detached) return;
    const description = error.name === 'NotFoundError' ? '這版韌體尚未提供藍牙設定。' : error.message;
    message('settings-status', description, 'warning');
    message('palette-status', description, 'warning');
    return;
  }

  try {
    const parameters = await current.configuration.readSettings();
    if (connection !== current || current.detached) return;
    setParameters(current, parameters);
    message('settings-status', '設定已同步。修改後可儲存到裝置。');
  } catch (error) {
    if (connection === current && !current.detached) message('settings-status', error.message, 'error');
  }
  try {
    const colors = await syncPalette(current);
    if (connection !== current || current.detached) return;
    message('palette-status', colors ? '配色已同步。可修改個別顏色後儲存。' :
      '這版韌體尚未支援自訂配色。可先到「韌體」檢查更新。');
  } catch (error) {
    if (connection === current && !current.detached) message('palette-status', error.message, 'error');
  }
  render();
}

// ---- 在裝置上預覽配色 ----

function canPreviewPalette(current) {
  return isConnected(current) && current.configuration && current.paletteAvailable && !current.finished &&
    supports(current, PALETTE_PREVIEW_FIRST_VERSION);
}

function palettePreviewOf(current) {
  current.palettePreview ??= new PalettePreview(current.configuration, {
    onLost(error) {
      if (connection !== current || current.detached) return;
      message('palette-status', `裝置預覽已結束，裝置恢復已儲存的配色。 ${error.message}`, 'error');
      render();
    },
  });
  return current.palettePreview;
}

function updatePalettePreview() {
  const preview = connection?.palettePreview;
  if (!preview?.active || !palette.valid()) return;
  preview.update(palette.snapshot()).catch(() => {});
}

async function startPalettePreview(current, done) {
  busy = { kind: 'palette-preview' };
  message('palette-status', '正在把配色傳到裝置…');
  render();
  try {
    await palettePreviewOf(current).start(palette.baseline(), palette.snapshot());
    message('palette-status', done ?? '裝置正在預覽配色，調整會即時顯示。按「儲存到裝置」保留，或「結束裝置預覽」還原。',
      'success');
  } catch (error) {
    if (connection === current && !current.detached) message('palette-status', `無法在裝置上預覽。 ${error.message}`, 'error');
  } finally {
    busy = undefined;
    render();
  }
}

async function togglePalettePreview() {
  const current = connection;
  if (busy || !canPreviewPalette(current) || !palette.valid()) return;
  if (!current.palettePreview?.active) {
    await startPalettePreview(current);
    return;
  }
  busy = { kind: 'palette-preview' };
  render();
  try {
    await current.palettePreview.stop();
    message('palette-status', '已結束裝置預覽，裝置恢復已儲存的配色。網頁上的調整仍保留，可再預覽或儲存。');
  } catch (error) {
    if (connection === current && !current.detached) message('palette-status', error.message, 'error');
  } finally {
    busy = undefined;
    render();
  }
}

async function syncPalette(current) {
  const colors = await current.configuration.readPalette(PALETTE_COLORS.length, PALETTE_SCHEMA);
  const overrides = colors ? await current.configuration.readPaletteOverrides(TFT_PREVIEW_FRAMES.length) : null;
  if (connection === current && !current.detached) {
    current.paletteAvailable = Boolean(colors);
    if (colors) palette.load(colors, overrides);
  }
  return colors;
}

// 讀取裝置的開機畫面狀態。舊版韌體不支援，依版本略過以免等待逾時。
async function readBootLogo(current) {
  if (connection !== current || current.detached || current.finished) return;
  const support = firmwareUpdateState(current.installed, LOGO_FIRST_VERSION);
  if (support !== 'current' && support !== 'ahead') {
    current.logoState = 'unsupported';
    message('logo-status', `裝置韌體需更新至 ${LOGO_FIRST_VERSION} 以上才能自訂開機畫面。可先到「韌體更新」更新。`, 'warning');
    render();
    return;
  }
  current.logoState = 'checking';
  message('logo-status', '正在讀取裝置的開機畫面…');
  render();
  try {
    const link = current.kind === 'ble' ? await connectBleLogoLink(current.device) : current.usb?.transfer;
    if (!link) throw new Error('USB 連線不支援傳送開機畫面。');
    const client = current.logo ?? new BootLogoClient(link);
    const info = await client.info();
    if (connection !== current || current.detached) return;
    if (!info) {
      current.logoState = 'unsupported';
      message('logo-status', '這台裝置的韌體沒有回應開機畫面命令。請更新韌體後重試。', 'warning');
      return;
    }
    current.logo = client;
    current.logoInfo = info;
    current.logoState = 'ready';
    showBootLogoReady(current);
  } catch (error) {
    if (connection !== current || current.detached) return;
    current.logoState = 'error';
    message('logo-status', `無法讀取裝置的開機畫面。 ${error.message}`, 'error');
  } finally {
    render();
  }
}

function showBootLogoReady(current) {
  if (!current.logoInfo.dedicated) {
    message('logo-status', '裝置仍使用舊的 Flash 分區表，開機畫面只有 64 KB 空間，適合靜態圖或短動畫。' +
      '透過 USB 有線更新或重新燒錄韌體後，可擴充到 704 KB。', 'warning');
  } else {
    message('logo-status', bootLogo.hasImage() ? '調整好後按「寫入裝置」。' : '選擇圖片或 GIF 開始編輯。');
  }
}

async function refreshBootLogo(current) {
  try {
    const info = await current.logo.info();
    if (info && connection === current && !current.detached) current.logoInfo = info;
  } catch {
    // 只用來更新顯示；讀取失敗不影響已完成的動作。
  }
}

// ---- 在裝置上預覽開機畫面 ----

function logoPreviewStatus(shown) {
  const total = shown.source.length;
  return shown.truncated ?
    `裝置記憶體只放得下前 ${shown.frames} 幀，預覽只播放這些幀。寫入裝置時仍會寫入完整動畫（${formatBytes(total)}）。` :
    '裝置正在預覽開機畫面，調整會即時更新。按「寫入裝置」保留，或「結束裝置預覽」還原。';
}

function logoPreviewOf(current) {
  current.logoPreview ??= new LogoPreview(current.logo, {
    onUpdate(shown) {
      if (connection !== current || current.detached || busy?.kind === 'logo') return;
      message('logo-status', logoPreviewStatus(shown), shown.truncated ? 'warning' : 'success');
      render();
    },
    onRetry(error) {
      if (connection !== current || current.detached || busy?.kind === 'logo') return;
      message('logo-status', `更新裝置預覽失敗，正在重試… ${error.message}`, 'warning');
    },
    onLost(error) {
      if (connection !== current || current.detached) return;
      message('logo-status', `裝置預覽已結束。 ${error.message}`, 'error');
      render();
    },
  });
  return current.logoPreview;
}

// 寫入裝置時由寫入流程結束預覽；開始預覽途中離開也會結束。
async function leaveLogoPreview() {
  const current = connection;
  const preview = current?.logoPreview;
  if (!preview?.active || busy?.kind === 'logo') return;
  message('logo-status', '已離開開機畫面設定，裝置預覽已結束。網頁上的調整仍保留。');
  render();
  try {
    await preview.stop();
  } catch {
    // 裝置沒收到結束命令時，15 秒後也會自行結束預覽。
  }
  render();
}

function updateLogoPreview() {
  const preview = connection?.logoPreview;
  if (!preview?.active || bootLogo.summary()?.size == null) return;
  preview.update(bootLogo.build().file).catch(() => {});
}

async function toggleLogoPreview() {
  const current = connection;
  if (busy || !logoReady(current) || !supports(current, LOGO_PREVIEW_FIRST_VERSION)) return;
  const preview = logoPreviewOf(current);
  const starting = !preview.active;
  const built = starting ? bootLogo.build() : null;
  if (starting && !built) return;
  busy = { kind: 'logo-preview' };
  message('logo-status', starting ? '正在把開機畫面傳到裝置預覽…' : '正在結束裝置預覽…');
  render();
  try {
    if (starting) {
      await preview.start(built.file);
    } else {
      await preview.stop();
      message('logo-status', '已結束裝置預覽，裝置回到一般畫面。網頁上的調整仍保留。');
    }
  } catch (error) {
    if (connection === current && !current.detached) message('logo-status', `無法在裝置上預覽。 ${error.message}`, 'error');
  } finally {
    busy = undefined;
    render();
  }
}

async function saveBootLogo() {
  const current = connection;
  if (busy || !logoReady(current) || !bootLogo.hasImage()) return;
  const built = bootLogo.build();
  if (!built || built.file.length > current.logoInfo.capacity) return;
  busy = { kind: 'logo' };
  let erased = false;
  let committing = false;
  const wasInstalled = current.logoInfo.installed;
  const progress = ui['logo-progress'];
  progress.value = 0;
  ui['logo-progress-region'].hidden = false;
  window.addEventListener('beforeunload', preventExit);
  message('logo-status', '正在確認裝置狀態…');
  render();
  try {
    if (current.logoPreview?.active) {
      message('logo-status', '正在把預覽中的開機畫面寫入裝置…');
      committing = true;
      if (await current.logoPreview.save(built.file)) {
        progress.value = 100;
        await refreshBootLogo(current);
        message('logo-status', '開機畫面已寫入裝置，下次開機時顯示。', 'success');
        return;
      }
      committing = false;
    }
    await current.logo.upload(built.file, {
      onStage(stage) {
        if (stage === 'erasing') erased = true;
        message('logo-status', {
          erasing: '正在清除舊的開機畫面…', transferring: '正在傳送開機畫面… 0%', verifying: '裝置正在驗證開機畫面…',
        }[stage]);
      },
      onProgress(written, total) {
        const percent = Math.min(99, Math.floor(written * 100 / total));
        progress.value = percent;
        message('logo-status', `正在傳送開機畫面… ${percent}%`);
      },
    });
    progress.value = 100;
    await refreshBootLogo(current);
    message('logo-status', '開機畫面已寫入裝置，下次開機時顯示。', 'success');
  } catch (error) {
    if (connection === current && !current.detached) {
      await refreshBootLogo(current);
      // 寫入預覽檔案時，裝置只在開始寫入 Flash 後才清除舊畫面。
      const cleared = erased || (committing && wasInstalled && !current.logoInfo.installed);
      const fallback = cleared ? ' 原本的自訂畫面已清除，裝置暫時會顯示預設開機畫面。' : '';
      message('logo-status', `寫入失敗。 ${error.message}${fallback}`, 'error');
    } else {
      message('notice', '寫入開機畫面時裝置已中斷連線。重新連線後請再寫入一次。', 'error');
    }
  } finally {
    busy = undefined;
    ui['logo-progress-region'].hidden = true;
    window.removeEventListener('beforeunload', preventExit);
    render();
  }
}

async function restoreBootLogo() {
  const current = connection;
  if (busy || !logoReady(current) || !current.logoInfo.installed) return;
  if (!window.confirm('要清除裝置上的自訂開機畫面，恢復預設畫面嗎？')) return;
  busy = { kind: 'logo' };
  message('logo-status', '正在恢復預設開機畫面…');
  render();
  try {
    await current.logoPreview?.stop();
    await current.logo.erase();
    await refreshBootLogo(current);
    message('logo-status', '已恢復預設開機畫面。', 'success');
  } catch (error) {
    if (connection === current && !current.detached) message('logo-status', error.message, 'error');
  } finally {
    busy = undefined;
    render();
  }
}

function showProgress(stage, written = 0, total = 0) {
  progressStage = stage;
  if (stage === 'preparing') progressPercent = 0;
  else if (stage === 'complete') progressPercent = 100;
  else if (total) progressPercent = Math.min(99, Math.floor(written * 100 / total));
  ui['update-progress'].value = progressPercent;
  const descriptions = {
    preparing: '正在載入並校驗韌體…',
    transferring: '藍牙傳送中',
    writing: 'USB 寫入中',
    verifying: '裝置正在驗證韌體…',
    restarting: '等待裝置重新啟動…',
    complete: '韌體更新完成。',
  };
  ui['progress-text'].textContent = descriptions[stage] + (total ? ' ' + progressPercent + '%' : '');
  render();
}

async function connect(kind, { usbPort, inspectFirmware = false } = {}) {
  if (busy || isConnected(connection)) return;
  connection?.unlisten?.();
  const current = { kind, port: usbPort };
  const operation = { kind: 'connecting' };
  connection = current;
  busy = operation;
  progressStage = undefined;
  selectPanel('firmware');
  showDisconnectedSettings();
  message('notice', usbPort ? '正在確認 USB 裝置與韌體版本…' : kind === 'ble' ?
    '請在瀏覽器清單中選擇 BPX PRO。' : '請選擇 BPX PRO 的 USB 連接埠。');
  message('firmware-message', '');
  render();
  try {
    if (kind === 'ble') {
      current.device = await navigator.bluetooth.requestDevice({
        filters: [{ name: DEVICE_NAME }],
        optionalServices: [OTA_SERVICE, SETTINGS_SERVICE],
      });
      watchConnection(current, current.device, 'gattserverdisconnected');
      current.ota = await OtaClient.connect(current.device);
      await current.ota.info();
      current.installed = current.ota.firmwareVersion;
    } else {
      const port = current.port ?? await requestUsbPort();
      current.port = port;
      const disconnected = watchConnection(current, port, 'disconnect');
      message('notice', '正在確認 USB 裝置與韌體版本…');
      render();
      if (inspectFirmware) {
        current.usb = await connectUsbDevice(port, {
          onStage(stage) {
            if (connection === current && stage === 'checking') message('notice', '正在讀取裝置型號與已安裝版本…');
          },
        });
        message('settings-status', '裝置開機並完成 USB 連線後即可修改設定。');
        message('palette-status', '裝置開機並完成 USB 連線後即可儲存配色。');
      } else {
        current.usb = await connectUsbConfiguration(port, { onDisconnect: disconnected });
        current.configuration = current.usb?.configuration;
        if (!current.usb && !current.detached) {
          message('notice', '');
          message('firmware-message', '請開啟 BPX PRO，等 TFT 顯示畫面後按「重試 USB 連線」。舊版韌體可用「檢查舊版韌體」。', 'warning');
          ui['hub-views'].focus({ preventScroll: true });
          return;
        }
      }
      if (!current.usb) throw new Error('USB 裝置已中斷連線。');
      current.installed = current.usb.version;
    }
    if (connection !== current || current.detached) {
      await closeConnection(current);
      return;
    }
    current.ready = true;
    message('notice', '');
    render();
    ui['hub-views'].focus({ preventScroll: true });
    // 設定與開機畫面共用同一條藍牙或 USB 連線，依序讀取。
    const readDevice = async () => {
      await readConfiguration(current);
      await readBootLogo(current);
    };
    await Promise.all([checkRelease(current), ...(kind === 'ble' || current.configuration ? [readDevice()] : [])]);
    if (inspectFirmware && connection === current && !current.detached && current.releaseState !== 'available') {
      await closeConnection(current, true);
      if (connection === current) message('notice', '已讀取裝置版本。使用 USB 設定前，請確認裝置已開機，再重新連線。');
    }
  } catch (error) {
    const chosen = current.device || current.usb || current.unlisten;
    const cancelled = error.name === 'NotFoundError' && !chosen;
    await closeConnection(current).catch(() => {});
    if (!connection) {
      message('notice', cancelled ? '尚未選擇裝置。' : `連線失敗。 ${error.message}`, cancelled ? 'info' : 'error');
      message('firmware-message', '連線裝置後即可檢查是否有更新。');
    }
  } finally {
    if (busy === operation) busy = undefined;
    render();
  }
}

async function installFirmware() {
  if (!usbReady || busy) return;
  const flashAbort = new AbortController();
  const operation = { kind: 'flashing', stage: 'searching', flashAbort };
  busy = operation;
  const progress = ui['flash-progress'];
  const progressRegion = ui['flash-progress-region'];
  progress.value = 0;
  progressRegion.hidden = true;
  message('notice', '');
  message('flash-status', `正在尋找 ${USB_SERIAL_JTAG_NAME}…`);
  render();

  try {
    const result = await installUsbFirmware({
      signal: flashAbort.signal,
      confirmUnverified,
      onStage(stage) {
        operation.stage = stage;
        const descriptions = {
          permission: `請在瀏覽器清單選擇 ${USB_SERIAL_JTAG_NAME} 並允許存取。`,
          connecting: '已找到裝置，正在進入下載模式…',
          checking: '正在確認裝置型號與工廠 QC 狀態…',
          waiting: 'USB 已斷線，正在等待裝置重新連線…',
          preparing: '正在下載並校驗韌體…',
          writing: '正在擦除 Flash 並燒錄韌體…',
          restarting: '韌體已校驗，正在重新啟動裝置…',
        };
        if (stage === 'writing') {
          progressRegion.hidden = false;
          window.addEventListener('beforeunload', preventExit);
        }
        message('flash-status', descriptions[stage]);
        render();
      },
      onProgress(written, total) {
        const percent = Math.min(99, Math.floor(written * 100 / total));
        if (progress.value === percent) return;
        progress.value = percent;
        message('flash-status', `正在寫入韌體… ${percent}%`);
      },
    });
    progress.value = 100;
    const qc = result.qcPreserved ? ' 已保留完成的工廠 QC。' : '';
    const restart = result.restarted ? '' : ' 請重新啟動裝置。';
    message('flash-status', `已燒入 ${result.version}。${qc}${restart}`, 'success');
  } catch (error) {
    progressRegion.hidden = true;
    if (flashAbort.signal.aborted || error.name === 'AbortError' ||
        (error.name === 'NotFoundError' && operation.stage === 'permission')) {
      message('flash-status', '已取消燒錄。');
    } else {
      const detail = error.name === 'TimeoutError' ? '載入韌體逾時，請確認網路連線後重試。' : error.message;
      const retry = operation.stage === 'writing' ? ' 請接回同一台裝置，並使用同一個瀏覽器重試。' : '';
      message('flash-status', `燒錄失敗。 ${detail}${retry}`, 'error');
    }
  } finally {
    busy = undefined;
    window.removeEventListener('beforeunload', preventExit);
    render();
  }
}

async function updateFirmware() {
  const current = connection;
  if (busy || !availableUpdate(current)) return;
  const useBle = current.kind === 'ble';
  busy = { kind: 'updating' };
  updateAbort = new AbortController();
  window.addEventListener('beforeunload', preventExit);
  message('notice', '韌體更新期間請保持連線。');
  showProgress('preparing');

  let flashStarted = false;
  try {
    let result;
    const signal = updateAbort.signal;
    const fetchSignal = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
    if (useBle) {
      const image = await loadReleaseApplication(current.release, { signal: fetchSignal });
      result = await current.ota.update(image, {
        signal,
        onStage: showProgress,
        onProgress: (written, total) => showProgress('transferring', written, total),
      });
    } else {
      const images = await loadUsbImages(current.release, fetch, fetchSignal);
      signal.throwIfAborted();
      if (current.detached) throw new Error('更新前 USB 裝置已中斷連線。');
      flashStarted = true;
      if (current.usb.configuration) {
        await current.usb.disconnect();
        signal.throwIfAborted();
        current.configuration = undefined;
        current.usb = await connectUsbDevice(current.port, {
          onStage(stage) {
            if (stage === 'checking') message('notice', '正在確認 USB 裝置與開機槽版本…');
          },
        });
        signal.throwIfAborted();
        const { version, alternateVersion } = current.usb;
        if (firmwareUpdateState(version, current.release.version) !== 'available' ||
            (alternateVersion !== undefined && firmwareUpdateState(alternateVersion, current.release.version) !== 'available')) {
          throw new Error('開機槽已有相同或較新的韌體，或無法確認版本。');
        }
      }
      signal.throwIfAborted();
      result = await current.usb.flash(images, {
        onStage: showProgress,
        onProgress: (written, total) => showProgress('writing', written, total),
      });
    }
    current.finished = true;
    if (!useBle) {
      current.installed = current.release.version;
      await closeConnection(current, true);
    }
    showDisconnectedSettings();
    showProgress('complete');
    const restart = !useBle && !result.restarted ? '寫入已校驗，請重新啟動裝置。' : '完成後可重新連線確認版本。';
    message('firmware-message', `已更新至 ${current.release.version}。 ${restart}`, 'success');
    message('notice', '韌體更新已確認。', 'success');
  } catch (error) {
    progressStage = undefined;
    const cancelled = error.name === 'AbortError';
    if ((!useBle && flashStarted) || current.detached || error.name === 'OtaOutcomeUnknown') {
      await closeConnection(current, true).catch(() => {});
      message('firmware-message', '請重新連線確認裝置版本。');
    }
    const detail = error.name === 'TimeoutError' ? '載入韌體逾時，請確認網路連線後重試。' : error.message;
    message('notice', cancelled ? '已取消韌體更新。' : detail, cancelled ? 'info' : 'error');
  } finally {
    updateAbort = undefined;
    busy = undefined;
    window.removeEventListener('beforeunload', preventExit);
    render();
  }
}

async function saveConfiguration(kind) {
  const current = connection;
  if (busy || !isConnected(current) || !current.configuration || current.finished) return;
  const editingPalette = kind === 'palette';
  const changes = editingPalette ? palette.changes() : parameterChanges(current);
  const sceneChanges = editingPalette ? palette.sceneChanges() : [];
  if ((!changes.length && !sceneChanges.length) || (editingPalette && (!current.paletteAvailable || !palette.valid()))) return;
  const statusId = editingPalette ? 'palette-status' : 'settings-status';
  busy = { kind: 'saving' };
  message(statusId, '正在儲存到裝置…');
  render();
  let saved = false;
  try {
    if (editingPalette && current.palettePreview?.active) await current.palettePreview.save(palette.snapshot());
    else if (editingPalette) await current.configuration.savePalette(changes, sceneChanges);
    else await current.configuration.saveParameters(changes);
    saved = true;
    message(statusId, '已儲存到裝置。', 'success');
    if (connection !== current || current.detached) return;
    if (editingPalette) {
      await syncPalette(current);
    } else {
      const values = await current.configuration.readSettings();
      if (connection === current) setParameters(current, values);
    }
  } catch (error) {
    if (connection === current && !current.detached) {
      message(statusId, saved ? '已儲存，重新讀取時發生錯誤。' + error.message : error.message, 'error');
    } else if (saved) {
      message('notice', '設定已儲存，裝置已中斷連線。', 'success');
    }
  } finally {
    busy = undefined;
    render();
  }
}

for (const button of panels) button.addEventListener('click', () => selectPanel(button.dataset.panel));
for (const { id, label } of TFT_PREVIEW_FRAMES) ui['preview-scene'].add(new Option(label, id));
ui['preview-scene'].addEventListener('change', () => palette.setMode(ui['preview-scene'].value));
ui['connect-ble'].addEventListener('click', () => connect('ble'));
ui['connect-usb'].addEventListener('click', () => connect('usb'));
ui['flash-firmware'].addEventListener('click', installFirmware);
ui['cancel-flash'].addEventListener('click', () => {
  if (busy?.kind !== 'flashing' || ui['cancel-flash'].hidden) return;
  busy.flashAbort.abort();
  render();
});
ui['retry-usb'].addEventListener('click', () => connect('usb', { usbPort: connection?.detached ? undefined : connection?.port }));
ui['inspect-usb-firmware'].addEventListener('click', () => {
  if (connection?.port && !connection.detached) connect('usb', { usbPort: connection.port, inspectFirmware: true });
});
ui['back-to-connect'].addEventListener('click', async () => {
  if (!connection || !canDisconnect()) return;
  busy = { kind: 'disconnecting' };
  const current = connection;
  render();
  try {
    await closeConnection(current);
    message('notice', '已中斷連線。');
  } catch (error) {
    message('notice', error.message, 'error');
  } finally {
    busy = undefined;
    progressStage = undefined;
    showDisconnectedSettings();
    message('firmware-message', '連線裝置後即可檢查是否有更新。');
    render();
    (usbReady ? ui['connect-usb'] : ui['connect-ble']).focus();
  }
});
ui['update-firmware'].addEventListener('click', updateFirmware);
ui['cancel-update'].addEventListener('click', () => { updateAbort?.abort(); render(); });
ui['palette-defaults'].addEventListener('click', () => {
  palette.reset();
  message('palette-status', connection?.palettePreview?.active ? '裝置正在預覽預設色票，可儲存到裝置。' :
    '預設色票已載入預覽，可儲存到裝置。');
  render();
  updatePalettePreview();
});
ui['palette-preview'].addEventListener('click', togglePalettePreview);
ui['palette-download'].addEventListener('click', () => {
  if (busy || !palette.valid()) return;
  const url = URL.createObjectURL(new Blob([palette.exportFile()], { type: 'application/json' }));
  const download = document.createElement('a');
  download.href = url;
  download.download = 'bpx-pro-tft-palette.json';
  document.body.append(download);
  download.click();
  download.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  message('palette-status', '已下載目前預覽的配色。', 'success');
});
ui['palette-upload'].addEventListener('click', () => ui['palette-import'].click());
ui['palette-import'].addEventListener('change', async () => {
  const file = ui['palette-import'].files?.[0];
  ui['palette-import'].value = '';
  if (!file || busy) return;
  const current = connection;
  try {
    if (file.size > 256 * 1024) throw new Error('配色檔超出支援的大小。');
    const text = await file.text();
    if (busy || connection !== current || current?.detached) return;
    palette.importFile(text);
    if (current?.palettePreview?.active) {
      message('palette-status', '已匯入配色，裝置正在預覽。確認後按「儲存到裝置」，或「結束裝置預覽」還原。', 'success');
    } else if (canPreviewPalette(current) && palette.valid()) {
      await startPalettePreview(current, '已匯入配色，裝置正在預覽。確認後按「儲存到裝置」，或「結束裝置預覽」還原。');
    } else {
      message('palette-status', '已匯入配色到預覽。確認後可儲存到裝置。', 'success');
    }
  } catch (error) {
    if (connection === current) message('palette-status', error.message, 'error');
  }
});
ui['palette-form'].addEventListener('submit', event => { event.preventDefault(); saveConfiguration('palette'); });
ui['settings-form'].addEventListener('submit', event => { event.preventDefault(); saveConfiguration('settings'); });
ui['logo-form'].addEventListener('submit', event => { event.preventDefault(); saveBootLogo(); });
ui['logo-restore'].addEventListener('click', restoreBootLogo);
ui['logo-device-preview'].addEventListener('click', toggleLogoPreview);
ui['logo-reset'].addEventListener('click', () => {
  bootLogo.reset();
  message('logo-status', '已重設構圖與色彩調整。');
});
bootLogo.onFile(async file => {
  message('logo-status', '正在載入圖片…');
  try {
    await bootLogo.load(file);
    message('logo-status', logoReady(connection) ? '調整好後按「寫入裝置」。' :
      `調整好後，連線 ${LOGO_FIRST_VERSION} 以上的 BPX PRO 即可寫入。`);
  } catch (error) {
    message('logo-status', error.message, 'error');
  }
  render();
});

if (!bluetoothReady && !usbReady) message('notice', UNSUPPORTED_BROWSER_NOTICE, 'warning');
message('logo-status', `選擇圖片或 GIF 開始編輯。連線 ${LOGO_FIRST_VERSION} 以上的 BPX PRO 後即可寫入裝置。`);
render();
