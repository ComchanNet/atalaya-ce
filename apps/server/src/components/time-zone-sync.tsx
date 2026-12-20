"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { isTimeZone, TIME_ZONE_COOKIE } from "@/lib/time-zone";

/**
 * Tells the server the browser's time zone, so pages show times on the viewer's clock. When the
 * cookie is new or the zone changed (travel, a changed setting), the page renders again with it.
 */
export function TimeZoneSync() {
  const router = useRouter();
  useEffect(() => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!isTimeZone(zone)) return;
    const prefix = `${TIME_ZONE_COOKIE}=`;
    const current = document.cookie
      .split("; ")
      .find((c) => c.startsWith(prefix))
      ?.slice(prefix.length);
    if (current === zone) return;
    const secure = location.protocol === "https:" ? "; secure" : "";
    document.cookie = `${prefix}${zone}; path=/; max-age=31536000; samesite=lax${secure}`;
    router.refresh();
  }, [router]);
  return null;
}
