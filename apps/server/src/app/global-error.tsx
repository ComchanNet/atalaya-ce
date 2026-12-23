"use client";
import "./globals.css";

/** When even the root layout failed: no fonts, theme or router to count on. */
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  return (
    <html lang="en" data-theme="system">
      <body className="min-h-dvh bg-background p-8 text-foreground">
        <title>Atalaya</title>
        <main className="mx-auto grid max-w-md justify-items-start gap-4 py-16">
          <h1 className="text-[26px] font-semibold">Atalaya could not be shown</h1>
          <p role="alert">Something failed on the server. Try again in a moment.</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="min-h-10 rounded-xl bg-primary px-4 font-medium text-primary-foreground"
          >
            Try again
          </button>
          {error.digest ? <p className="font-mono text-xs">{error.digest}</p> : null}
        </main>
      </body>
    </html>
  );
}
