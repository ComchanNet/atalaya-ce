/** Atalaya means watchtower: a mast with signal arcs. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true" className={className}>
      <path d="M7 15a9 9 0 0 1 18 0" stroke="#6B46F2" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M11.5 15a4.5 4.5 0 0 1 9 0" stroke="#6B46F2" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M16 17v9M12 26h8" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="16" cy="15" r="2.4" fill="#0E8C99" />
    </svg>
  );
}

export function Wordmark({ collapsed = false }: { collapsed?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <Logo className="size-8 shrink-0" />
      {collapsed ? null : (
        <span className="font-display text-[22px] font-semibold tracking-[-0.01em] text-foreground">
          Atalaya
        </span>
      )}
    </span>
  );
}
