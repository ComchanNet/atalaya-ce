// Writing firmware to radios over a serial port, and setting them up on their console. Runs on an edge
// and in a browser: what differs is the port.
export { CONSOLE_TIMES, joinWifi } from "./console";
export {
  readDevice,
  readLinkStatus,
  setupLines,
  setUpDevice,
  type DeviceEdge,
  type DeviceNow,
  type DeviceSettings,
  type SetupLine,
  type SetupStep,
} from "./device-setup";
export { FlashError, PortInUse, type FlashErrorCode } from "./error";
export { eraseAndWrite, readChip, writeEsp32, type ChipInfo, type Md5, type WriteHooks } from "./esp32";
export { openSoon, type FlashDevice, type FlashPort, type FlashPorts } from "./port";
