import type * as React from "react";
import { Eyebrow } from "@/components/ui/badge";
import { requireUser } from "@/server/auth/session";
import { accessibleRepeaters } from "@/server/dal";
import { db } from "@/server/db";
import { redis } from "@/server/redis";
import { ownProperties } from "@/server/services/properties";
import { addOptions } from "@/server/services/repeaters";
import { batteryPercent, LOW_BATTERY_PERCENT } from "@/lib/battery";
import { healthOf, latestTelemetry } from "@/server/services/telemetry";
import { AddRepeaterDialog } from "./add-repeater-dialog";
import { RepeaterList } from "./repeater-list";
import { PanelSlide, RepeaterMenu } from "./repeater-menu";

/**
 * The Equipment screen: the repeater list in the middle column and an empty state on the right. Once a
 * repeater is picked, the middle column holds that repeater's sections instead, with a way back to the
 * list, and the right shows the chosen section. The middle column stacks above the right on narrow
 * screens.
 */
export async function RepeaterWorkspace({
  selectedId,
  sections,
  children,
}: {
  selectedId?: string;
  /** The selected repeater's sections the user may open, and the one open now. */
  sections?: { items: readonly (readonly [string, string])[]; current: string };
  children: React.ReactNode;
}) {
  const user = await requireUser();
  const [list, options, props] = await Promise.all([
    accessibleRepeaters(db(), user.id),
    addOptions(db(), user.id),
    ownProperties({ db: db(), redis: redis(), userId: user.id }),
  ]);
  const latest = await latestTelemetry(
    db(),
    list.map((r) => r.id),
  );
  const items = list.map((r) => {
    const t = latest.get(r.id);
    const batteryPct = batteryPercent(t?.lastOk?.batteryMv, r.battery);
    return {
      ...r,
      shared: r.ownerId !== user.id,
      lastSeenAt: r.lastSeenAt?.toISOString() ?? null,
      health: healthOf(t?.lastOk?.collectedAt, r.telemetryIntervalMin),
      batteryPct,
      lowBattery: batteryPct !== null && batteryPct < LOW_BATTERY_PERCENT,
    };
  });
  const pending = list.filter((r) => r.status === "pending").length;
  const offline = items.filter((r) => r.health === "offline").length;
  const low = items.filter((r) => r.lowBattery).length;
  const summary =
    list.length === 0
      ? "None added yet"
      : [
          `${list.length} added`,
          pending ? `${pending} waiting for a reply` : "",
          offline ? `${offline} offline` : "",
          low ? `${low} low battery` : "",
        ]
          .filter(Boolean)
          .join(" · ");
  const selected = sections ? items.find((r) => r.id === selectedId) : undefined;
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
        {selected && sections ? (
          <PanelSlide panel="menu">
            <RepeaterMenu repeater={selected} sections={sections.items} current={sections.current} />
          </PanelSlide>
        ) : (
          <PanelSlide panel="list">
            <div className="px-1">
              <Eyebrow>Equipment</Eyebrow>
              <h2 className="mb-0.5 mt-2.5 font-display text-[26px] font-semibold tracking-[-0.015em]">
                Repeaters
              </h2>
              <p className="text-[13px] text-muted-foreground">{summary}</p>
            </div>
            <RepeaterList selectedId={selectedId} items={items} />
            {/* Right after the last repeater; on a list taller than the window it stays at the
                window's bottom edge instead of following the page down. */}
            <div className="sticky bottom-0 z-10 -mx-4 -mb-6 flex justify-end bg-surface/95 px-5 pb-6 pt-2 backdrop-blur-sm">
              <AddRepeaterDialog radios={radios} properties={props} />
            </div>
          </PanelSlide>
        )}
      </section>
      <div className="min-w-0 flex-[999_1_560px] px-8 pb-12 pt-6 max-sm:px-4">
        <div className="flex max-w-[1024px] flex-col gap-5">{children}</div>
      </div>
    </div>
  );
}
