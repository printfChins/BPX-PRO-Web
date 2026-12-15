import { UNSUPPORTED_BROWSER_NOTICE } from '../connection-notice.mjs';
import { SLOT_SIZE } from '../ota.mjs?v=20261215-bpx-ble';
import { BPX_PARAMETERS, SettingsClient } from '../settings.mjs?v=20261215-bpx-ble';
import { USB_SERIAL_JTAG_NAME, usbSupported } from '../usb.mjs?v=20261211-board-check';
import {
  compareBpxVersions, findVersion, FULL_IMAGE_SIZE, inspectBpxImage, listBpxFirmware, loadBpxFirmware,
  loadLatestBpxUsbFirmware,
} from './firmware.mjs?v=20261211-bpx-catalog';
import { connectBpxBluetooth, flashBpxUsb, requestBpxBluetooth } from './transport.mjs?v=20261215-bpx-ble';

const ui = Object.fromEntries([
  'notice', 'device-picker', 'device-workspace', 'device-name', 'connection-status', 'device-transport',
  'connect-usb', 'connect-ble', 'back-to-connect', 'device-version', 'selected-version', 'firmware-form',
  'published-source', 'local-source', 'release-select', 'refresh-list', 'firmware-file', 'source-status',
  'usb-note', 'progress-region', 'update-progress', 'progress-text', 'start-update', 'cancel-update',
  'flash-firmware', 'cancel-flash', 'flash-progress-region', 'flash-progress', 'flash-status',
  'bpx-views', 'firmware-panel', 'settings-panel', 'settings-form', 'settings-fields', 'settings-status', 'settings-save',
].map(id => [id, document.getElementById(id)]));
const sourceButtons = [...document.querySelectorAll('[data-source]')];
const viewButtons = [...document.querySelectorAll('[data-bpx-view]')];
const usbReady = isSecureContext && usbSupported();
const bleReady = isSecureContext && typeof navigator.bluetooth?.requestDevice === 'function';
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
  const row = document.createElement('label');
  row.className = 'setting-row';
  row.hidden = true;
  const title = document.createElement('span');
  title.className = 'setting-label';
  title.textContent = parameter.label;
  const input = document.createElement(parameter.options ? 'select' : 'input');
  input.required = true;
  input.disabled = true;
  row.append(title);
  if (parameter.options) {
    input.append(...parameter.options.map(([value, label]) => new Option(label, String(value))));
    row.append(input);
  } else {
    input.type = 'number';
    input.inputMode = 'numeric';
    input.min = parameter.min;
    input.max = parameter.max;
    input.step = parameter.step;
    const control = document.createElement('span');
    control.className = 'setting-control';
    const unit = document.createElement('span');
    unit.className = 'setting-unit';
    unit.textContent = parameter.unit;
    control.append(input, unit);
    row.append(control);
  }
  ui['settings-fields'].append(row);
  return { row, input };
}

const parameterFields = new Map(BPX_PARAMETERS.map(parameter => [parameter.id, makeParameterField(parameter)]));

function message(id, text, tone = 'info') {
  ui[id].textContent = text;
  ui[id].dataset.tone = tone;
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
  const connected = session?.ota?.connected;
  const settingsVisible = ble && session.view === 'settings';
  const canEdit = settingsVisible && connected && session.parameters &&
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
  ui['connection-status'].dataset.connected = String(Boolean(connected));
  ui['connection-status'].textContent = connected ? '已連線' : session?.usbDevice ? '已檢查' : '尚未連線';
  ui['device-version'].textContent = session?.version || (session?.usbDevice?.blank ? '空白裝置' : '—');
  ui['selected-version'].textContent = version ?? (selected ? '讀取後確認' : '—');
  ui['back-to-connect'].disabled = Boolean(update || session?.settingsOperation === 'saving');
  ui['back-to-connect'].textContent = connected ? '中斷連線' : '返回連線';

  ui['bpx-views'].hidden = !ble;
  ui['firmware-panel'].hidden = settingsVisible;
  ui['settings-panel'].hidden = !settingsVisible;
  for (const button of viewButtons) button.setAttribute('aria-pressed', String(button.dataset.bpxView === session?.view));
  for (const [id, { row, input }] of parameterFields) {
    row.hidden = !session?.parameters?.has(id) || (id === 2 && parameterFields.get(1).input.value !== '1');
    input.disabled = !canEdit || row.hidden;
  }
  ui['settings-save'].hidden = !session?.parameters;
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
  ui['start-update'].disabled = !selected || Boolean(update || session?.finished || session?.settingsOperation ||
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
    const cancelled = controller.signal.aborted || (operation.stage === 'permission' && error.name === 'NotFoundError');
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
  ui['firmware-form'].closest('section').focus({ preventScroll: true });
  if (!listed) void refreshCatalog();
}

async function readParameters(current) {
  current.settingsOperation = 'reading';
  message('settings-status', '正在讀取裝置參數…');
  render();
  try {
    const configuration = await SettingsClient.connect(current.device, { bpx: true });
    const values = await configuration.readSettings();
    if (session !== current) return;
    current.configuration = configuration;
    setParameterValues(current, values);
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

async function connectBluetooth() {
  if (connecting || session || factoryFlash) return;
  connecting = true;
  message('notice', '請在裝置上啟用藍牙，再選擇要連線的 BPX。');
  render();
  let device;
  let ota;
  try {
    device = await requestBpxBluetooth();
    ota = await connectBpxBluetooth(device, {
      onStage: stage => message('notice', `正在${stage}…`),
    });
    const onDisconnect = () => {
      if (session?.device !== device) return;
      if (!update && !session.finished) message('notice', '藍牙連線已中斷，請返回後重新連線。', 'warning');
      render();
    };
    device.addEventListener('gattserverdisconnected', onDisconnect);
    openWorkspace({ kind: 'ble', device, ota, onDisconnect, version: ota.firmwareVersion });
  } catch (error) {
    ota?.disconnect();
    const cancelled = !device && error.name === 'NotFoundError';
    message('notice', cancelled ? '尚未選擇裝置。' : error.message, cancelled ? 'info' : 'error');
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
  current.settingsOperation = 'saving';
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
    const saved = acknowledged ? await current.configuration.readSettings() : before;
    if (changes.some(([id, value]) => saved.get(id) !== value)) {
      throw new Error('裝置讀回的參數與這次儲存不一致。');
    }
    if (session !== current) return;
    setParameterValues(current, saved);
    message('settings-status', acknowledged ? '設定已儲存。' : '設定已同步。', 'success');
  } catch (error) {
    if (session !== current) return;
    const savedBeforeDisconnect = acknowledged && !current.ota.connected;
    message('settings-status', savedBeforeDisconnect ? '裝置已確認儲存。重新連線後可讀取設定。' : error.message,
      savedBeforeDisconnect ? 'success' : 'error');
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
      result = await flashBpxUsb(image, {
        signal, onStage: reportStage, onProgress,
        onDevice(device) { current.usbDevice = device; current.version = device.version; render(); },
      });
    } else {
      const { version } = await firmware;
      selected.version = version;
      render();
      if (current.version && version && compareBpxVersions(version, current.version) < 0 &&
          !window.confirm(`確定從 ${current.version} 降級到 ${version}？舊版韌體可能需要重新設定裝置。`)) {
        message('progress-text', '已取消更新。');
        return;
      }
      await current.ota.update(await image, { signal, onStage: reportStage, onProgress });
    }
    ui['update-progress'].value = 100;
    current.finished = true;
    message('progress-text', usb
      ? (result.restarted ? '燒錄已校驗，裝置已重新啟動。' : '燒錄已校驗。請重新啟動裝置。')
      : '裝置已確認更新，稍後會重新啟動。', 'success');
  } catch (error) {
    const cancelled = error.name === 'AbortError' || error.name === 'NotFoundError';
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
ui['flash-firmware'].addEventListener('click', installLatestFirmware);
ui['cancel-flash'].addEventListener('click', () => {
  if (factoryFlash && !writeStarted(factoryFlash.stage)) factoryFlash.controller.abort();
});
ui['back-to-connect'].addEventListener('click', () => {
  if (!session || update || session.settingsOperation === 'saving') return;
  const current = session;
  session = undefined;
  if (!loadingLatest) {
    listRequest?.abort();
    listRequest = undefined;
  }
  if (current.device) current.device.removeEventListener('gattserverdisconnected', current.onDisconnect);
  current.ota?.disconnect();
  message('notice', '');
  render();
  ui[`connect-${current.kind}`].focus();
});
for (const button of viewButtons) button.addEventListener('click', () => {
  if (session?.kind !== 'ble' || update) return;
  session.view = button.dataset.bpxView;
  if (session.view === 'settings' && !session.parameters && !session.settingsOperation &&
      !session.finished && session.ota.connected) {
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

if (!usbReady && !bleReady) message('notice', UNSUPPORTED_BROWSER_NOTICE, 'warning');
if (usbReady) void prepareLatestFirmware();
else render();
