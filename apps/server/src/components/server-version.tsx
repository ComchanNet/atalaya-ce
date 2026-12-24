import { env } from "@/env";

/** The release this server runs, to compare with an edge's and to name in a bug report. */
export function ServerVersion() {
  return (
    <p className="text-xs text-muted-foreground">
      Atalaya server <span className="font-mono">{env().ATALAYA_VERSION}</span>
    </p>
  );
}
