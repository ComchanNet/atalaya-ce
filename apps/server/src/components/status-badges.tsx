import { Badge } from "@/components/ui/badge";

export function EdgeStatusBadge({
  online,
  revoked,
  everSeen,
}: {
  online: boolean;
  revoked: boolean;
  everSeen: boolean;
}) {
  if (revoked) return <Badge variant="destructive">Revoked</Badge>;
  if (online) return <Badge variant="success">Online</Badge>;
  return <Badge>{everSeen ? "Offline" : "Never connected"}</Badge>;
}

const radioStatus: Record<
  string,
  { label: string; variant: "default" | "primary" | "success" | "warning" | "destructive" }
> = {
  draft: { label: "Not tested", variant: "default" },
  testing: { label: "Testing…", variant: "primary" },
  test_failed: { label: "Test failed", variant: "destructive" },
  tested: { label: "Tested: confirm it", variant: "warning" },
  active: { label: "Active", variant: "success" },
  error: { label: "Error", variant: "destructive" },
  disabled: { label: "Disabled", variant: "default" },
};

export function RadioStatusBadge({ status }: { status: string }) {
  const s = radioStatus[status] ?? { label: status, variant: "default" as const };
  return <Badge variant={s.variant}>{s.label}</Badge>;
}

export function LinkBadge({ state }: { state: string }) {
  const variant =
    state === "connected"
      ? "success"
      : state === "error"
        ? "destructive"
        : state === "connecting"
          ? "primary"
          : "default";
  const label =
    { connected: "Connected", connecting: "Connecting…", disconnected: "Disconnected", error: "Link error" }[
      state
    ] ?? state;
  return <Badge variant={variant}>{label}</Badge>;
}

export function CommandStatusBadge({ status }: { status: string }) {
  const variant =
    status === "succeeded"
      ? "success"
      : ["failed", "timeout"].includes(status)
        ? "destructive"
        : status === "cancelled"
          ? "default"
          : "primary";
  return <Badge variant={variant}>{status}</Badge>;
}
