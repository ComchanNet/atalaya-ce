"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { runCliAction } from "../actions";

export interface ConsoleLine {
  id: string;
  /** Formatted on the server, like the rest of the page. */
  time: string;
  command: string;
  status: string;
  reply: string | null;
  error: string | null;
  by: string | null;
}

const QUICK = ["ver", "stats-core", "stats-radio", "stats-packets", "neighbors", "advert"];
const WAITING = new Set(["queued", "sent", "acked"]);

/**
 * The remote CLI from the design: a log of lines and replies, quick commands, and an input.
 * Dangerous commands come back unsent until the repeater's name is typed to confirm.
 */
export function CliConsole({
  repeaterId,
  repeaterName,
  keyPrefix,
  radioName,
  log,
  disabled,
}: {
  repeaterId: string;
  repeaterName: string;
  keyPrefix: string;
  radioName: string;
  log: ConsoleLine[];
  disabled?: string;
}) {
  const router = useRouter();
  const [line, setLine] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<{ line: string; shown: string } | null>(null);
  const [typed, setTyped] = useState("");
  const [pending, start] = useTransition();
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const lastStatus = log.at(-1)?.status;
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log.length, lastStatus]);

  function send(text: string, confirm?: string) {
    const command = text.trim();
    if (!command || pending) return;
    setMessage(null);
    start(async () => {
      const r = await runCliAction({ repeaterId, line: command, ...(confirm ? { confirm } : {}) });
      if (!r.ok) {
        setMessage(r.message);
        return;
      }
      if (r.result.status === "confirm") {
        setConfirming({ line: command, shown: r.result.command });
        setTyped("");
        return;
      }
      setConfirming(null);
      if (command === line.trim()) setLine("");
      router.refresh();
      inputRef.current?.focus();
    });
  }

  return (
    <section
      aria-label="Remote CLI"
      className="overflow-hidden rounded-[18px] border border-[#23203F] bg-[#15132B] text-[#E9E7F5]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2B2850] px-4 py-3">
        <span className="text-[13px] text-[#B9B5D6]">
          Remote CLI · <span className="font-mono text-[#C9BCFF]">{keyPrefix}</span> · via {radioName}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {QUICK.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => send(c)}
              disabled={pending || !!disabled}
              className="min-h-8 rounded-lg border border-[#3A3666] bg-[#1E1B3A] px-2.5 font-mono text-xs text-[#E9E7F5] hover:border-[#6B46F2] disabled:opacity-50"
            >
              {c}
            </button>
          ))}
        </div>
      </div>

      <div
        ref={logRef}
        role="log"
        aria-live="polite"
        className="flex max-h-[420px] min-h-[300px] flex-col gap-1 overflow-y-auto p-4 font-mono text-[13px]"
      >
        {log.length === 0 ? (
          <div className="text-[#8F8AB3]">
            No commands yet. Each line logs in as admin through {radioName}; try{" "}
            <span className="text-[#C9BCFF]">ver</span> or <span className="text-[#C9BCFF]">get radio</span>.
          </div>
        ) : null}
        {log.map((l) => (
          <div key={l.id} className="mt-2 first:mt-0">
            <div className="flex items-baseline justify-between gap-3 text-white">
              <span className="min-w-0 break-all">
                <span className="text-[#A994FF]">›</span> {l.command}
              </span>
              <span className="shrink-0 text-[11px] text-[#8F8AB3]">
                {l.by ? `${l.by} · ` : ""}
                {l.time}
              </span>
            </div>
            {WAITING.has(l.status) ? (
              <div className="pl-4 text-[#8F8AB3]">Sent via {radioName} · waiting for reply</div>
            ) : l.error ? (
              <div className="pl-4 text-[#FFB4A8]">
                {l.status === "timeout" ? `No reply · ${l.error}` : l.error}
              </div>
            ) : l.reply ? (
              <div className="whitespace-pre-wrap break-all pl-4 text-[#CFCBE8]">{l.reply}</div>
            ) : (
              <div className="pl-4 text-[#8F8AB3]">
                {l.status === "succeeded" ? "Done, no reply text" : l.status}
              </div>
            )}
          </div>
        ))}
      </div>

      {confirming ? (
        <form
          method="post"
          onSubmit={(e) => {
            e.preventDefault();
            send(confirming.line, typed);
          }}
          className="flex flex-col gap-2 border-t border-[#5C2B2B] bg-[#2A1520] px-4 py-3 text-[13px]"
        >
          <p>
            <span className="font-mono text-white">{confirming.shown}</span> can take {repeaterName} off the
            air or lock you out. Type <b className="text-white">{repeaterName}</b> to send it.
          </p>
          <div className="flex flex-wrap gap-2">
            <input
              aria-label={`Type ${repeaterName} to confirm`}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              autoFocus
              className="min-h-10 min-w-0 flex-1 rounded-[10px] border border-[#6B3A3A] bg-[#1E1B3A] px-3 text-white outline-none focus:border-[#FF8A7A]"
            />
            <button
              type="submit"
              disabled={pending || typed.trim() !== repeaterName}
              className="min-h-10 rounded-[10px] bg-[#D64545] px-4 font-semibold text-white disabled:opacity-50"
            >
              Send anyway
            </button>
            <button
              type="button"
              onClick={() => setConfirming(null)}
              className="min-h-10 rounded-[10px] border border-[#3A3666] px-4 text-[#E9E7F5]"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      <form
        method="post"
        onSubmit={(e) => {
          e.preventDefault();
          send(line);
        }}
        className="flex gap-2 border-t border-[#2B2850] p-3"
      >
        <label className="flex min-h-11 flex-1 items-center gap-2 rounded-[10px] border border-[#3A3666] bg-[#1E1B3A] px-3 focus-within:border-[#6B46F2]">
          <span className="font-mono text-[#A994FF]" aria-hidden>
            ›
          </span>
          <span className="sr-only">Command</span>
          <input
            ref={inputRef}
            value={line}
            onChange={(e) => setLine(e.target.value)}
            placeholder={disabled ?? "Type a command, e.g. get radio"}
            disabled={!!disabled}
            maxLength={160}
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 border-0 bg-transparent font-mono text-[13px] text-white outline-none placeholder:text-[#8F8AB3]"
          />
        </label>
        <button
          type="submit"
          disabled={pending || !!disabled || !line.trim()}
          className="min-h-11 rounded-[10px] bg-[#6B46F2] px-5 font-semibold text-white disabled:opacity-60"
        >
          Send
        </button>
      </form>
      {message ? (
        <p role="alert" className="border-t border-[#2B2850] px-4 py-2 text-[13px] text-[#FFB4A8]">
          {message}
        </p>
      ) : null}
    </section>
  );
}
