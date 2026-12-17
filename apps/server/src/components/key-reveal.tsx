"use client";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check /> : <Copy />}
      {copied ? "Copied" : label}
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
  const insecure = publicUrl.startsWith("http://");
  const snippet = [
    "docker run -d --name atalaya-edge --restart unless-stopped \\",
    "  -v /dev:/dev --device-cgroup-rule='c 166:* rmw' --device-cgroup-rule='c 188:* rmw' \\",
    "  --group-add dialout -v atalaya-edge:/data \\",
    `  -e ATALAYA_API_KEY=${apiKey} \\`,
    `  -e ATALAYA_URL=${publicUrl} \\`,
    ...(insecure ? ["  -e ATALAYA_ALLOW_INSECURE=true \\"] : []),
    `  ${image}`,
  ].join("\n");

  return (
    <div className="grid gap-3 rounded-md border border-accent/50 bg-accent/10 p-4">
      <p className="text-sm font-medium">Copy this key now. It is shown only once.</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded bg-card px-2 py-1.5 font-mono text-xs">
          {apiKey}
        </code>
        <CopyButton text={apiKey} label="Copy key" />
      </div>
      <p className="text-sm text-muted-foreground">
        Run the edge next to your radios. This form exposes <code>/dev</code> so radios plugged in later can
        be added without restarting it.
      </p>
      <pre className="overflow-x-auto rounded bg-card p-3 font-mono text-xs leading-relaxed">{snippet}</pre>
      <div>
        <CopyButton text={snippet} label="Copy command" />
      </div>
    </div>
  );
}
