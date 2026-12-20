"use client";
import Link from "next/link";
import { useTransition } from "react";
import { Button } from "@/components/ui/button";
import { setMuteAction } from "./actions";

export interface MutedRow {
  type: "repeater" | "edge";
  id: string;
  name: string;
}

/** The repeaters and edges the user muted, each with Unmute. */
export function MutedList({ rows }: { rows: MutedRow[] }) {
  const [pending, start] = useTransition();
  return (
    <div className="grid" aria-busy={pending}>
      {rows.map((r) => (
        <div
          key={`${r.type}:${r.id}`}
          className="flex items-center gap-3 border-b border-border-soft py-3 last:border-0"
        >
          <span className="grid min-w-0 flex-1 gap-0.5">
            <Link
              href={r.type === "edge" ? `/edges/${r.id}` : `/repeaters/${r.id}`}
              className="text-sm font-semibold hover:underline"
            >
              {r.name}
            </Link>
            <span className="text-[13px] text-muted-foreground">
              {r.type === "edge" ? "Edge, with its radios" : "Repeater"}
            </span>
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={() => start(async () => void (await setMuteAction(r.type, r.id, false)))}
          >
            Unmute
          </Button>
        </div>
      ))}
    </div>
  );
}
