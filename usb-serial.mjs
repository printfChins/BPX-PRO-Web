export const ESPRESSIF_VID = 0x303a;
export const USB_SERIAL_JTAG_PID = 0x1001;

// The ESP32-C3 Serial/JTAG descriptor has CDC control/data interfaces 0/1 and a JTAG interface 2.
class UsbSerialPort extends EventTarget {
  #device;
  #usb;
  #control;
  #closing;
  #dtr = false;
  #rts = false;

  readable = null;
  writable = null;

  constructor(usb, device) {
    super();
    this.#usb = usb;
    this.#device = device;
  }

  #onDisconnect = event => {
    if (event.device !== this.#device) return;
    void this.close().catch(() => {});
    this.dispatchEvent(new Event('disconnect'));
  };

  getInfo() {
    return { usbVendorId: this.#device.vendorId, usbProductId: this.#device.productId };
  }

  async open({ baudRate }) {
    await this.#closing;
    if (this.#device.opened) throw new Error('USB 裝置已開啟。');
    try {
      await this.#device.open();
      if (!this.#device.configuration) await this.#device.selectConfiguration(1);
      const { interfaces } = this.#device.configuration;
      const control = interfaces.find(({ interfaceNumber }) => interfaceNumber === 0);
      const data = interfaces.find(({ interfaceNumber }) => interfaceNumber === 1);
      const input = data?.alternate.endpoints.find(endpoint => endpoint.type === 'bulk' && endpoint.direction === 'in');
      const output = data?.alternate.endpoints.find(endpoint => endpoint.type === 'bulk' && endpoint.direction === 'out');
      if (control?.alternate.interfaceClass !== 0x02 || control.alternate.interfaceSubclass !== 0x02 ||
          data?.alternate.interfaceClass !== 0x0a || !input || !output) {
        throw new Error('找不到 ESP32-C3 的 USB 序列介面。');
      }

      await this.#device.claimInterface(control.interfaceNumber);
      await this.#device.claimInterface(data.interfaceNumber);
      this.#control = control.interfaceNumber;
      await this.setBaudRate(baudRate);
      await this.setSignals({ dataTerminalReady: false, requestToSend: false });
      this.#createStreams(input, output);
      this.#usb.addEventListener('disconnect', this.#onDisconnect);
    } catch (error) {
      await this.close().catch(() => {});
      throw new Error(`無法開啟 USB 序列介面。${error.message}`, { cause: error });
    }
  }

  async #controlOut(request, value, data) {
    if (this.#control === undefined) throw new Error('USB 序列介面尚未開啟。');
    const result = await this.#device.controlTransferOut({
      requestType: 'class', recipient: 'interface', request, value, index: this.#control,
    }, data);
    if (result.status !== 'ok' || result.bytesWritten !== (data?.byteLength ?? 0)) {
      throw new Error('USB 序列控制指令失敗。');
    }
  }

  async setBaudRate(baudRate) {
    // CDC SET_LINE_CODING with eight data bits, no parity and one stop bit.
    const lineCoding = new Uint8Array(7);
    new DataView(lineCoding.buffer).setUint32(0, baudRate, true);
    lineCoding[6] = 8;
    await this.#controlOut(0x20, 0, lineCoding);
  }

  async setSignals({ dataTerminalReady = this.#dtr, requestToSend = this.#rts }) {
    // CDC SET_CONTROL_LINE_STATE. These flags also enter and exit ROM download mode.
    await this.#controlOut(0x22, Number(dataTerminalReady) | (Number(requestToSend) << 1));
    this.#dtr = dataTerminalReady;
    this.#rts = requestToSend;
  }

  #createStreams(input, output) {
    let cancelled = false;
    this.readable = new ReadableStream({
      pull: async controller => {
        while (!cancelled && this.#device.opened) {
          // A full-size packet may be followed by a pause without a terminating ZLP.
          const result = await this.#device.transferIn(input.endpointNumber, input.packetSize);
          if (cancelled) return;
          if (result.status !== 'ok') throw new Error('USB 序列資料讀取失敗。');
          const data = result.data;
          if (data?.byteLength) {
            controller.enqueue(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            return;
          }
        }
        if (!cancelled) controller.close();
      },
      cancel: () => { cancelled = true; },
    }, { highWaterMark: 0 });
    this.writable = new WritableStream({
      write: async data => {
        const result = await this.#device.transferOut(output.endpointNumber, data);
        if (result.status !== 'ok' || result.bytesWritten !== data.byteLength) {
          throw new Error('USB 序列資料寫入失敗。');
        }
      },
    });
  }

  async close() {
    this.#usb.removeEventListener('disconnect', this.#onDisconnect);
    this.#control = undefined;
    this.readable = null;
    this.writable = null;
    // Closing the USB device releases its claimed interfaces and pending transfers.
    if (this.#closing) return this.#closing;
    if (!this.#device.opened) return;
    this.#closing = this.#device.close();
    try {
      await this.#closing;
    } finally {
      this.#closing = undefined;
    }
  }
}

const isAndroid = environment => environment?.userAgentData?.platform === 'Android' ||
  /Android/i.test(environment?.userAgent ?? '');

function transportFor(environment) {
  if (globalThis.isSecureContext === false) return null;
  const serial = typeof environment?.serial?.requestPort === 'function';
  const usb = typeof environment?.usb?.requestDevice === 'function';
  if (usb && (isAndroid(environment) || !serial)) return 'usb';
  return serial ? 'serial' : null;
}

export function usbSupported(environment = globalThis.navigator) {
  return transportFor(environment) !== null;
}

export async function requestUsbPort(environment = globalThis.navigator) {
  const transport = transportFor(environment);
  if (transport === 'serial') {
    return isAndroid(environment)
      ? environment.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID, usbProductId: USB_SERIAL_JTAG_PID }] })
      : environment.serial.requestPort();
  }
  if (transport === 'usb') {
    const usb = environment.usb;
    const device = await usb.requestDevice({ filters: [{ vendorId: ESPRESSIF_VID, productId: USB_SERIAL_JTAG_PID }] });
    return new UsbSerialPort(usb, device);
  }
  throw new Error('此瀏覽器無法使用 USB 序列連線，請使用支援的瀏覽器並從 HTTPS 或 localhost 開啟。');
}
