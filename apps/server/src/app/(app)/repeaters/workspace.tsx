import type * as React from "react";
import { Eyebrow } from "@/components/ui/badge";
import { requireUser } from "@/server/auth/session";
import { accessibleRepeaters } from "@/server/dal";
import { db } from "@/server/db";
import { redis } from "@/server/redis";
import { ownProperties } from "@/server/services/properties";
import { addOptions } from "@/server/services/repeaters";
import { AddRepeaterDialog } from "./add-repeater-dialog";
import { RepeaterList } from "./repeater-list";

/**
 * The Equipment screen from the design: the repeater list on the left, the selected repeater
 * (or an empty state) on the right. The list stacks above the detail on narrow screens.
 */
export async function RepeaterWorkspace({
  selectedId,
  children,
}: {
  selectedId?: string;
  children: React.ReactNode;
}) {
  const user = await requireUser();
  const [list, options, props] = await Promise.all([
    accessibleRepeaters(db(), user.id),
    addOptions(db(), user.id),
    ownProperties({ db: db(), redis: redis(), userId: user.id }),
  ]);
  const pending = list.filter((r) => r.status === "pending").length;
  const summary =
    list.length === 0
      ? "None added yet"
      : `${list.length} added${pending ? ` · ${pending} waiting for a reply` : ""}`;
  const radios = options.map((r) => ({
    ...r,
    contacts: r.contacts.map((c) => ({ ...c, lastAdvertAt: c.lastAdvertAt?.toISOString() ?? null })),
  }));

  return (
    <div className="-mx-8 -mb-12 -mt-6 flex flex-1 flex-wrap max-sm:-mx-4">
      <section
        aria-label="Repeaters"
        className="flex min-w-0 max-w-[380px] flex-[1_1_320px] flex-col gap-3.5 border-r border-border bg-surface px-4 py-6 max-[900px]:max-w-none max-[900px]:border-r-0 max-[900px]:border-b"
      >
        <div className="px-1">
          <Eyebrow>Equipment</Eyebrow>
          <h2 className="mb-0.5 mt-2.5 font-display text-[26px] font-semibold tracking-[-0.015em]">
            Repeaters
          </h2>
          <p className="text-[13px] text-muted-foreground">{summary}</p>
        </div>
        <RepeaterList
          selectedId={selectedId}
          items={list.map((r) => ({
            ...r,
            shared: r.ownerId !== user.id,
            lastSeenAt: r.lastSeenAt?.toISOString() ?? null,
          }))}
        />
        <div className="mt-auto flex justify-end px-1 pt-1">
          <AddRepeaterDialog radios={radios} properties={props} />
        </div>
      </section>
      <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-5 px-8 pb-12 pt-6 max-sm:px-4">
        {children}
      </div>
    </div>
  );
}
