// How a change of settings went, field by field: a repeater's, or a device's own.
import { describeRegions, type ConfigFieldDescriptor, type ConfigValue } from "@atalaya/driver-core";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { ChangeRecord } from "@/server/services/config";

export const outcomeLabel: Record<NonNullable<ChangeRecord["outcome"]>, string> = {
  applied: "Applied",
  mismatch: "Read back differently",
  unverified: "Not read back",
  failed: "Failed",
};

export function valueText(v: ConfigValue | null, unit?: string, field?: ConfigFieldDescriptor): string {
  if (v === "" && field?.allowEmpty) return "None";
  if (v === null || v === undefined || v === "") return "—";
  const option = field?.options?.find((o) => o.value === String(v));
  if (option) return option.label;
  if (field?.type === "regions") return describeRegions(String(v));
  if (typeof v === "boolean") return v ? "On" : "Off";
  return unit ? `${v} ${unit}` : String(v);
}

export function ChangeSetBadge({ status }: { status: string }) {
  if (status === "applied") return <Badge variant="success">Applied</Badge>;
  if (status === "applying" || status === "pending")
    return (
      <Badge variant="primary" pulse>
        Applying
      </Badge>
    );
  if (status === "partial") return <Badge variant="warning">Partly applied</Badge>;
  if (status === "conflict") return <Badge>Not sent · conflict</Badge>;
  return <Badge variant="destructive">Failed</Badge>;
}

/** The newest change: progress while it runs, then the outcome of each field. */
export function ChangeSetPanel({
  set,
  fields,
  children,
}: {
  set: { status: string; changes: ChangeRecord[]; requesterName?: string | null };
  fields: ConfigFieldDescriptor[];
  /** What to do about a finished change, such as a reboot. */
  children?: ReactNode;
}) {
  const field = (k: string) => fields.find((f) => f.key === k);
  const running = set.status === "applying";
  return (
    <div
      className={cn(
        "grid gap-2 rounded-[20px] border px-5 py-4",
        running ? "border-info-line bg-info-bg" : "border-border bg-surface",
      )}
      role="status"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-display text-base font-semibold">
          {running
            ? `Applying ${set.changes.length} change${set.changes.length === 1 ? "" : "s"}`
            : "Last change"}
        </span>
        <ChangeSetBadge status={set.status} />
        {set.requesterName ? (
          <span className="text-[13px] text-muted-foreground">by {set.requesterName}</span>
        ) : null}
      </div>
      <ul className="grid gap-1 text-sm">
        {set.changes.map((c) => (
          <li key={c.key} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">{c.label}</span>
            <span className="text-muted-foreground">
              {valueText(c.from, c.unit, field(c.key))} → {valueText(c.to, c.unit, field(c.key))}
            </span>
            {c.outcome ? (
              <Badge
                dot={false}
                variant={
                  c.outcome === "applied" ? "success" : c.outcome === "failed" ? "destructive" : "warning"
                }
                title={c.detail}
              >
                {outcomeLabel[c.outcome]}
              </Badge>
            ) : (
              <span className="text-xs text-muted-foreground">waiting…</span>
            )}
            {c.detail && c.outcome !== "applied" ? (
              <span className="text-xs text-muted-foreground">{c.detail}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {!running && children ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}
