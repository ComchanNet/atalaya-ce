/** One push notification. Sent as data only, so the app's service worker decides how it looks. */
export interface PushMessage {
  title: string;
  body: string;
  /** A path inside the app, opened when the notification is clicked. */
  link: string;
  /** Notifications with the same tag replace each other on a device. */
  tag: string;
  /** `high` wakes a sleeping phone; use it for problems, not news. */
  urgency: "high" | "normal";
}

export interface PushResult {
  token: string;
  ok: boolean;
  /** The token will never work again (the browser unsubscribed): forget it. */
  dead?: boolean;
  error?: string;
}

/** Sends push notifications. Implementations: Firebase Cloud Messaging and log (development). */
export interface PushSender {
  readonly kind: "firebase" | "log";
  send(tokens: string[], message: PushMessage): Promise<PushResult[]>;
}
