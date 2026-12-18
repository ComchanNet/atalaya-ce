import { Badge } from "@/components/ui/badge";
import { statusOf } from "@/lib/repeater-status";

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
  { label: string; variant: "default" | "primary" | "success" | "warning" | "destructive"; pulse?: boolean }
> = {
  draft: { label: "Not tested", variant: "default" },
  testing: { label: "Testing", variant: "primary", pulse: true },
  test_failed: { label: "Test failed", variant: "destructive" },
  tested: { label: "Tested · confirm it", variant: "warning" },
  active: { label: "Active", variant: "success" },
  error: { label: "Error", variant: "destructive" },
  disabled: { label: "Disabled", variant: "default" },
};

export function RadioStatusBadge({ status }: { status: string }) {
  const s = radioStatus[status] ?? { label: status, variant: "default" as const };
  return (
    <Badge variant={s.variant} pulse={s.pulse}>
      {s.label}
    </Badge>
  );
}

export function LinkBadge({ state }: { state: string }) {
  if (state === "connected") return <Badge variant="success">Connected</Badge>;
  if (state === "connecting")
    return (
      <Badge variant="warning" pulse>
        Connecting
      </Badge>
    );
  if (state === "error") return <Badge variant="destructive">Link error</Badge>;
  return <Badge>Disconnected</Badge>;
}

/** Command states in the design's words: OK, Waiting, No reply. */
export function CommandStatusBadge({ status }: { status: string }) {
  if (status === "succeeded") return <Badge variant="success">OK</Badge>;
  if (status === "timeout") return <Badge variant="destructive">No reply</Badge>;
  if (status === "failed") return <Badge variant="destructive">Failed</Badge>;
  if (status === "cancelled") return <Badge>Cancelled</Badge>;
  return (
    <Badge variant="primary" pulse>
      Waiting
    </Badge>
  );
}

export function RepeaterStatusBadge({ status }: { status: string }) {
  const s = statusOf(status);
  return (
    <Badge variant={s.variant} pulse={s.pulse}>
      {s.label}
    </Badge>
  );
}

/** How recently a repeater answered its telemetry collection. */
export function HealthBadge({ health }: { health: "online" | "stale" | "offline" | "unknown" }) {
  if (health === "online") return <Badge variant="success">Online</Badge>;
  if (health === "stale") return <Badge variant="warning">Stale</Badge>;
  if (health === "offline") return <Badge variant="destructive">Offline</Badge>;
  return <Badge>No data yet</Badge>;
}
