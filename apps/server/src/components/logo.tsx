/** Atalaya means watchtower: a tower with signal arcs. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9 21 10.5 10h3L15 21" />
      <path d="M8 21h8" />
      <path d="M10 10V8h4v2" />
      <path d="M7.5 6.5a6 6 0 0 1 9 0" />
      <path d="M5 4a9.5 9.5 0 0 1 14 0" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="inline-flex items-center gap-2 font-semibold tracking-tight">
      <Logo className="size-5 text-primary" />
      Atalaya
    </span>
  );
}
