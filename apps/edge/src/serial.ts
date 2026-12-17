import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { SerialPort } from "serialport";

export interface SerialDevice {
  path: string;
  byId?: string;
  manufacturer?: string;
  product?: string;
  serialNumber?: string;
  vendorId?: string;
  productId?: string;
}

const USB_TTY = /^tty(USB|ACM)\d+$/;

async function readAttr(dir: string, name: string): Promise<string | undefined> {
  try {
    return (await readFile(join(dir, name), "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Walks up from the tty's sysfs device to the USB device that carries idVendor/idProduct. */
async function usbInfo(tty: string): Promise<Omit<SerialDevice, "path" | "byId">> {
  let dir: string;
  try {
    dir = await realpath(`/sys/class/tty/${tty}/device`);
  } catch {
    return {};
  }
  for (let i = 0; i < 5 && dir !== "/"; i++, dir = dirname(dir)) {
    const vendorId = await readAttr(dir, "idVendor");
    if (vendorId) {
      return {
        vendorId,
        productId: await readAttr(dir, "idProduct"),
        manufacturer: await readAttr(dir, "manufacturer"),
        product: await readAttr(dir, "product"),
        serialNumber: await readAttr(dir, "serial"),
      };
    }
  }
  return {};
}

/** Stable /dev/serial/by-id names, keyed by the device they point to. */
async function byIdLinks(): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  try {
    for (const name of await readdir("/dev/serial/by-id")) {
      const link = join("/dev/serial/by-id", name);
      links.set(await realpath(link), link);
    }
  } catch {
    // No udev in the container or no devices: by-id names are optional.
  }
  return links;
}

/**
 * USB serial devices visible to this container, reported to the server as the edge inventory.
 * On Linux this reads /dev and sysfs directly, which works in containers without udev.
 */
export async function listSerialDevices(): Promise<SerialDevice[]> {
  if (process.platform !== "linux") {
    const ports = await SerialPort.list();
    return ports
      .filter((p) => p.vendorId || /cu\.usb/.test(p.path))
      .map(({ path, manufacturer, serialNumber, vendorId, productId }) => ({
        path,
        manufacturer,
        serialNumber,
        vendorId,
        productId,
      }));
  }
  const [entries, links] = await Promise.all([readdir("/dev"), byIdLinks()]);
  const ttys = entries.filter((e) => USB_TTY.test(e)).sort();
  return Promise.all(
    ttys.map(async (tty) => {
      const path = `/dev/${tty}`;
      const byId = links.get(path);
      return { path, ...(byId ? { byId } : {}), ...(await usbInfo(basename(path))) };
    }),
  );
}
