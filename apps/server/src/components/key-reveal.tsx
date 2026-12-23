"use client";
import { Check, Copy } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { copyText, selectText } from "@/lib/copy";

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

/** Shows a new edge key once, with a docker run snippet that uses it. */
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
  const snippetRef = useRef<HTMLPreElement>(null);
  const insecure = publicUrl.startsWith("http://");
  const snippet = [
    "docker run -d --name atalaya-edge --restart unless-stopped \\",
    "  -v /dev:/dev --device-cgroup-rule='c 166:* rmw' --device-cgroup-rule='c 188:* rmw' \\",
    "  --group-add dialout \\",
    "  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \\",
    `  -e ATALAYA_API_KEY=${apiKey} \\`,
    `  -e ATALAYA_URL=${publicUrl} \\`,
    ...(insecure ? ["  -e ATALAYA_ALLOW_INSECURE=true \\"] : []),
    `  ${image}`,
  ].join("\n");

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
        Run the edge next to your radios. This command exposes <code className="font-mono">/dev</code> so
        radios plugged in later can be added without restarting it.
      </p>
      <div className="overflow-hidden rounded-[18px] border border-[#23203f] bg-ink">
        <div className="flex items-center justify-between gap-2 border-b border-[#2b2850] px-4 py-2.5">
          <span className="text-[13px] text-[#b9b5d6]">docker run</span>
          <CopyButton text={snippet} shown={snippetRef} label="Copy command" dark />
        </div>
        <pre
          ref={snippetRef}
          className="overflow-x-auto p-4 font-mono text-xs leading-relaxed text-[#e9e7f5]"
        >
          {snippet}
        </pre>
      </div>
    </div>
  );
}
