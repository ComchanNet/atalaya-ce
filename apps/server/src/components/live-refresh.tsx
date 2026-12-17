"use client";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

/** Re-renders the page's server components when an event for this edge (or any, if unset) arrives. */
export function LiveRefresh({ edgeId }: { edgeId?: string }) {
  const router = useRouter();
  useEffect(() => {
    const source = new EventSource("/api/events");
    let timer: ReturnType<typeof setTimeout> | undefined;
    source.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data) as { id: string; edgeId?: string };
        if (edgeId && event.edgeId !== edgeId && event.id !== edgeId) return;
      } catch {
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => router.refresh(), 150);
    };
    return () => {
      clearTimeout(timer);
      source.close();
    };
  }, [router, edgeId]);
  return null;
}
