"use client";
import { useEffect, useState, useTransition } from "react";
import { TimeAgo } from "@/components/time-ago";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  pushSupport,
  savePush,
  storedPush,
  subscribe,
  unsubscribe,
  type PushSupport,
  type PushWebConfig,
} from "@/lib/push-client";
import {
  forgetThisBrowserAction,
  registerPushDeviceAction,
  removePushDeviceAction,
  sendTestPushAction,
} from "./push-actions";

export interface DeviceRow {
  id: string;
  label: string;
  lastSentAt: Date | null;
  disabled: boolean;
  lastError: string | null;
}

type Note = { tone: "info" | "success" | "destructive"; text: string } | null;

/** Turns push on or off for this browser, and lists the user's other devices. */
export function PushCard({
  config,
  userId,
  devices,
}: {
  config: PushWebConfig;
  userId: string;
  devices: DeviceRow[];
}) {
  const [support, setSupport] = useState<PushSupport | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | null>(null);
  const [thisDevice, setThisDevice] = useState<string | null>(null);
  const [note, setNote] = useState<Note>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    // Browser-only facts, read after the page is on screen.
    /* eslint-disable react-hooks/set-state-in-effect */
    setSupport(pushSupport());
    setPermission(typeof Notification === "undefined" ? null : Notification.permission);
    const stored = storedPush();
    setThisDevice(stored && stored.userId === userId ? stored.deviceId : null);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [userId]);

  const on = thisDevice !== null && devices.some((d) => d.id === thisDevice);

  const turnOn = () =>
    start(async () => {
      setNote(null);
      try {
        const result = await Notification.requestPermission();
        setPermission(result);
        if (result !== "granted") {
          setNote({
            tone: "info",
            text: "Notifications are blocked for this site. Allow them in your browser's site settings, then try again.",
          });
          return;
        }
        const token = await subscribe(config);
        const r = await registerPushDeviceAction(token);
        if (!r.ok) throw new Error("refused");
        savePush({ userId, token, deviceId: r.deviceId, refreshedAt: Date.now(), config });
        setThisDevice(r.deviceId);
        setNote({ tone: "success", text: "Push notifications are on for this browser." });
      } catch {
        setNote({ tone: "destructive", text: "This browser could not be set up for push notifications." });
      }
    });

  const turnOff = () =>
    start(async () => {
      const stored = storedPush();
      savePush(null);
      setThisDevice(null);
      if (stored)
        await Promise.allSettled([forgetThisBrowserAction(stored.token), unsubscribe(stored.config)]);
      setNote(null);
    });

  const remove = (id: string) =>
    start(async () => {
      if (id === thisDevice) return turnOff();
      await removePushDeviceAction(id);
    });

  const test = () =>
    start(async () => {
      const r = await sendTestPushAction();
      setNote({ tone: r.ok ? "success" : "info", text: r.message });
    });

  return (
    <div className="grid gap-4" aria-busy={pending}>
      {support === "home-screen" ? (
        <Alert variant="info">
          On iPhone and iPad, add Atalaya to your Home Screen first: tap Share, then Add to Home Screen. Open
          it from there and turn on push notifications.
        </Alert>
      ) : support === "unsupported" ? (
        <Alert variant="info">This browser cannot get push notifications.</Alert>
      ) : support === "supported" ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex-1 text-sm">
            {on
              ? "This browser gets push notifications."
              : permission === "denied"
                ? "Notifications are blocked for this site in this browser."
                : "This browser does not get push notifications."}
          </span>
          {on ? (
            <Button variant="outline" size="sm" onClick={turnOff} disabled={pending}>
              Turn off for this browser
            </Button>
          ) : (
            <Button size="sm" onClick={turnOn} disabled={pending || permission === "denied"}>
              Turn on for this browser
            </Button>
          )}
        </div>
      ) : null}

      {note ? <Alert variant={note.tone}>{note.text}</Alert> : null}

      {devices.length ? (
        <div className="grid">
          <div className="border-b border-border-soft pb-2 text-xs font-medium text-muted-foreground">
            Your devices
          </div>
          {devices.map((d) => (
            <div
              key={d.id}
              className="flex items-center gap-3 border-b border-border-soft py-3 last:border-0"
            >
              <span className="grid min-w-0 flex-1 gap-0.5">
                <span className="text-sm font-semibold">
                  {d.label}
                  {d.id === thisDevice ? (
                    <span className="font-normal text-muted-foreground"> · this browser</span>
                  ) : null}
                </span>
                <span className="text-[13px] text-muted-foreground">
                  {d.disabled ? (
                    "Stopped after repeated failures. Turn it on again from that browser."
                  ) : d.lastSentAt ? (
                    <>
                      Last notification <TimeAgo date={d.lastSentAt} />
                    </>
                  ) : (
                    "No notifications yet"
                  )}
                </span>
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => remove(d.id)}
                disabled={pending}
                aria-label={`Remove ${d.label}`}
              >
                Remove
              </Button>
            </div>
          ))}
          <div className="pt-3">
            <Button variant="outline" size="sm" onClick={test} disabled={pending}>
              Send a test notification
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
