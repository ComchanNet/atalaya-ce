"use client";
import { Check } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useReducer, useRef, useSyncExternalStore } from "react";
import { useConfirm } from "@/components/confirm";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { initial, problemText, reduce, type Step, type Wizard } from "@/lib/device-setup";
import { cn } from "@/lib/utils";
import type { ObserverChoices, OfferedFirmware, ReusableEdge } from "@/server/services/device-setup";
import { DeviceStep } from "./device-step";
import { InstallStep } from "./install-step";
import { ReviewStep } from "./review-step";
import { radioText, SettingsStep } from "./settings-step";
import { serialOf, useDevice } from "./use-device";

const STEPS: { id: Step; label: string }[] = [
  { id: "device", label: "Device" },
  { id: "settings", label: "Settings" },
  { id: "review", label: "Review" },
  { id: "install", label: "Install" },
];

const never = () => () => undefined;

export function SetupWizard({
  offered,
  serverUrl,
  edges,
  choices,
}: {
  offered: OfferedFirmware[];
  serverUrl: string;
  edges: ReusableEdge[];
  choices: ObserverChoices;
}) {
  const [w, dispatch] = useReducer(reduce, offered, initial);
  const device = useDevice(w, dispatch, serverUrl);
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  // The server cannot know: until the page runs, it is drawn as if the browser could.
  const able = useSyncExternalStore(
    never,
    () => !!serialOf(),
    () => true,
  );

  // The next step begins at its heading, for the keyboard and screen readers too.
  const main = useRef<HTMLDivElement>(null);
  const shown = useRef(w.step);
  useEffect(() => {
    if (shown.current === w.step) return;
    shown.current = w.step;
    main.current?.querySelector<HTMLElement>("h2")?.focus();
  }, [w.step]);

  // Links within the app and the Back button do not unload the page, so the browser does not ask.
  const installing = device.busy === "installing";
  const ask = useRef(confirm);
  useEffect(() => {
    ask.current = confirm;
  });
  useEffect(() => {
    if (!installing) return;
    const leaves = () =>
      ask.current({
        text: "Leave while it installs? The device may not start until the installation is done again.",
        action: "Leave",
        destructive: true,
      });
    // Back first leads to this same page again, where it can still be asked about.
    const stay = () => window.history.pushState(window.history.state, "", window.location.href);
    stay();
    const onBack = () => {
      stay();
      void leaves().then((ok) => {
        if (ok) router.push("/edges");
      });
    };
    const onClick = (e: MouseEvent) => {
      const link = e.target instanceof Element ? e.target.closest("a") : null;
      if (!link || link.target === "_blank" || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      void leaves().then((ok) => {
        if (ok) window.location.assign(link.href);
      });
    };
    window.addEventListener("popstate", onBack);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("popstate", onBack);
      document.removeEventListener("click", onClick, true);
    };
  }, [installing, router]);

  if (!able) {
    const { title, text } = problemText({ kind: "no-serial" });
    return (
      <Alert variant="warning">
        <strong className="block">{title}</strong>
        {text}
      </Alert>
    );
  }

  const at = w.step === "done" ? STEPS.length : STEPS.findIndex((s) => s.id === w.step);
  return (
    <>
      <ol className="flex flex-wrap gap-2" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li
            key={s.id}
            aria-current={i === at ? "true" : undefined}
            className={cn(
              "flex items-center gap-2 rounded-full border border-border py-1 pl-1 pr-3 text-[13px] font-medium",
              i === at
                ? "bg-primary-soft text-primary-strong"
                : i < at
                  ? "text-success-fg"
                  : "text-muted-foreground",
            )}
          >
            <span
              className={cn(
                "grid size-6 place-items-center rounded-full text-xs",
                i === at
                  ? "bg-primary text-primary-foreground"
                  : i < at
                    ? "bg-success-bg text-success-fg"
                    : "bg-neutral-bg text-neutral-fg",
              )}
            >
              {i < at ? <Check className="size-3.5" aria-label="Done" /> : i + 1}
            </span>
            {s.label}
          </li>
        ))}
      </ol>
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div ref={main} className="grid grid-cols-[minmax(0,1fr)] gap-5">
          {device.chooseAgain ? (
            <Alert variant="warning" className="flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-52 flex-1">
                <strong className="block">Choose the device again</strong>
                It restarted, and the browser asks you once more which port it is on.
              </p>
              <Button type="button" onClick={device.chooseAgain}>
                Connect again
              </Button>
            </Alert>
          ) : null}
          {w.step === "device" ? (
            <DeviceStep w={w} dispatch={dispatch} device={device} />
          ) : w.step === "settings" ? (
            <SettingsStep w={w} dispatch={dispatch} edges={edges} choices={choices} />
          ) : w.step === "review" ? (
            <ReviewStep w={w} dispatch={dispatch} device={device} edges={edges} />
          ) : (
            <InstallStep
              w={w}
              dispatch={dispatch}
              device={{
                ...device,
                another: () => {
                  device.another();
                  // The edges and brokers to choose from are others now.
                  router.refresh();
                },
              }}
            />
          )}
        </div>
        <Summary w={w} edges={edges} choices={choices} />
      </div>
      {dialog}
    </>
  );
}

function Summary({ w, edges, choices }: { w: Wizard; edges: ReusableEdge[]; choices: ObserverChoices }) {
  const { form, firmware } = w;
  const facts: [string, string][] = [
    ["Board", `${firmware?.board.label ?? "None"}${w.found ? ", connected" : ""}`],
    ["Firmware", `Atalaya edge ${firmware?.version ?? ""}`],
  ];
  if (w.step !== "device") {
    const names = [
      ...choices.brokers.filter((b) => form.brokerIds.includes(b.id)).map((b) => b.name),
      ...form.services,
    ];
    const edge = edges.find((e) => e.id === form.edgeId);
    facts.push(
      ["What is on it", w.keep ? "Settings kept" : "Erased"],
      ["Wi-Fi", form.ssid || "Not set"],
      ["Name", form.name.trim() || "Not set"],
      ["Radio", radioText(form) || "Not set"],
      [
        "Observer",
        form.observer
          ? `${form.region.toUpperCase() || "No region"}: ${names.join(", ") || "no broker yet"}`
          : "Off",
      ],
      ["Edge", edge ? `${edge.name}, new key` : "New"],
    );
  }
  return (
    <Card className="p-5">
      <h2 className="mb-3 font-display text-base font-semibold">This device</h2>
      <dl className="grid gap-2.5 text-[13px]">
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt className="text-xs text-muted-foreground">{name}</dt>
            <dd className="[overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
