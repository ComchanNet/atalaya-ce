// The service worker for push notifications, bundled to public/push-sw.js by scripts/build-sw.mjs.
// It reads the Firebase web config (public values) from its own URL, so one image serves every
// install. Messages are data only: this worker decides how they look and where a click goes.
import { initializeApp } from "firebase/app";
import { getMessaging, onBackgroundMessage } from "firebase/messaging/sw";

declare const self: ServiceWorkerGlobalScope;

const params = new URL(self.location.href).searchParams;
const app = initializeApp({
  apiKey: params.get("apiKey") ?? "",
  projectId: params.get("projectId") ?? "",
  messagingSenderId: params.get("messagingSenderId") ?? "",
  appId: params.get("appId") ?? "",
});

/** Only paths inside this app are opened; anything else goes to the home page. */
function safeLink(link: unknown): string {
  if (typeof link !== "string" || !link.startsWith("/") || link.startsWith("//")) return "/";
  const url = new URL(link, self.location.origin);
  return url.origin === self.location.origin ? url.pathname + url.search : "/";
}

onBackgroundMessage(getMessaging(app), (payload) => {
  const d = payload.data ?? {};
  return self.registration.showNotification(d.title ?? "Atalaya", {
    body: d.body ?? "",
    tag: d.tag || undefined,
    icon: "/icon-192.png",
    data: { link: safeLink(d.link) },
  });
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const link = safeLink((event.notification.data as { link?: unknown } | null)?.link);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (open) {
        await open.focus();
        await open.navigate(link).catch(() => undefined);
        return;
      }
      await self.clients.openWindow(link);
    })(),
  );
});

// Take over at once, so a new version is used without closing every tab.
self.addEventListener("install", () => void self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
