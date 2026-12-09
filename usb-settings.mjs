import { isSettingsReply, SettingsClient, USB_SETTINGS } from './settings.mjs';

const replyPattern = /^BPX1<([0-9a-f]{40})\r?$/i;
const textEncoder = new TextEncoder();
const controlPacket = command => Uint8Array.of(0xc1, 1, command, crypto.getRandomValues(new Uint8Array(1))[0], 0, 0, 0, 0);

export async function connectUsbConfiguration(port, { probeTimeout = 900, probeAttempts = 3, onDisconnect = () => {} } = {}) {
  await port.open({ baudRate: 115200 });
  let reader, writer;
  try {
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
  } catch (error) {
    reader?.releaseLock();
    await port.close().catch(() => {});
    throw error;
  }

  let pending;
  let closed;
  let readError;
  let identified = false;
  let line = '';
  const decoder = new TextDecoder();

  function settle(value, error) {
    if (!pending) return;
    const { resolve, reject, timer } = pending;
    pending = undefined;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(value);
  }

  const readLoop = (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const lines = (line + decoder.decode(chunk.value, { stream: true })).split('\n');
        line = lines.pop().slice(-256);
        for (const received of lines) {
          const match = replyPattern.exec(received);
          if (!match || !pending) continue;
          const bytes = Uint8Array.from(match[1].match(/../g), pair => Number.parseInt(pair, 16));
          const response = new DataView(bytes.buffer);
          if (isSettingsReply(response, pending.packet, pending.saving)) settle(response);
        }
      }
      readError = new Error('USB 已中斷，請重新連線。');
    } catch (error) {
      readError = error;
    }
    settle(null, readError);
    if (identified && !closed) onDisconnect();
  })();

  function exchange(packet, saving = false, timeout = saving ? 5500 : 1600) {
    if (readError) return Promise.reject(readError);
    if (closed || pending) return Promise.reject(new Error('USB 設定連線忙碌。'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(null, new DOMException('等待 USB 設定回覆逾時。', 'TimeoutError')), timeout);
      pending = { packet, saving, timer, resolve, reject };
      const hex = [...packet].map(byte => byte.toString(16).padStart(2, '0')).join('');
      writer.write(textEncoder.encode(`\nBPX1>${hex}\n`)).catch(error => {
        if (pending?.packet === packet) settle(null, error);
      });
    });
  }

  function disconnect(release = true) {
    if (!closed) {
      // Notify a running app before releasing the browser's exclusive hold on the port.
      const releaseRequest = release && !pending && !readError ?
        exchange(controlPacket(USB_SETTINGS.release), false, 250).catch(() => {}) : undefined;
      closed = (async () => {
        await releaseRequest;
        settle(null, new Error('USB 已中斷，請重新連線。'));
        // Cancel the outstanding read before closing a native Web Serial port.
        await reader.cancel().catch(() => {});
        await readLoop;
        reader.releaseLock();
        writer.releaseLock();
        await port.close();
      })();
    }
    return closed;
  }

  async function identify() {
    // The controller enumerates before the app starts serving settings during boot.
    for (let attempt = 1; ; attempt++) {
      try {
        return await exchange(controlPacket(USB_SETTINGS.identify), false, probeTimeout);
      } catch (error) {
        if (error.name !== 'TimeoutError' || attempt >= probeAttempts) throw error;
      }
    }
  }

  try {
    const reply = await identify();
    const version = decoder.decode(new Uint8Array(reply.buffer, reply.byteOffset + 6, 14)).split('\0')[0];
    if (reply.getUint8(4) !== 0 || !/^V\d+\.\d+\.\d+$/.test(version)) {
      throw new Error('USB 裝置未回報相容的 BPX PRO 韌體版本。');
    }
    if (readError) throw readError;
    identified = true;
    return { version, configuration: new SettingsClient(exchange), disconnect };
  } catch (error) {
    await disconnect(false);
    if (error.name === 'TimeoutError') return null;
    throw error;
  }
}
