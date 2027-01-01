"use client";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { ReusableEdge } from "@/server/services/device-setup";
import type { StepProps } from "./device-step";
import type { Device } from "./use-device";

export function ReviewStep({
  w,
  dispatch,
  device,
  edges,
}: StepProps & { device: Device; edges: ReusableEdge[] }) {
  const edge = edges.find((e) => e.id === w.form.edgeId);
  const { label } = w.firmware!.board;
  return (
    <Card>
      <CardHeader>
        <CardTitle tabIndex={-1} className="outline-none">
          Ready to install
        </CardTitle>
        <CardDescription>
          Takes a few minutes. Keep the cable in and this tab open until it is online.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <Alert variant={w.keep ? "info" : "warning"}>
          {w.keep
            ? "The program is replaced. The name, radio and Wi-Fi settings change to those shown here. Its key, contacts and channels stay."
            : "Everything on the device is erased, its key and contacts included. This cannot be undone."}
        </Alert>
        {edge?.hasRadio && !w.keep ? (
          <Alert variant="warning">
            {edge.name} has a radio already, and this device gets another key. Remove that radio on the edge’s
            page afterwards, and attach this one.
          </Alert>
        ) : null}
        <label className="flex items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={w.confirmed}
            onChange={(e) => dispatch({ type: "confirm", sure: e.target.checked })}
            className="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span>The board on this cable is a {label}.</span>
        </label>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant={w.keep ? "default" : "destructive"}
            disabled={!w.confirmed}
            onClick={device.start}
          >
            {w.keep ? "Install" : "Erase and install"}
          </Button>
          <Button type="button" variant="outline" onClick={() => dispatch({ type: "back" })}>
            Back
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
