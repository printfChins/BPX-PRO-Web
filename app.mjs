import { DEVICE_NAME, OTA_SERVICE, SLOT_SIZE, OtaClient, inspectFirmware } from './ota.mjs';

const bundledName = 'BRD_BPX_PRO_IDF.bin';
const browserReady = window.isSecureContext && typeof navigator.bluetooth?.requestDevice === 'function';
const controls = Object.fromEntries([
  'connect', 'disconnect', 'connection', 'device-detail', 'bundled', 'choose-file', 'file',
  'file-detail', 'percent', 'progress', 'feedback', 'bytes', 'update', 'cancel',
].map(id => [id, document.getElementById(id)]));
const number = new Intl.NumberFormat('zh-TW');
let device;
let client;
let deviceInfo;
let firmware;
let connecting = false;
let loading = false;
let transfer;
let stage = 'idle';

function feedback(message, tone = 'info') {
  controls.feedback.textContent = message;
  controls.feedback.dataset.tone = tone;
}

function progress(offset, total = 0, complete = false) {
  const percent = complete ? 100 : total ? Math.min(99, Math.floor(offset * 100 / total)) : 0;
  controls.progress.value = percent;
  controls.percent.textContent = `${percent}%`;
  controls.bytes.hidden = !total;
  controls.bytes.textContent = total ? `${number.format(offset)} / ${number.format(total)} bytes` : '';
}

function selectionFeedback() {
  if (!client?.connected) feedback('已選擇韌體，請連線裝置。');
  else if (!firmware) feedback('裝置已連線，請選擇韌體檔案。');
  else if (firmware.image.length > deviceInfo.capacity) feedback('韌體超出裝置的可用更新空間。', 'error');
  else if (!deviceInfo.powerOkay || !deviceInfo.ready) feedback('請先確認裝置電量和量測狀態，再重新檢查。');
  else feedback('韌體已就緒，可以開始更新。');
}

function render() {
  const connected = Boolean(client?.connected && deviceInfo);
  const locked = Boolean(transfer || (stage === 'complete' && connected));
  controls.connection.textContent = connected ? '已連線' : connecting ? '連線中' : '尚未連線';
  controls.connection.dataset.connected = connected;
  if (connected) {
    const details = [device.name || DEVICE_NAME];
    if (deviceInfo.charging) details.push('充電中');
    if (!deviceInfo.powerOkay) details.push('電量不足');
    else if (!deviceInfo.ready) details.push('等待裝置空閒');
    else details.push('可用更新空間 ' + number.format(deviceInfo.capacity / 1024) + ' KiB');
    controls['device-detail'].textContent = details.join(' · ');
  } else {
    controls['device-detail'].textContent = browserReady
      ? '在裝置上開啟 BLE CONNECT，再從藍牙清單選擇裝置。'
      : '本頁需要支援 Web Bluetooth 的瀏覽器，以及 HTTPS 或 localhost。';
  }
  controls.connect.hidden = connected;
  controls.connect.disabled = !browserReady || connecting || locked;
  controls.disconnect.hidden = !connected;
  controls.disconnect.disabled = locked;
  controls.bundled.disabled = loading || locked;
  controls['choose-file'].disabled = loading || locked;
  controls['file-detail'].textContent = loading ? '正在檢查韌體檔案…' : firmware
    ? `${firmware.name} · ${number.format(Math.ceil(firmware.image.length / 1024))} KiB · 版本 ${firmware.version}`
    : '尚未選擇韌體';
  controls.update.disabled = !connected || !firmware || loading || locked ||
    firmware.image.length > deviceInfo.capacity;
  controls.update.textContent = transfer ? '更新中…' : connected && (!deviceInfo.powerOkay || !deviceInfo.ready)
    ? '重新檢查並更新' : '開始更新';
  controls.cancel.hidden = !transfer || stage === 'verifying';
  controls.cancel.disabled = Boolean(transfer?.signal.aborted);
}

function releaseDevice() {
  const previous = device;
  device = client = deviceInfo = undefined;
  if (previous) {
    previous.removeEventListener('gattserverdisconnected', disconnectEvent);
    if (previous.gatt.connected) previous.gatt.disconnect();
  }
}

function disconnectEvent() {
  releaseDevice();
  if (!transfer && stage !== 'complete') feedback('藍牙已斷線，請重新開啟 BLE CONNECT。', 'error');
  render();
}

controls.connect.addEventListener('click', async () => {
  connecting = true;
  render();
  let selected;
  try {
    selected = await navigator.bluetooth.requestDevice({
      filters: [{ name: DEVICE_NAME }],
      optionalServices: [OTA_SERVICE],
    });
    device = selected;
    device.addEventListener('gattserverdisconnected', disconnectEvent);
    const connectedClient = await OtaClient.connect(selected);
    const info = await connectedClient.info();
    if (device !== selected || !connectedClient.connected) throw new Error('藍牙連線已中斷。');
    client = connectedClient;
    deviceInfo = info;
    stage = 'idle';
    progress(0);
    selectionFeedback();
  } catch (error) {
    releaseDevice();
    if (error.name === 'NotFoundError') {
      feedback(selected ? '裝置未提供 OTA 服務。' : '未選擇裝置。請先在板子開啟 BLE CONNECT。', 'error');
    } else {
      feedback(`連線失敗。${error.message}`, 'error');
    }
  } finally {
    connecting = false;
    render();
  }
});

controls.disconnect.addEventListener('click', () => {
  releaseDevice();
  feedback('藍牙已中斷連線。');
  render();
});

async function loadFirmware(name, read) {
  if (loading || transfer) return;
  loading = true;
  firmware = undefined;
  stage = 'idle';
  progress(0);
  render();
  try {
    const image = new Uint8Array(await read());
    const { version } = inspectFirmware(image);
    firmware = { name, image, version };
    selectionFeedback();
  } catch (error) {
    feedback(error.message, 'error');
  } finally {
    loading = false;
    render();
  }
}

controls.bundled.addEventListener('click', () => loadFirmware(bundledName, async () => {
  const response = await fetch(`./firmware/${bundledName}`, { cache: 'no-cache' });
  if (!response.ok) throw new Error('無法下載內附韌體，請重試或選擇本機 .bin。');
  return response.arrayBuffer();
}));

controls['choose-file'].addEventListener('click', () => controls.file.click());
controls.file.addEventListener('change', () => {
  const file = controls.file.files[0];
  controls.file.value = '';
  if (!file) return;
  loadFirmware(file.name, () => {
    if (!file.name.toLowerCase().endsWith('.bin')) throw new Error('請選擇副檔名為 .bin 的韌體。');
    if (file.size > SLOT_SIZE) throw new Error('韌體超過 1,984 KiB 的 OTA 分區容量。');
    return file.arrayBuffer();
  });
});

const preventExit = event => { event.preventDefault(); event.returnValue = true; };

controls.update.addEventListener('click', async () => {
  if (transfer || !client?.connected || !firmware) return;
  const { image } = firmware;
  transfer = new AbortController();
  stage = 'preparing';
  progress(0, image.length);
  feedback('正在檢查裝置狀態並準備更新…');
  window.addEventListener('beforeunload', preventExit);
  render();
  try {
    await client.update(image, {
      signal: transfer.signal,
      onInfo: info => {
        deviceInfo = info;
        render();
      },
      onProgress: progress,
      onStage: next => {
        stage = next;
        feedback(next === 'verifying' ? '傳輸完成，裝置正在驗證韌體…' : '正在傳送韌體…');
        render();
      },
    });
    stage = 'complete';
    progress(image.length, image.length, true);
    feedback('韌體已驗證並寫入，裝置即將重新啟動。', 'success');
  } catch (error) {
    stage = 'idle';
    if (error.name === 'AbortError') {
      progress(0);
      feedback('已取消更新，裝置保留原有韌體。');
    } else {
      feedback(error.message, 'error');
    }
  } finally {
    transfer = undefined;
    window.removeEventListener('beforeunload', preventExit);
    render();
  }
});

controls.cancel.addEventListener('click', () => {
  transfer?.abort();
  feedback('正在取消更新…');
  render();
});

render();
