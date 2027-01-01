// Writing firmware to radios over a serial port, and setting them up on their console. Runs on an edge
// and in a browser: what differs is the port.
export { CONSOLE_TIMES, joinWifi } from "./console";
export { writeEsp32, type Md5, type WriteHooks } from "./esp32";
export { openSoon, type FlashDevice, type FlashPort, type FlashPorts } from "./port";
