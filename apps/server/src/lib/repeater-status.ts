/** Repeater statuses in the owner's words, with the badge tone the design uses. */
export const repeaterStatus: Record<
  string,
  { label: string; variant: "default" | "primary" | "success" | "warning" | "destructive"; pulse?: boolean }
> = {
  pending: { label: "Pending", variant: "primary", pulse: true },
  untrusted: { label: "Needs login", variant: "warning" },
  unsupported: { label: "Firmware too old", variant: "destructive" },
  reading: { label: "Reading settings", variant: "primary", pulse: true },
  ready: { label: "Ready", variant: "success" },
  partial: { label: "Partly read", variant: "warning" },
  read_failed: { label: "Read failed", variant: "destructive" },
};

export const statusOf = (status: string) =>
  repeaterStatus[status] ?? { label: status, variant: "default" as const };

export const textTone = {
  default: "text-muted-foreground",
  primary: "text-primary-strong",
  success: "text-success-fg",
  warning: "text-warning-fg",
  destructive: "text-destructive-fg",
} as const;
