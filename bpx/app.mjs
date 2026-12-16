import { UNSUPPORTED_BROWSER_NOTICE } from '../connection-notice.mjs';
import { SLOT_SIZE } from '../ota.mjs?v=20261216-bluefy-missing';
import { BPX_BLUETOOTH_DISABLED, BPX_PARAMETERS } from '../settings.mjs?v=20261216-device-preview';
import { requestUsbPort, USB_SERIAL_JTAG_NAME, usbSupported } from '../usb.mjs?v=20261216-bluefy-missing';
import {
  compareBpxVersions, findVersion, FULL_IMAGE_SIZE, inspectBpxImage, listBpxFirmware, loadBpxFirmware,
  loadLatestBpxUsbFirmware,
} from './firmware.mjs?v=20261216-bluefy-missing';
import {
  connectBpxBluetooth, connectBpxUsbSettings, flashBpxUsb, requestBpxBluetooth,
} from './transport.mjs?v=20261216-bluefy-missing';
import { collectElements, createSettingField, panelButtons, showMessage } from '../hub.mjs?v=20261216-unified-hub';

const ui = collectElements([
  'notice', 'device-picker', 'device-workspace', 'device-name', 'connection-status', 'device-transport',
  'connect-usb', 'connect-ble', 'retry-ble', 'back-to-connect', 'device-version', 'selected-version', 'firmware-form',
  'published-source', 'local-source', 'release-select', 'refresh-list', 'firmware-file', 'source-status',
  'usb-note', 'progress-region', 'update-progress', 'progress-text', 'start-update', 'cancel-update',
  'flash-firmware', 'cancel-flash', 'flash-progress-region', 'flash-progress', 'flash-status',
  'hub-views', 'panel-firmware', 'panel-settings', 'settings-form', 'settings-fields', 'settings-status', 'settings-save',
  'settings-connect',
]);
const sourceButtons = [...document.querySelectorAll('[data-source]')];
const viewButtons = panelButtons();
const usbReady = isSecureContext && usbSupported();
const bleReady = isSecureContext && typeof navigator.bluetooth?.requestDevice === 'function';
const reconnectDelay = 700;
const initialConnectionWindow = 5000;
const keepPageOpen = event => { event.preventDefault(); event.returnValue = true; };
const stages = {
  permission: `請在瀏覽器清單選擇 ${USB_SERIAL_JTAG_NAME} 並允許存取。`,
  waiting: 'USB 已斷線，正在等待裝置重新連線…',
  connecting: '已找到裝置，正在進入下載模式…',
  checking: '正在確認裝置型號…',
  preparing: '正在讀取並校驗韌體…',
  transferring: '正在傳送韌體…',
  writing: '正在清除並寫入 Flash…',
  verifying: '正在校驗韌體…',
  restarting: '韌體已校驗，正在重新啟動裝置…',
};
const writeStarted = stage => ['writing', 'verifying', 'restarting'].includes(stage);
// USB flashing must stay possible on a board that cannot be identified, after a warning.
const confirmUnverified = reason => window.confirm(`${reason}\n\n仍要清除整個 Flash 並燒錄一代 BPX 韌體嗎？` +
  '若這台不是一代 BPX，燒錄後將無法正常使用，需改到對應產品的頁面重新燒錄。');
// BPX 沒有按鍵：停用藍牙後只能用 USB 有線連到本頁重新啟用，儲存前一定要使用者確認。
const bluetoothWarning = {
  ble: '儲存後 BPX 會立即關閉藍牙，這次藍牙連線也會中斷。\n\n' +
    '停用後手機 App 與藍牙韌體更新都無法連線，OLED 右下角顯示 BLE OFF。' +
    'BPX 沒有按鍵，之後只能用電腦以 USB 有線連到本頁，把「藍牙功能」改回「啟用」。\n\n確定要停用藍牙嗎？',
  usb: '停用後 BPX 會關閉藍牙，手機 App 與藍牙韌體更新都無法連線，OLED 右下角顯示 BLE OFF。\n\n' +
    'BPX 沒有按鍵，之後只能用 USB 有線連到本頁，把「藍牙功能」改回「啟用」。\n\n確定要停用藍牙嗎？',
};
const bluetoothDisabledNotice = 'BPX 已停用藍牙，藍牙連線已中斷。要重新啟用，請用 USB 有線連到本頁的「裝置參數」。';
let session;
let connecting = false;
let listed;
let listRequest;
let listError;
let update;
let loadingLatest = false;
let latestUsb;
let factoryFlash;

function makeParameterField(parameter) {
  const field = createSettingField(ui['settings-fields'], parameter);
  field.row.hidden = true;
  field.input.disabled = true;
  return field;
}

// Older firmware rejects newer option values, so they stay unavailable unless the device already uses them.
function syncChoices(current, id, choices) {
  const version = current?.link?.firmwareVersion ?? current?.version;
  for (const { option, value, minVersion } of choices) {
    const supported = !minVersion || value === current?.parameters?.get(id) ||
      Boolean(version && compareBpxVersions(version, minVersion) >= 0);
    option.disabled = !supported;
    option.hidden = !supported;
  }
}

const parameterFields = new Map(BPX_PARAMETERS.map(parameter => [parameter.id, makeParameterField(parameter)]));

function message(id, text, tone = 'info') {
  showMessage(ui[id], text, tone);
}

function selection() {
  if (!session) return null;
  return session.source === 'local'
    ? session.local
    : listed?.find(item => item.kind === session.kind && item.file === ui['release-select'].value);
}

function parameterChanges(current) {
  const changes = [];
  for (const [id, { input, row }] of parameterFields) {
    if (row.hidden) continue;
    const value = Number(input.value);
    if (value !== current.parameters.get(id)) changes.push([id, value]);
  }
  return changes;
}

function setParameterValues(current, values) {
  current.parameters = values;
  for (const [id, { input }] of parameterFields) input.value = String(values.get(id) ?? '');
}

function render() {
  const usb = session?.kind === 'usb';
  const ble = session?.kind === 'ble';
  const local = session?.source === 'local';
  const selected = selection();
  const version = selected?.version ?? (selected === latestUsb?.release ? latestUsb?.version : null);
  const connected = session?.link?.connected;
  const usbLinked = usb && Boolean(session.usbSettings);
  const recovering = session?.reconnecting || session?.reconnectTimer != null;
  const readingVersion = session?.readingVersion;
  const settingsVisible = Boolean(session) && session.view === 'settings';
  const canEdit = settingsVisible && (connected || usbLinked) && session.parameters &&
    !session.settingsOperation && !update && !session.finished;
  const homeBusy = connecting || Boolean(factoryFlash);
  ui['device-picker'].hidden = Boolean(session);
  ui['device-workspace'].hidden = !session;
  ui['device-picker'].setAttribute('aria-busy', String(homeBusy));
  ui['connect-ble'].disabled = homeBusy || !bleReady;
  ui['connect-usb'].disabled = homeBusy || !usbReady;
  ui['connect-ble'].dataset.working = String(connecting);
  ui['flash-firmware'].disabled = !usbReady || homeBusy || loadingLatest;
  ui['flash-firmware'].dataset.working = String(Boolean(factoryFlash));
  ui['cancel-flash'].hidden = !factoryFlash || writeStarted(factoryFlash.stage);

  ui['device-name'].textContent = session?.device?.name || 'BPX';
  ui['device-transport'].textContent = usb ? 'USB 有線' : session ? '藍牙' : '—';
  ui['connection-status'].dataset.connected = String(Boolean(connected || usbLinked));
  ui['connection-status'].textContent = connected || usbLinked ? '已連線' : recovering ? '重新連線中…' :
    ble ? '已斷線' : session?.usbDevice ? '已檢查' : '尚未連線';
  ui['device-version'].textContent = ble
    ? (session.link.firmwareVersion || (session.link.legacy ? '舊版' : readingVersion ? '讀取中…' : '—'))
    : session?.version || (session?.usbDevice?.blank ? '空白裝置' : '—');
  ui['selected-version'].textContent = version ?? (selected ? '讀取後確認' : '—');
  ui['retry-ble'].hidden = !ble || Boolean(session.finished || session.bluetoothDisabled || recovering ||
    (connected && (session.link.firmwareVersion || session.link.legacy || session.versionTimer != null || readingVersion)));
  ui['retry-ble'].disabled = Boolean(update || session?.settingsOperation);
  ui['retry-ble'].textContent = connected ? '重新讀取版本' : '重新連線';
  ui['back-to-connect'].disabled = Boolean(update || session?.reconnecting || session?.settingsOperation === 'saving');
  ui['back-to-connect'].textContent = connected || usbLinked ? '中斷連線' : '返回連線';

  ui['panel-firmware'].hidden = settingsVisible;
  ui['panel-settings'].hidden = !settingsVisible;
  // 藍牙與 USB 都可設定參數；USB 在切到參數分頁後才開啟序列連線。
  for (const button of viewButtons) {
    const panel = button.dataset.panel;
    button.setAttribute('aria-pressed', String(panel === (settingsVisible ? 'settings' : 'firmware')));
    button.hidden = panel !== 'firmware' && !session;
    button.disabled = Boolean(update) || (panel !== 'firmware' && ble && Boolean(readingVersion || !connected));
  }
  for (const [id, { row, input, choices }] of parameterFields) {
    row.hidden = !session?.parameters?.has(id) || (id === 2 && parameterFields.get(1).input.value !== '1');
    input.disabled = !canEdit || row.hidden;
    syncChoices(session, id, choices);
  }
  ui['settings-save'].hidden = !session?.parameters;
  ui['settings-connect'].hidden = !usb || usbLinked;
  ui['settings-connect'].disabled = Boolean(update || session?.settingsOperation || session?.finished);
  ui['settings-save'].disabled = !canEdit || !ui['settings-form'].checkValidity() || !parameterChanges(session).length;

  for (const button of sourceButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.source === session?.source));
    button.disabled = Boolean(update);
  }
  ui['published-source'].hidden = local;
  ui['local-source'].hidden = !local;
  ui['refresh-list'].disabled = Boolean(update || listRequest);
  ui['release-select'].disabled = Boolean(update || listRequest || !listed?.some(item => item.kind === session?.kind));
  ui['firmware-file'].disabled = Boolean(update || session?.checkingFile);
  ui['usb-note'].hidden = !usb;
  ui['start-update'].textContent = usb ? '清除並燒錄' : '更新韌體';
  ui['start-update'].disabled = !selected || Boolean(update || readingVersion || session?.finished || session?.settingsOperation ||
    (!local && listRequest) || (!usb && !connected));
  ui['cancel-update'].hidden = !update || update.locked;
}

function fillReleases() {
  const select = ui['release-select'];
  const selected = select.value;
  const candidates = listed?.filter(item => item.kind === session?.kind) ?? [];
  select.replaceChildren(...candidates.map(item => new Option(item.file, item.file)));
  if (!candidates.length) select.append(new Option(listRequest ? '讀取中…' : '無可用韌體', ''));
  if (candidates.some(item => item.file === selected)) select.value = selected;
}

function showSourceStatus() {
  if (session?.source === 'local') {
    const error = session.fileError;
    message('source-status', error || (session.local ? '已確認韌體格式。' : ''), error ? 'error' : 'info');
  } else {
    const text = listRequest ? '正在讀取網站韌體…' : listError ||
      (listed && !listed.some(item => item.kind === session?.kind) ? 'firmware 資料夾尚未提供此連線方式的韌體。' : '');
    message('source-status', text, listError ? 'warning' : 'info');
  }
}

async function refreshCatalog() {
  if (listRequest) return;
  const request = new AbortController();
  listRequest = request;
  listError = '';
  fillReleases();
  showSourceStatus();
  render();
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12000)]);
    const releases = await listBpxFirmware({ signal });
    if (listRequest !== request) return;
    listed = releases;
    return releases;
  } catch (error) {
    if (listRequest === request) {
      listed = undefined;
      listError = error.name === 'TimeoutError' || error instanceof TypeError
        ? '無法讀取網站韌體清單。可改用本機檔案。' : error.message;
    }
  } finally {
    if (listRequest === request) {
      listRequest = undefined;
      fillReleases();
      showSourceStatus();
      render();
    }
  }
}

async function prepareLatestFirmware() {
  loadingLatest = true;
  message('flash-status', '正在載入並校驗最新版韌體…');
  render();
  try {
    const releases = await refreshCatalog();
    if (!releases) throw new Error(listError || '無法取得網站韌體清單。');
    if (!releases.some(release => release.kind === 'usb')) {
      latestUsb = undefined;
      message('flash-status', '網站尚未提供一代 BPX USB 韌體。');
      return;
    }
    latestUsb = await loadLatestBpxUsbFirmware(releases, { signal: AbortSignal.timeout(60000) });
    message('flash-status', '');
  } catch (error) {
    const detail = error.name === 'TimeoutError' || error instanceof TypeError ? '請確認網路連線。' : error.message;
    message('flash-status', `最新版韌體載入失敗。${detail} 按「燒入韌體」重試。`, 'error');
  } finally {
    loadingLatest = false;
    render();
  }
}

async function installLatestFirmware() {
  if (!usbReady || session || connecting || factoryFlash || loadingLatest) return;
  const current = listed?.find(release => release.kind === 'usb');
  if (!latestUsb || current !== latestUsb.release) return prepareLatestFirmware();

  const { image } = latestUsb;
  const version = latestUsb.version ?? 'USB 韌體';
  const controller = new AbortController();
  const operation = { controller, stage: 'searching' };
  factoryFlash = operation;
  const progress = ui['flash-progress'];
  progress.value = 0;
  ui['flash-progress-region'].hidden = true;
  message('notice', '');
  message('flash-status', `正在尋找 ${USB_SERIAL_JTAG_NAME}…`);
  render();

  try {
    const { restarted } = await flashBpxUsb(image, {
      signal: controller.signal,
      confirmUnverified,
      onStage(stage) {
        operation.stage = stage;
        if (stage === 'writing') {
          ui['flash-progress-region'].hidden = false;
          window.addEventListener('beforeunload', keepPageOpen);
        }
        const text = stage === 'preparing' ? `已載入 ${version}，正在準備燒錄…` : stages[stage];
        message('flash-status', text);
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
    message('flash-status', `已燒入 ${version}。${restarted ? '' : '請重新啟動裝置。'}`, 'success');
  } catch (error) {
    ui['flash-progress-region'].hidden = true;
    const cancelled = controller.signal.aborted || error.name === 'AbortError' ||
      (operation.stage === 'permission' && error.name === 'NotFoundError');
    message('flash-status', cancelled ? '已取消燒錄。' : `燒錄失敗。${error.message}`, cancelled ? 'info' : 'error');
  } finally {
    factoryFlash = undefined;
    window.removeEventListener('beforeunload', keepPageOpen);
    render();
  }
}

function openWorkspace(details) {
  session = { ...details, source: 'published', view: 'firmware', finished: false };
  ui['progress-region'].hidden = true;
  ui['firmware-file'].value = '';
  message('notice', '');
  fillReleases();
  showSourceStatus();
  render();
  ui['hub-views'].focus({ preventScroll: true });
  if (!listed) void refreshCatalog();
}

async function readParameters(current) {
  clearVersionTimer(current);
  current.settingsOperation = 'reading';
  message('settings-status', '正在讀取裝置參數…');
  render();
  try {
    const configuration = await current.link.openSettings();
    if (session !== current || !current.link.connected) return;
    const values = await configuration.readSettings();
    if (session !== current || !current.link.connected) return;
    current.configuration = configuration;
    setParameterValues(current, values);
    message('notice', '');
    message('settings-status', '');
  } catch (error) {
    if (session !== current) return;
    const unavailable = error.name === 'NotFoundError';
    message('settings-status', unavailable ? '這版韌體尚未提供藍牙參數設定。' : error.message,
      unavailable ? 'warning' : 'error');
  } finally {
    current.settingsOperation = undefined;
    if (session === current) render();
  }
}

function clearVersionTimer(current) {
  clearTimeout(current.versionTimer);
  current.versionTimer = undefined;
}

async function readVersion(current) {
  if (session !== current || current.readingVersion || current.settingsOperation || update || !current.link.connected) return;
  clearVersionTimer(current);
  const { link } = current;
  current.readingVersion = true;
  render();
  try {
    const version = await link.readVersion();
    if (session !== current || current.link !== link || !link.connected) return;
    message('notice', version || link.legacy ? '' : '已連線，但未取得一代 BPX 版本。可重新讀取，或確認是否選到 BPX PRO。', 'warning');
  } catch (error) {
    if (session === current && current.link === link && link.connected) {
      message('notice', '藍牙連線正常。' + error.message + ' 可重新讀取版本。', 'warning');
    }
  } finally {
    if (session === current && current.link === link) {
      current.readingVersion = false;
      render();
    }
  }
}

async function retryBluetooth(current) {
  if (session !== current || current.reconnecting || current.settingsOperation || update || current.finished) return;
  if (current.link.connected) return readVersion(current);
  current.reconnectTimer = undefined;
  current.reconnecting = true;
  message('notice', '正在重新連線至剛才選擇的 BPX…');
  render();
  try {
    current.link = await connectBpxBluetooth(current.device);
    // Do not replay the operation that preceded disconnection, even a version read.
    message('settings-status', '');
    message('notice', current.link.legacy ? '已重新連線。請選擇裝置功能。' :
      '已重新連線。可手動讀取版本或選擇裝置功能。', 'success');
  } catch (error) {
    message('notice', error.message + ' 請確認其他手機已中斷連線，再按「重新連線」。', 'error');
  } finally {
    current.reconnecting = false;
    render();
  }
}

function handleDisconnect(current) {
  if (session !== current || current.reconnecting || current.reconnectTimer != null) return;
  clearVersionTimer(current);
  current.readingVersion = false;
  current.configuration = undefined;
  current.parameters = undefined;
  message('settings-status', '');
  if (current.bluetoothDisabled) {
    // 裝置照設定關閉藍牙，不自動重新連線。
    message('notice', bluetoothDisabledNotice, 'info');
  } else if (current.disablingBluetooth) {
    message('notice', '藍牙已中斷。若 BPX 已停用藍牙，請用 USB 有線連到本頁確認設定。', 'warning');
  } else if (!update && !current.finished) {
    if (!current.settingsOperation && Date.now() < current.recoverUntil) {
      current.recoverUntil = 0;
      message('notice', '藍牙剛連上就中斷，正在嘗試重新連線…', 'warning');
      current.reconnectTimer = setTimeout(() => retryBluetooth(current), reconnectDelay);
    } else {
      message('notice', '藍牙已中斷。請確認其他手機已中斷連線，再按「重新連線」。', 'warning');
    }
  }
  render();
}

async function connectBluetooth() {
  if (connecting || session || factoryFlash) return;
  connecting = true;
  message('notice', '請在裝置上啟用藍牙，再選擇要連線的 BPX。');
  render();
  let device;
  try {
    device = await requestBpxBluetooth();
    message('notice', '正在建立藍牙連線…');
    let link;
    let retried = false;
    try {
      link = await connectBpxBluetooth(device);
    } catch (error) {
      if (!['NetworkError', 'Error'].includes(error.cause?.name) && typeof error.cause !== 'string') throw error;
      retried = true;
      message('notice', '正在重試建立藍牙連線…');
      await new Promise(resolve => setTimeout(resolve, reconnectDelay));
      link = await connectBpxBluetooth(device);
    }
    openWorkspace({ kind: 'ble', device, link, recoverUntil: retried ? 0 : Date.now() + initialConnectionWindow });
    const current = session;
    current.onDisconnect = () => handleDisconnect(current);
    device.addEventListener('gattserverdisconnected', current.onDisconnect);
    if (!link.connected) handleDisconnect(current);
    else if (!link.legacy && !retried) {
      current.versionTimer = setTimeout(() => readVersion(current), 800);
    }
  } catch (error) {
    const cancelled = !device && error?.name === 'NotFoundError';
    const detail = device ? error.message : '選擇藍牙裝置失敗。' + (error?.message || String(error));
    message('notice', cancelled ? '尚未選擇裝置。' : detail, cancelled ? 'info' : 'error');
  } finally {
    connecting = false;
    render();
  }
}

async function saveParameters(event) {
  event.preventDefault();
  const current = session;
  if (!current || ui['settings-save'].disabled) return;
  const edits = parameterChanges(current);
  const disabling = edits.some(([id, value]) => id === BPX_BLUETOOTH_DISABLED && value === 1);
  if (disabling && !window.confirm(bluetoothWarning[current.kind])) {
    message('settings-status', '已取消，設定尚未儲存。');
    return;
  }
  // 經由藍牙停用藍牙：儲存後裝置會中斷這條連線，不再讀回設定。
  const closesLink = disabling && current.kind === 'ble';
  current.settingsOperation = 'saving';
  current.disablingBluetooth = closesLink;
  message('settings-status', '正在儲存設定…');
  render();

  let acknowledged = false;
  try {
    const before = await current.configuration.readSettings();
    if (edits.some(([id]) => !before.has(id))) throw new Error('裝置支援的參數已變更，請重新連線。');
    const changes = edits.filter(([id, value]) => before.get(id) !== value);
    if (changes.length) {
      await current.configuration.saveParameters(changes);
      acknowledged = true;
    }
    if (closesLink && acknowledged) {
      current.bluetoothDisabled = true;
      if (session === current) message('settings-status', bluetoothDisabledNotice, 'success');
      return;
    }
    const saved = acknowledged ? await current.configuration.readSettings() : before;
    if (changes.some(([id, value]) => saved.get(id) !== value)) {
      throw new Error('裝置讀回的參數與這次儲存不一致。');
    }
    if (session !== current) return;
    setParameterValues(current, saved);
    const enabled = changes.some(([id, value]) => id === BPX_BLUETOOTH_DISABLED && value === 0);
    message('settings-status', !acknowledged ? '設定已同步。' : enabled ? '設定已儲存，藍牙已重新啟用。' :
      disabling ? '設定已儲存，藍牙已停用。要重新啟用，請再用 USB 有線連到本頁。' : '設定已儲存。', 'success');
  } catch (error) {
    if (session !== current) return;
    const savedBeforeDisconnect = acknowledged && current.kind === 'ble' && !current.link.connected;
    message('settings-status', savedBeforeDisconnect ? '裝置已確認儲存。重新連線後可讀取設定。' : error.message,
      savedBeforeDisconnect ? 'success' : 'error');
  } finally {
    current.settingsOperation = undefined;
    current.disablingBluetooth = false;
    if (session === current) render();
  }
}

function usbSettingsLost(current, link) {
  if (!link || current.usbSettings !== link) return;
  current.usbSettings = undefined;
  current.configuration = undefined;
  current.parameters = undefined;
  if (session !== current) return;
  message('settings-status', 'USB 已中斷。重新接上 BPX 後按「連線 USB」。', 'warning');
  render();
}

async function closeUsbSettings(current) {
  const link = current.usbSettings;
  current.usbSettings = undefined;
  current.configuration = undefined;
  current.parameters = undefined;
  await link?.disconnect().catch(() => {});
}

// The browser chooser needs a click, so the serial link opens only from the settings view.
async function connectUsbSettings(current) {
  if (session !== current || current.kind !== 'usb' || current.usbSettings || current.settingsOperation || update) return;
  current.settingsOperation = 'connecting';
  message('settings-status', `請在瀏覽器清單選擇 ${USB_SERIAL_JTAG_NAME}。`);
  render();
  let port;
  let link;
  try {
    port = await requestUsbPort();
    if (session !== current) return;
    message('settings-status', '正在確認 BPX 型號與韌體版本…');
    link = await connectBpxUsbSettings(port, { onDisconnect: () => usbSettingsLost(current, link) });
    if (!link) {
      message('settings-status', '裝置沒有回應 USB 參數設定。請確認 BPX 已開機，並等 OLED 顯示畫面後重試。' +
        'V2.1.0 起的韌體才支援，舊版請先在「韌體更新」燒錄最新版。', 'warning');
      return;
    }
    if (session !== current) { await link.disconnect(); return; }
    current.usbSettings = link;
    current.configuration = link.configuration;
    current.version = link.version;
    message('settings-status', '正在讀取裝置參數…');
    render();
    const values = await link.configuration.readSettings();
    if (session !== current || current.usbSettings !== link) return;
    setParameterValues(current, values);
    message('settings-status', values.get(BPX_BLUETOOTH_DISABLED) === 1 ?
      '這台 BPX 已停用藍牙。要使用手機 App 或藍牙更新，請把「藍牙功能」改為「啟用」。' : '',
      values.get(BPX_BLUETOOTH_DISABLED) === 1 ? 'warning' : 'info');
  } catch (error) {
    if (session === current && current.usbSettings === link) await closeUsbSettings(current);
    if (session !== current) return;
    const cancelled = !port && error?.name === 'NotFoundError';
    message('settings-status', cancelled ? '尚未選擇 USB 裝置。' : error.message, cancelled ? 'info' : 'error');
  } finally {
    current.settingsOperation = undefined;
    if (session === current) render();
  }
}

async function chooseLocalFile() {
  const current = session;
  if (!current || update) return;
  current.local = undefined;
  current.fileError = '';
  const file = ui['firmware-file'].files[0];
  if (!file) { showSourceStatus(); render(); return; }
  current.checkingFile = true;
  render();
  try {
    const usb = current.kind === 'usb';
    if (!/\.bin$/i.test(file.name) || (usb ? file.size !== FULL_IMAGE_SIZE : file.size > SLOT_SIZE)) {
      throw new Error(usb ? '請選擇 4 MB 的一代 BPX 完整映像。' : '請選擇一代 BPX 的 OTA 應用程式 BIN。');
    }
    const image = new Uint8Array(await file.arrayBuffer());
    const { version } = inspectBpxImage(image, current.kind);
    current.local = { image, version: findVersion(version) ?? findVersion(file.name) };
  } catch (error) {
    current.fileError = error.message;
  } finally {
    current.checkingFile = false;
    if (session === current) { showSourceStatus(); render(); }
  }
}

function reportStage(stage) {
  if (!update) return;
  update.locked = writeStarted(stage);
  message('progress-text', stages[stage] ?? '正在處理…');
  render();
}

async function startUpdate(event) {
  event.preventDefault();
  const selected = selection();
  if (!session || !selected || update || ui['start-update'].disabled) return;
  const current = session;
  const usb = current.kind === 'usb';
  if (!usb) clearVersionTimer(current);

  const controller = new AbortController();
  update = { controller, locked: false };
  window.addEventListener('beforeunload', keepPageOpen);
  message('notice', '');
  ui['progress-region'].hidden = false;
  ui['update-progress'].value = 0;
  reportStage('preparing');
  const signal = controller.signal;
  const cached = selected.image ? selected : selected === latestUsb?.release ? latestUsb : null;
  const firmware = cached ? Promise.resolve(cached) : loadBpxFirmware(selected, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
  });
  const image = firmware.then(loaded => loaded.image);
  void image.catch(error => controller.abort(error));

  let result;
  const onProgress = (written, size) => { ui['update-progress'].value = Math.min(99, 100 * written / size); };
  try {
    if (usb) {
      // 燒錄要用同一個 USB 連接埠，先關閉參數設定連線。
      if (current.usbSettings) await closeUsbSettings(current);
      result = await flashBpxUsb(image, {
        signal, onStage: reportStage, onProgress, confirmUnverified,
        onDevice(device) { current.usbDevice = device; current.version = device.version; render(); },
      });
    } else {
      const { version } = await firmware;
      selected.version = version;
      signal.throwIfAborted();
      message('progress-text', '正在確認 BPX 型號與更新服務…');
      const ota = await current.link.openOta();
      signal.throwIfAborted();
      render();
      if (ota.firmwareVersion && version && compareBpxVersions(version, ota.firmwareVersion) < 0 &&
          !window.confirm(`確定從 ${ota.firmwareVersion} 降級到 ${version}？舊版韌體可能需要重新設定裝置。`)) {
        message('progress-text', '已取消更新。');
        return;
      }
      await ota.update(await image, { signal, onStage: reportStage, onProgress });
    }
    ui['update-progress'].value = 100;
    current.finished = true;
    message('progress-text', usb
      ? (result.restarted ? '燒錄已校驗，裝置已重新啟動。' : '燒錄已校驗。請重新啟動裝置。')
      : '裝置已確認更新，稍後會重新啟動。', 'success');
  } catch (error) {
    const cancelled = error.name === 'AbortError' || (usb && error.name === 'NotFoundError');
    message('progress-text', cancelled ? '已取消更新。' : error.message, cancelled ? 'info' : 'error');
  } finally {
    window.removeEventListener('beforeunload', keepPageOpen);
    controller.abort();
    update = undefined;
    render();
  }
}

ui['connect-usb'].addEventListener('click', () => { if (!factoryFlash) openWorkspace({ kind: 'usb' }); });
ui['connect-ble'].addEventListener('click', connectBluetooth);
ui['retry-ble'].addEventListener('click', () => {
  if (session?.kind === 'ble' && !ui['retry-ble'].hidden) return retryBluetooth(session);
});
ui['flash-firmware'].addEventListener('click', installLatestFirmware);
ui['cancel-flash'].addEventListener('click', () => {
  if (factoryFlash && !writeStarted(factoryFlash.stage)) factoryFlash.controller.abort();
});
ui['back-to-connect'].addEventListener('click', () => {
  if (!session || update || session.reconnecting || session.settingsOperation === 'saving') return;
  const current = session;
  session = undefined;
  if (!loadingLatest) {
    listRequest?.abort();
    listRequest = undefined;
  }
  if (current.device) current.device.removeEventListener('gattserverdisconnected', current.onDisconnect);
  clearVersionTimer(current);
  clearTimeout(current.reconnectTimer);
  current.link?.disconnect();
  void closeUsbSettings(current);
  message('notice', '');
  render();
  ui[`connect-${current.kind}`].focus();
});
for (const button of viewButtons) button.addEventListener('click', () => {
  if (!session || update) return;
  const view = button.dataset.panel;
  if (session.kind === 'usb') {
    session.view = view;
    if (view === 'settings' && !session.finished) void connectUsbSettings(session);
    render();
    return;
  }
  if (view !== 'firmware' && (session.readingVersion || !session.link.connected)) return;
  session.view = view;
  if (session.view === 'settings' && !session.parameters && !session.settingsOperation &&
      !session.finished && session.link.connected) {
    void readParameters(session);
  }
  render();
});
for (const button of sourceButtons) button.addEventListener('click', () => {
  if (!session || update) return;
  session.source = button.dataset.source;
  showSourceStatus();
  render();
});
ui['release-select'].addEventListener('change', render);
ui['refresh-list'].addEventListener('click', refreshCatalog);
ui['firmware-file'].addEventListener('change', chooseLocalFile);
ui['firmware-form'].addEventListener('submit', startUpdate);
ui['cancel-update'].addEventListener('click', () => { if (!update?.locked) update?.controller.abort(); });
ui['settings-form'].addEventListener('input', render);
ui['settings-form'].addEventListener('submit', saveParameters);
ui['settings-connect'].addEventListener('click', () => { if (session) void connectUsbSettings(session); });

if (!usbReady && !bleReady) message('notice', UNSUPPORTED_BROWSER_NOTICE, 'warning');
if (usbReady) void prepareLatestFirmware();
else render();
