"use client";
import { Check, Copy } from "lucide-react";
import { Tabs } from "radix-ui";
import { useRef, useState, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { copyText, selectText } from "@/lib/copy";
import { EDGE_DEPLOY_FORMATS } from "@/lib/edge-deploy";

function CopyButton({
  text,
  shown,
  label,
  dark = false,
}: {
  text: string;
  /** Where the text is on the page, to select it when the browser will not copy. */
  shown: RefObject<HTMLElement | null>;
  label: string;
  dark?: boolean;
}) {
  const [result, setResult] = useState<"copied" | "selected" | null>(null);
  const copied = result === "copied";
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={
        dark ? "h-8 rounded-lg border-[#3a3666] bg-[#1e1b3a] text-[#e9e7f5] hover:bg-[#2b2850]" : undefined
      }
      onClick={async () => {
        if (await copyText(text)) {
          setResult("copied");
          setTimeout(() => setResult(null), 1500);
        } else {
          if (shown.current) selectText(shown.current);
          setResult("selected");
        }
      }}
    >
      {copied ? <Check /> : <Copy />}
      <span aria-live="polite">
        {copied ? "Copied" : result === "selected" ? "Press Ctrl+C to copy" : label}
      </span>
    </Button>
  );
}

/** Text whose parts in backquotes are shown as code. */
function Hint({ text }: { text: string }) {
  return text.split("`").map((part, i) =>
    i % 2 ? (
      <code key={i} className="whitespace-nowrap font-mono">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

/** Shows a new edge key once, with a tab for each way to start an edge that uses it. */
export function KeyReveal({
  apiKey,
  publicUrl,
  image,
}: {
  apiKey: string;
  publicUrl: string;
  image: string;
}) {
  const keyRef = useRef<HTMLElement>(null);
  // Only the open tab's snippet is on the page.
  const snippetRef = useRef<HTMLPreElement>(null);
  const [formatId, setFormatId] = useState(EDGE_DEPLOY_FORMATS[0].id);
  const format = EDGE_DEPLOY_FORMATS.find((f) => f.id === formatId) ?? EDGE_DEPLOY_FORMATS[0];
  const options = { apiKey, publicUrl, image };

  return (
    <div className="grid gap-3 rounded-2xl border border-warning-line bg-warning-bg/60 p-4">
      <p className="text-[13px] font-semibold text-warning-fg">Copy this key now. It is shown only once.</p>
      <div className="flex flex-wrap items-center gap-2">
        <code
          ref={keyRef}
          className="min-w-0 flex-1 break-all rounded-[10px] border border-input bg-card px-3 py-2 font-mono text-xs text-primary-strong"
        >
          {apiKey}
        </code>
        <CopyButton text={apiKey} shown={keyRef} label="Copy key" />
      </div>
      <p className="text-[13px] text-foreground-2">
        Run the edge on the computer your radios are plugged into, or on a MeshCore device itself.
      </p>
      <Tabs.Root
        value={format.id}
        onValueChange={setFormatId}
        className="min-w-0 overflow-hidden rounded-[18px] border border-[#23203f] bg-ink"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2b2850] px-3 py-2.5">
          <Tabs.List aria-label="How to run the edge" className="flex flex-wrap gap-1">
            {EDGE_DEPLOY_FORMATS.map((f) => (
              <Tabs.Trigger
                key={f.id}
                value={f.id}
                className="h-8 rounded-lg px-2.5 text-[13px] text-[#b9b5d6] outline-none transition-colors hover:text-[#e9e7f5] focus-visible:ring-2 focus-visible:ring-[#b9b5d6] data-[state=active]:bg-[#2b2850] data-[state=active]:font-semibold data-[state=active]:text-[#e9e7f5]"
              >
                {f.label}
              </Tabs.Trigger>
            ))}
          </Tabs.List>
          {/* The key resets "Copied" when the tab changes. */}
          <CopyButton
            key={format.id}
            text={format.snippet(options)}
            shown={snippetRef}
            label={format.copyLabel}
            dark
          />
        </div>
        {EDGE_DEPLOY_FORMATS.map((f) => (
          <Tabs.Content
            key={f.id}
            value={f.id}
            className="outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#b9b5d6]"
          >
            <p className="px-4 pt-3 text-[13px] text-[#b9b5d6]">
              <Hint text={f.hint} />
            </p>
            <pre
              ref={snippetRef}
              // It scrolls sideways where there is little room, and the keyboard must be able to.
              tabIndex={0}
              className="overflow-x-auto p-4 font-mono text-xs leading-relaxed text-[#e9e7f5]"
            >
              {f.snippet(options)}
            </pre>
          </Tabs.Content>
        ))}
      </Tabs.Root>
    </div>
  );
}
