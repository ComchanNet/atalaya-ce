"use client";
import { useState, useTransition } from "react";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/input";
import { BATTERY_TYPES, batteryLabel, type BatteryType } from "@/lib/battery";
import { setBatteryAction } from "../actions";

/** What the repeater runs on, which decides its charge estimate and low-battery alert. Saves on change. */
export function BatterySelect({ repeaterId, current }: { repeaterId: string; current: BatteryType }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  return (
    <span className="inline-flex flex-col gap-1.5">
      <Label htmlFor="repeater-battery">Battery</Label>
      <Select
        id="repeater-battery"
        defaultValue={current}
        disabled={pending}
        className="w-64"
        onChange={(e) => {
          const fd = new FormData();
          fd.set("repeaterId", repeaterId);
          fd.set("battery", e.target.value);
          start(async () => {
            const r = await setBatteryAction(fd);
            setError(r && !r.ok ? r.message : undefined);
          });
        }}
      >
        {BATTERY_TYPES.map((t) => (
          <option key={t} value={t}>
            {batteryLabel[t]}
          </option>
        ))}
      </Select>
      {error ? (
        <span role="alert" className="text-xs text-destructive-fg">
          {error}
        </span>
      ) : null}
    </span>
  );
}
