// The boards a browser can install the Atalaya edge firmware on. A new one is an entry here and a line
// in the firmware's scripts/atalaya-variants.txt; it is offered once a release has its files.
export interface FlashBoard {
  id: string;
  label: string;
  /** Which of the boards with this name. */
  note: string;
  /** The start of its files' names in a release. */
  variant: string;
  /** As esptool names it. */
  chip: string;
  flashMB: number;
  /** What the browser's list of ports is narrowed to. Many boards share these: they prove nothing. */
  usb: readonly { usbVendorId: number; usbProductId?: number }[];
  /** How to get it into its update mode by hand. */
  bootHint: string;
}

export const FLASH_BOARDS: readonly FlashBoard[] = [
  {
    id: "heltec-v4",
    label: "Heltec V4",
    note: "V4 and V4.3 with the OLED screen",
    variant: "heltec_v4_companion_observer_mqtt",
    chip: "ESP32-S3",
    flashMB: 16,
    usb: [{ usbVendorId: 0x303a, usbProductId: 0x1001 }],
    bootHint: "Hold its BOOT button while you plug it in, then try again.",
  },
];
