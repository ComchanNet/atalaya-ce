// The browser side of push notifications: registering the service worker, getting and dropping
// this browser's Firebase token, and showing notifications that arrive while a page is open. The
// Firebase SDK is loaded only when one of these runs.

/** What the browser needs to subscribe. All public by design. */
export interface PushWebConfig {
  apiKey: string;
  projectId: string;
  messagingSenderId: string;
  appId: string;
  vapidKey: string;
}

/** This browser's subscription, kept in localStorage. */
export interface StoredPush {
  /** Who turned it on. Another user signing in on this browser does not take it over. */
  userId: string;
  token: string;
  deviceId: string;
  refreshedAt: number;
  config: PushWebConfig;
}

const STORE = "atalaya-push";
/** Firebase advises refreshing a token about monthly and no more than weekly. */
export const REFRESH_MS = 7 * 24 * 3_600_000;

export type PushSupport = "supported" | "home-screen" | "unsupported";

export function pushSupport(): PushSupport {
  if (typeof window === "undefined") return "unsupported";
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (ios && !standalone) return "home-screen";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window))
    return "unsupported";
  return "supported";
}

export function storedPush(): StoredPush | null {
  try {
    const raw = localStorage.getItem(STORE);
    return raw ? (JSON.parse(raw) as StoredPush) : null;
  } catch {
    return null;
  }
}

export function savePush(value: StoredPush | null) {
  if (value) localStorage.setItem(STORE, JSON.stringify(value));
  else localStorage.removeItem(STORE);
}

function workerUrl(c: PushWebConfig): string {
  const q = new URLSearchParams({
    apiKey: c.apiKey,
    projectId: c.projectId,
    messagingSenderId: c.messagingSenderId,
    appId: c.appId,
  });
  return `/push-sw.js?${q}`;
}

async function messagingFor(c: PushWebConfig) {
  const [{ getApps, initializeApp }, messaging] = await Promise.all([
    import("firebase/app"),
    import("firebase/messaging"),
  ]);
  const app =
    getApps()[0] ??
    initializeApp({
      apiKey: c.apiKey,
      projectId: c.projectId,
      messagingSenderId: c.messagingSenderId,
      appId: c.appId,
    });
  return { ...messaging, messaging: messaging.getMessaging(app) };
}

/**
 * Registers the service worker and returns this browser's token. Notification permission must
 * already be granted (ask from a click).
 */
export async function subscribe(c: PushWebConfig): Promise<string> {
  const registration = await navigator.serviceWorker.register(workerUrl(c), { scope: "/" });
  const m = await messagingFor(c);
  return m.getToken(m.messaging, { vapidKey: c.vapidKey, serviceWorkerRegistration: registration });
}

/** Drops this browser's token at Firebase, so nothing more reaches it. Best effort. */
export async function unsubscribe(c: PushWebConfig): Promise<void> {
  try {
    const m = await messagingFor(c);
    await m.deleteToken(m.messaging);
  } catch {
    // The server forgets the device anyway; a token Firebase still holds just goes unused.
  }
}

/** Shows notifications that arrive while a page is open, the way the service worker would. */
export async function showWhileOpen(c: PushWebConfig): Promise<() => void> {
  const m = await messagingFor(c);
  return m.onMessage(m.messaging, async (payload) => {
    const d = payload.data ?? {};
    const registration = await navigator.serviceWorker.getRegistration("/");
    await registration?.showNotification(d.title ?? "Atalaya", {
      body: d.body ?? "",
      tag: d.tag || undefined,
      icon: "/icon-192.png",
      data: { link: d.link?.startsWith("/") && !d.link.startsWith("//") ? d.link : "/" },
    });
  });
}
