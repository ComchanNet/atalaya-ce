"use client";
import { Search } from "lucide-react";
import { useState, type ReactNode } from "react";
import { TimeAgo } from "@/components/time-ago";
import { Button } from "@/components/ui/button";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { cn } from "@/lib/utils";

/** One node a radio has heard. The cells that need the server come rendered. */
export interface HeardNode {
  publicKey: string;
  name: string;
  nodeType: string;
  /** When it last advertised (ms since the epoch), for sorting; null when never. */
  heardAt: number | null;
  shortKey: string;
  check: ReactNode;
  actions: ReactNode;
}

/** Rows shown at first, and added by each "Show more". */
const PAGE = 25;

const TYPE_LABEL: Record<string, string> = {
  repeater: "Repeaters",
  companion: "Companions",
  room: "Rooms",
  sensor: "Sensors",
};

/**
 * A radio's heard nodes, most recently heard first. A full contact list is hundreds of nodes, so
 * it shows a page at a time, with a search and a filter by type.
 */
export function NodesHeard({ nodes }: { nodes: HeardNode[] }) {
  const [q, setQ] = useState("");
  const [type, setType] = useState("all");
  const [limit, setLimit] = useState(PAGE);

  const counts = new Map<string, number>();
  for (const n of nodes) counts.set(n.nodeType, (counts.get(n.nodeType) ?? 0) + 1);
  const types = [...counts.keys()].sort(
    (a, b) => Object.keys(TYPE_LABEL).indexOf(a) - Object.keys(TYPE_LABEL).indexOf(b),
  );

  const needle = q.trim().toLowerCase();
  const matching = nodes
    .filter(
      (n) =>
        (type === "all" || n.nodeType === type) &&
        (!needle || n.name.toLowerCase().includes(needle) || n.publicKey.startsWith(needle)),
    )
    .sort((a, b) => (b.heardAt ?? -1) - (a.heardAt ?? -1) || a.name.localeCompare(b.name));
  const shown = matching.slice(0, limit);
  const filter = (next: () => void) => {
    next();
    setLimit(PAGE);
  };

  return (
    <div className="grid gap-3">
      {nodes.length > PAGE ? (
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex h-9 min-w-56 flex-1 items-center gap-2 rounded-xl border border-border bg-card px-3 text-muted-foreground">
            <Search className="size-4 shrink-0" aria-hidden />
            <span className="sr-only">Search nodes</span>
            <input
              type="search"
              value={q}
              onChange={(e) => filter(() => setQ(e.target.value))}
              placeholder="Search name or key"
              className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none"
            />
          </label>
          {types.length > 1 ? (
            <div role="group" aria-label="Node type" className="flex flex-wrap gap-1.5">
              {[
                ["all", "All", nodes.length] as const,
                ...types.map((t) => [t, TYPE_LABEL[t] ?? t, counts.get(t)!] as const),
              ].map(([k, label, count]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={type === k}
                  onClick={() => filter(() => setType(k))}
                  className={cn(
                    "min-h-9 rounded-full border px-3.5 text-[13px] font-medium capitalize",
                    type === k
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-foreground-2 hover:border-primary-selected",
                  )}
                >
                  {label} <span className="opacity-75">{count}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {matching.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No nodes match{needle ? ` “${q.trim()}”` : ""}.</p>
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>Node</TH>
              <TH>Type</TH>
              <TH>Last advert</TH>
              <TH>Last check</TH>
              <TH className="text-right">
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {shown.map((n) => (
              <TR key={n.publicKey}>
                <TD>
                  <p className="font-semibold">{n.name}</p>
                  <p className="font-mono text-xs text-primary-strong">{n.shortKey}</p>
                </TD>
                <TD className="capitalize text-foreground-2">{n.nodeType}</TD>
                <TD className="whitespace-nowrap text-foreground-2">
                  <TimeAgo date={n.heardAt === null ? null : new Date(n.heardAt)} />
                </TD>
                <TD className="max-w-72 text-xs">{n.check}</TD>
                <TD className="text-right">{n.actions}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      {matching.length > PAGE ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-muted-foreground">
          <span>
            Showing {shown.length} of {matching.length}
            {matching.length < nodes.length ? ` (of ${nodes.length} heard)` : ""}, most recently heard first.
          </span>
          {shown.length < matching.length ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setLimit((l) => l + PAGE)}>
              Show {Math.min(PAGE, matching.length - shown.length)} more
            </Button>
          ) : (
            <Button type="button" variant="ghost" size="sm" onClick={() => setLimit(PAGE)}>
              Show fewer
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
