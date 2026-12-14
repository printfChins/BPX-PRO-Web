import { DEVICE_NAME, OTA_SERVICE, OtaClient } from './ota.mjs';
import {
  connectUsbDevice, eraseUsbFirmware, installUsbFirmware, loadUsbImages, loadUsbManifest, requestUsbPort,
  USB_SERIAL_JTAG_NAME, usbSupported,
} from './usb.mjs?v=20261214-usb-erase';
import { connectUsbConfiguration } from './usb-settings.mjs';
import { firmwareUpdateState, loadReleaseApplication } from './release.mjs';
import { PARAMETERS, SETTINGS_SERVICE, SettingsClient } from './settings.mjs';
import { PALETTE_COLORS, PALETTE_SCHEMA } from './palette.mjs';
import { createPaletteEditor } from './palette-editor.mjs';
import { TFT_PREVIEW_FRAMES } from './tft-preview-frames.mjs';

const ui = Object.fromEntries([
  'connect-ble', 'connect-usb', 'connection-status', 'device-name', 'device-transport',
  'device-version', 'latest-version', 'firmware-message', 'update-firmware', 'cancel-update',
  'update-progress', 'progress-text', 'progress-region', 'notice', 'tft-preview', 'palette-fields',
  'palette-form', 'palette-save', 'palette-defaults', 'palette-status', 'settings-form',
  'settings-status', 'settings-save', 'settings-fields',
  'device-picker', 'device-workspace', 'hub-views', 'back-to-connect', 'retry-usb', 'inspect-usb-firmware',
  'preview-scene', 'palette-download', 'palette-upload', 'palette-import',
  'flash-firmware', 'erase-firmware', 'erase-confirmation', 'confirm-erase', 'cancel-flash',
  'flash-progress', 'flash-progress-region', 'flash-status',
].map(id => [id, document.getElementById(id)]));
const bluetoothReady = isSecureContext && typeof navigator.bluetooth?.requestDevice === 'function';
const usbReady = isSecureContext && usbSupported();
const legacyVersionLabel = '舊版（未回報版本）';
const connectionLabels = {
  idle: '尚未連線', connecting: '正在連線…', connected: '已連線',
  waiting: '等待裝置開機', download: '下載模式',
};
const panels = [...document.querySelectorAll('[data-panel]')];
const preventExit = event => { event.preventDefault(); event.returnValue = true; };
const canDisconnect = () => !busy || (busy.kind === 'connecting' && isConnected(connection));

let connection;
let busy;
let progressStage;
let progressPercent = 0;
let updateAbort;

function message(id, text, tone = 'info') {
  ui[id].textContent = text;
  ui[id].dataset.tone = tone;
}

function makeSettingField(parameter) {
  const row = document.createElement('label');
  row.className = 'setting-row';
  const name = document.createElement('span');
  name.className = 'setting-label';
  name.textContent = parameter.label;
  const control = document.createElement('span');
  control.className = 'setting-control';
  const input = document.createElement('input');
  input.type = 'number';
  input.min = parameter.min;
  input.max = parameter.max;
  input.step = parameter.step;
  input.required = true;
  input.addEventListener('input', render);
  control.append(input);
  if (parameter.unit) {
    const unit = document.createElement('span');
    unit.className = 'setting-unit';
    unit.textContent = parameter.unit;
    control.append(unit);
  }
  row.append(name, control);
  ui['settings-fields'].append(row);
  return input;
}

const settingsInputs = new Map(PARAMETERS.map(parameter => [parameter.id, makeSettingField(parameter)]));
const palette = createPaletteEditor(ui['tft-preview'], ui['palette-fields'], render);

function selectPanel(panel) {
  for (const button of panels) {
    const selected = button.dataset.panel === panel;
    button.setAttribute('aria-pressed', String(selected));
    document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
  }
}

function isConnected(current) {
  return Boolean(current?.ready && !current.detached &&
    (current.usb || current.ota?.connected));
}

function availableUpdate(current) {
  return isConnected(current) && current.releaseState === 'available' && !current.finished;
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
  const flashing = busy?.kind === 'flashing';
  ui['flash-firmware'].disabled = !usbReady || Boolean(busy);
  ui['flash-firmware'].dataset.working = String(flashing && !busy.eraseOnly);
  ui['erase-firmware'].disabled = ui['flash-firmware'].disabled;
  ui['erase-firmware'].dataset.working = String(flashing && busy.eraseOnly);
  ui['cancel-flash'].hidden = !flashing ||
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
  ui['palette-download'].disabled = Boolean(busy) || !palette.valid();
  ui['palette-upload'].disabled = Boolean(busy);
  palette.setBusy(Boolean(busy));

  for (const [id, input] of settingsInputs) {
    input.disabled = !configurable || !current.parameters?.has(id) || Boolean(busy);
  }
  ui['settings-save'].disabled = !configurable || Boolean(busy) || parameterChanges(current).length === 0;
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
}

async function closeConnection(current, keepSummary = false) {
  if (connection === current && !keepSummary) connection = undefined;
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

async function syncPalette(current) {
  const colors = await current.configuration.readPalette(PALETTE_COLORS.length, PALETTE_SCHEMA);
  const overrides = colors ? await current.configuration.readPaletteOverrides(TFT_PREVIEW_FRAMES.length) : null;
  if (connection === current && !current.detached) {
    current.paletteAvailable = Boolean(colors);
    if (colors) palette.load(colors, overrides);
  }
  return colors;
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
  selectPanel('device');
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
    await Promise.all([checkRelease(current), ...(kind === 'ble' || current.configuration ? [readConfiguration(current)] : [])]);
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

async function runFirmwareOperation(eraseOnly = false) {
  if (!usbReady || busy) return;
  const action = eraseOnly ? '擦除' : '燒錄';
  const run = eraseOnly ? eraseUsbFirmware : installUsbFirmware;
  const flashAbort = new AbortController();
  const operation = { kind: 'flashing', stage: 'searching', flashAbort, eraseOnly };
  busy = operation;
  const progress = ui['flash-progress'];
  const progressRegion = ui['flash-progress-region'];
  progress.value = 0;
  progress.setAttribute('aria-label', `${action}進度`);
  progressRegion.hidden = true;
  message('notice', '');
  message('flash-status', `正在尋找 ${USB_SERIAL_JTAG_NAME}…`);
  render();

  try {
    const result = await run({
      signal: flashAbort.signal,
      onStage(stage) {
        operation.stage = stage;
        const descriptions = {
          permission: `請在瀏覽器清單選擇 ${USB_SERIAL_JTAG_NAME} 並允許存取。`,
          connecting: '已找到裝置，正在進入下載模式…',
          checking: eraseOnly ? '正在讀取工廠 QC 狀態…' : '正在確認裝置型號與工廠 QC 狀態…',
          waiting: 'USB 已斷線，正在等待裝置重新連線…',
          preparing: eraseOnly ? '正在準備擦除 Flash…' : '正在下載並校驗韌體…',
          writing: eraseOnly ? '正在擦除整顆 Flash…' : '正在擦除 Flash 並燒錄韌體…',
          restarting: eraseOnly ? '擦除完成，正在結束下載模式…' : '韌體已校驗，正在重新啟動裝置…',
        };
        if (stage === 'writing') {
          if (eraseOnly) progress.removeAttribute('value');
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
        message('flash-status', `${eraseOnly ? '正在寫回工廠 QC' : '正在寫入韌體'}… ${percent}%`);
      },
    });
    progress.value = 100;
    const qc = result.qcPreserved ? ' 已保留完成的工廠 QC。' : '';
    const restart = result.restarted ? '' : ' 請重新啟動裝置。';
    message('flash-status', eraseOnly ? `已擦除裝置韌體。${qc} 請用「燒入韌體」重灌。` :
      `已燒入 ${result.version}。${qc}${restart}`, 'success');
  } catch (error) {
    progressRegion.hidden = true;
    if (flashAbort.signal.aborted || (error.name === 'NotFoundError' && operation.stage === 'permission')) {
      message('flash-status', `已取消${action}。`);
    } else {
      const detail = !eraseOnly && error.name === 'TimeoutError' ? '載入韌體逾時，請確認網路連線後重試。' : error.message;
      const retry = operation.stage === 'writing' ? ' 請接回同一台裝置，並使用同一個瀏覽器重試。' : '';
      message('flash-status', `${action}失敗。 ${detail}${retry}`, 'error');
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
    if (editingPalette) await current.configuration.savePalette(changes, sceneChanges);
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
ui['flash-firmware'].addEventListener('click', () => runFirmwareOperation());
ui['erase-firmware'].addEventListener('click', () => ui['erase-confirmation'].showModal());
ui['confirm-erase'].addEventListener('click', () => {
  ui['erase-confirmation'].close();
  void runFirmwareOperation(true);
});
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
  message('palette-status', '預設色票已載入預覽，可儲存到裝置。');
  render();
});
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
    message('palette-status', '已匯入配色到預覽。確認後可儲存到裝置。', 'success');
  } catch (error) {
    if (connection === current) message('palette-status', error.message, 'error');
  }
});
ui['palette-form'].addEventListener('submit', event => { event.preventDefault(); saveConfiguration('palette'); });
ui['settings-form'].addEventListener('submit', event => { event.preventDefault(); saveConfiguration('settings'); });

if (!isSecureContext) message('notice', '請使用 HTTPS 或 localhost 開啟裝置中心。', 'warning');
else if (!bluetoothReady || !usbReady) {
  const unavailable = [!bluetoothReady && '藍牙', !usbReady && 'USB 有線'].filter(Boolean).join('與');
  message('notice', `目前的瀏覽器無法使用${unavailable}連線。可使用桌面 Chrome、Edge 或支援 USB 的 Android Chrome。`, 'warning');
}
render();
