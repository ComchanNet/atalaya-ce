"use client";
import { PageError } from "@/components/page-error";

/** Outside the app's own frame: signing in, or when the frame itself failed. */
export default function RootError(props: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="px-8">
      <PageError {...props} />
    </main>
  );
}
