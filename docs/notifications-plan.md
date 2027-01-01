# Atalaya — Notifications Implementation Plan

> **Historical.** This plan was written before the work and is not kept up to date. For how Atalaya
> works now, read the [README](../README.md) and the [operations guide](operations.md).

Users can choose to hear about what happens to their equipment by **email** and by **push notification** (Firebase Cloud Messaging, web push). Every notification is opt-in: a user picks, for each kind of event, which channels it reaches them on. Nothing is sent that the user did not turn on. The one exception is the email when something is shared with you, which is sent today and stays on by default.

This plan builds on what exists: the Postal `Mailer` and its BullMQ `mail` queue (§8 of the implementation plan), the per-user Redis event channels, `repeaterAudience` and the policy package, the hourly telemetry schedule, and the user's time zone setting.

---

## 1. Goals and non-goals

**Goals**

- A catalog of notification events, each with a clear trigger, audience, and wording.
- Per-user preferences: for each event, email on or off, and push on or off.
- Email through the existing Postal mailer, with a one-click unsubscribe link.
- Push to any number of the user's browsers and installed web apps (desktop, Android, and iOS 16.4+ as a Home Screen app) through Firebase Cloud Messaging.
- Alerts that fire once when a problem starts and once when it ends, not on every failed reading.
- Delivery through queues with retries, and a record of what was sent.
- Push stays optional. A self-hosted install without Firebase settings works as today, and the UI hides the push column.

**Non-goals for this plan**

- An in-app notification inbox (bell icon). The `notifications` table makes it possible later.
- Native mobile apps. FCM web push covers phones through the browser or a Home Screen web app.
- SMS, Slack, Discord or webhooks. The channel interface leaves room for them.
- Thresholds set per repeater (for example a custom low-battery level). Version one uses the thresholds already in the code, except how long a repeater may stay quiet, which each user sets (§6.1).

---

## 2. Event catalog

Each event has an id, the condition that raises it, who can receive it, and its default per channel. Events marked _paired_ send a second "back to normal" notification when the condition clears. That message goes to whoever received the first one, on the same channels, and has no preference of its own.

| Event id                   | Raised when                                                                                                                              | Audience                                                  | Paired                             | Default            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------- | ------------------ |
| `repeater.unreachable`     | The repeater has not answered any request for the user's chosen time, **12 hours** by default (§6.1), while requests did reach its radio | Everyone who can view the repeater                        | Yes: the repeater answers again    | Off                |
| `repeater.battery_low`     | A successful reading shows battery at or below `LOW_BATTERY_PERCENT` (20%)                                                               | Everyone who can view the repeater                        | Yes: battery back at or above 25%  | Off                |
| `repeater.config_changed`  | A settings apply finishes (applied, partial or failed), sent by someone else                                                             | Owner, Admins and Editors of the repeater (`config:read`) | No                                 | Off                |
| `repeater.apply_failed`    | Your own settings apply ends partial or failed                                                                                           | The user who applied it                                   | No                                 | Off                |
| `edge.offline`             | An edge has been disconnected for 5 minutes (§6.3)                                                                                       | The edge's owner                                          | Yes: the edge reconnects           | Off                |
| `radio.disconnected`       | An active radio's link has been down for 5 minutes while its edge is online                                                              | The edge's owner                                          | Yes: the link is `connected` again | Off                |
| `radio.update_available`   | A MeshCore device that is its own edge finds newer firmware for itself; once for each version                                            | The edge's owner                                          | No                                 | Off                |
| `share.received`           | A property or repeater is shared with you                                                                                                | The grantee                                               | No                                 | Email on, push off |
| `admin.audit_chain_broken` | The nightly audit chain check fails                                                                                                      | Site admins                                               | No                                 | Off                |

Rules that keep the noise down:

- **Root cause first.** When an edge is offline, its radios and repeaters are unreachable too. Only `edge.offline` is raised. Requests that never reached the radio (outcome `edge_offline` or `radio_offline`) do not count toward `repeater.unreachable`, and a radio of an offline edge never raises `radio.disconnected`.
- **The user picks how long is too long.** `repeater.unreachable` is the one event with a setting of its own: how many hours without an answer before it is sent (default 12, from 2 hours to 7 days). Each user sets it for themselves, so an owner can hear after 4 hours while someone the repeater is shared with hears after a day. Because the threshold is per user, this event keeps its incident state per user (§3).
- **Once per incident.** A condition that is already active does not notify again. The "still down" state is shown in the UI, not re-sent.
- **Capability checks at send time.** The audience is resolved when the notification is sent, through the DAL, so a grant revoked in the meantime stops it. Wording never includes settings, passwords or anything a Viewer could not see.
- `share.received` replaces today's direct `share_notice` email. Existing users get the same email unless they turn it off.

The catalog lives in one module, `apps/server/src/server/notifications/catalogue.ts`: id, label and description for the settings page, audience resolver, default channels, and render functions for email and push. Adding an event is one entry plus its trigger.

---

## 3. Data model

New tables (Drizzle schema in `packages/db/src/schema/domain.ts`, one migration):

```
notification_preferences(user_id → users ON DELETE CASCADE, event text, email bool, push bool,
                         threshold_hours int NULL /* repeater.unreachable only; null = 12; 2..168 */,
                         updated_at, PRIMARY KEY (user_id, event))
  -- A missing row means the catalog default. Rows are written only when the user changes something.

user_alert_states(user_id → users ON DELETE CASCADE, resource_type ('repeater'), resource_id, condition text,
                  started_at /* when the repeater last answered */, notified_at,
                  PRIMARY KEY (user_id, resource_type, resource_id, condition))
  -- Incidents whose threshold is per user (repeater.unreachable). A row means "this user has been told";
  -- it is deleted when the repeater answers, and that user gets the recovery message.

notification_mutes(user_id → users ON DELETE CASCADE, resource_type ('repeater'|'edge'), resource_id,
                   created_at, PRIMARY KEY (user_id, resource_type, resource_id))
  -- Phase 4: silences one repeater or edge for that user, whatever their preferences.

push_devices(id, user_id → users ON DELETE CASCADE, token text UNIQUE, label text /* "Chrome on Linux" */,
             user_agent, created_at, last_seen_at, last_sent_at, last_error, failures int default 0,
             disabled_at NULL)

alert_states(resource_type ('repeater'|'edge'|'radio'), resource_id, condition text, active bool,
             started_at, cleared_at, last_notified_at,
             PRIMARY KEY (resource_type, resource_id, condition))
  -- Survives Redis loss and replica restarts, so an incident is announced once.

notifications(id, user_id → users ON DELETE CASCADE, event text, resource_type, resource_id,
              title, body, link /* path inside the app */, dedup_key, created_at,
              email_status ('none'|'queued'|'sent'|'failed'|'logged'|'skipped'),
              push_status ('none'|'queued'|'sent'|'partial'|'failed'|'skipped'),
              UNIQUE (user_id, dedup_key))
```

Changes to existing tables:

- `email_kind` gains `notification`. `share_notice` stays, for the rows already written.
- `repeaters` gains `last_reply_at` (timestamp, null until the first answer): the last time the repeater answered a request through its radio. It is set wherever a command completes with a reply: telemetry `ok`, settings read and apply, enrollment, routes, CLI. The existing `last_seen_at` is not enough, because it also moves when the repeater's advert is heard, and a repeater that adverts but does not answer is exactly the case this alert is for. An index on `(last_reply_at)` serves the sweep in §6.1. The migration fills it from `last_seen_at` so existing repeaters do not alert at once.
- `users` needs nothing new. Time zone (`time_zone`) already exists and is used for times in emails and for quiet hours.

Retention: `notifications` rows older than 90 days are deleted by a nightly job, in the same scheduler as the audit chain check. `push_devices` not seen for 60 days are deleted by the same job.

---

## 4. Architecture

```
 trigger (service code) ──▶ raise/clear condition ──▶ BullMQ "notifications" queue ──▶ fan-out worker
   telemetry outcome          alert_states (Postgres)    jobId = dedup key               │
   edge detach / attach                                                                   │ audience (DAL)
   radio link status                                                                      │ preferences
   apply finished                                                                         │ mutes, quiet hours
   grant created                                                                          ▼
   audit check, unreachable sweep (every 15 min)                             notifications rows
                                                                       ┌──────────────┴──────────────┐
                                                                       ▼                             ▼
                                                           "mail" queue (exists)            "push" queue (new)
                                                           kind: notification               FCM sendEachForMulticast
                                                           Postal / log mailer              prune dead tokens
```

### 4.1 Emitting

`apps/server/src/server/notifications/emit.ts` exposes these calls for service code:

- `raise(redis, db, { condition, resource, details })`: inserts or updates the `alert_states` row with `active = true` in one statement (`INSERT … ON CONFLICT … WHERE NOT active RETURNING`). If the row was not active before, it enqueues the event. Otherwise it does nothing.
- `clear(redis, db, { condition, resource })`: sets `active = false` only if it was active and enqueues the paired "back to normal" event.
- `emit(redis, { event, resource, actorId?, details, dedupKey })`: for one-off events (config changed, share received, audit chain). The dedup key becomes the BullMQ job id, so a retried caller does not notify twice.
- `emitTo(redis, { event, userIds, resource, details, dedupKey })`: the same, for a fixed list of users. The unreachable sweep and its recovery use it, because they have already decided who is told (§6.1). The fan-out still checks each user's access and channels.

Emitting never blocks or fails the caller: errors are logged and counted, as `notifyAudience` does today.

### 4.2 Fan-out worker

A new BullMQ worker on queue `notifications`, started with the other workers when `ATALAYA_ROLE` is not `web` (`server.ts`). For each job it:

1. Resolves the audience from the catalog entry (owner, grantees through `repeaterAudience` filtered by capability, the edge owner, the actor for `apply_failed`, site admins), then drops the actor for "by someone else" events and drops disabled or banned users.
2. Loads preferences for those users in one query and applies catalog defaults.
3. Drops users who muted the resource (phase 4) and, for push only, users in quiet hours (phase 4).
4. Inserts one `notifications` row per user (`ON CONFLICT (user_id, dedup_key) DO NOTHING`, so a re-run job does not double-send).
5. Enqueues an email job on the existing `mail` queue (`kind: "notification"`) and a push job on the new `push` queue, per user and channel.
6. Publishes a `notification` user event on `user:{id}:events`, so an open page can show a toast later without new plumbing.

### 4.3 Email channel

- `packages/mailer/src/templates.ts` gets `notificationEmail({ to, name, title, body, link, reason, unsubscribeUrl, timeZone })`. Plain text and HTML, in the style of the share notice. Times are formatted in the user's time zone with its offset, as CSV exports do (`isoInZone` style, written out for people).
- `OutgoingEmail` gains optional `headers`. `PostalMailer` passes them with `SendMessage.header()`. Notification emails carry `List-Unsubscribe: <https://…/api/notifications/unsubscribe?token=…>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), which mail clients show as an unsubscribe button.
- The footer says why the email was sent ("You turned on email for _Repeater not answering_") and links to Settings → Notifications.
- `startMailWorker` handles the new job kind and records it in `email_deliveries` with kind `notification`, then updates `notifications.email_status`.

**Unsubscribe tokens:** `base64url(userId.event.hmac)`, HMAC-SHA256 with a key derived by HKDF from `BETTER_AUTH_SECRET` with its own label, as broker passwords are. No expiry, because the only thing a token can do is turn one email preference off. `GET /api/notifications/unsubscribe` shows a confirm page (link scanners must not unsubscribe people). `POST` turns `email` off for that event and writes an audit event. Neither needs a session.

### 4.4 Push channel (Firebase Cloud Messaging)

**Server side**

- New package `packages/push` with a `PushSender` interface and two implementations, mirroring `@atalaya/mailer`:
  - `FirebasePushSender`, built on `firebase-admin` (`getMessaging().sendEachForMulticast`, up to 500 tokens a call).
  - `LogPushSender`, which writes to the log, for development and for installs without Firebase.
  - `createPushSender(env)` picks one.
- The `push` worker loads the user's active `push_devices`, sends one multicast, and handles each per-token result:
  - Success: set `last_sent_at` and reset `failures`.
  - `messaging/registration-token-not-registered`, or `messaging/invalid-argument` for the token: delete the device. These are dead tokens.
  - Other errors (quota, unavailable, internal): BullMQ retries the job with backoff (5 attempts) for the tokens that failed only. After the last attempt, increment `failures`. Disable a device after 5 failed sends in a row.
  - Set `notifications.push_status` to `sent`, `partial` or `failed`.
- **Message shape: data-only.** Send `webpush.data` = `{ title, body, link, tag, event }` with `webpush.headers` `Urgency: high` for incidents and `normal` otherwise, and `TTL` of one hour (an alert older than that is stale; the email still holds it). Data-only messages let our service worker control the display: the same `tag` per resource and condition, so "edge back online" replaces "edge offline" instead of stacking.
- **What goes to Google.** Push payloads pass through FCM, so they hold only the title, a short body (resource name and what happened) and an in-app path. They never hold settings, keys, coordinates or command output. The operations guide says this plainly, and so does the settings page next to the push switch.

**Browser side**

- `firebase` (modular web SDK) is loaded only by the Notifications settings page and by the small token-refresh component, through dynamic `import()`, so it adds nothing to other pages.
- **Service worker `/push-sw.js`:** bundled at build time with esbuild (already used for `server.ts`) from `apps/server/src/push-sw.ts`, using `firebase/messaging/sw`. It is written to `public/` so it is served from the root with scope `/`. The worker:
  - reads the public Firebase web config from its own URL's query string, so one image works for every install;
  - on `onBackgroundMessage`, calls `showNotification(title, { body, tag, data: { link }, icon, badge })`;
  - on `notificationclick`, focuses an open Atalaya tab and navigates it to `link`, or opens a new window. Only same-origin paths are accepted.

  Foreground messages (`onMessage`) show the same notification, so the page and the device behave alike.

- **Turning push on (per browser):** in Settings → Notifications, "Turn on push for this browser":
  1. Requests permission (`Notification.requestPermission()`), only from that click.
  2. Registers `/push-sw.js?…config`.
  3. Calls `getToken(messaging, { vapidKey, serviceWorkerRegistration })`.
  4. Calls the Server Action `registerPushDevice(token, label)`.

  If permission is denied, the page explains how to allow it in the browser's site settings.

- **Token freshness:** `PushTokenSync`, a client component rendered in the signed-in layout like `TimeZoneSync`. When permission is granted and this browser has registered, it calls `getToken` at most once a week (a timestamp in `localStorage`). It sends the token to the server, which updates `last_seen_at` or swaps the old token for the new one. Firebase's token guidance says there is no benefit to refreshing more often than weekly.
- **Sign-out:** the sign-out button calls `deleteToken()` and removes this browser's `push_devices` row first, so a shared computer stops getting the previous user's alerts.
- **Devices list:** the settings page lists the user's devices (label, added, last seen) with Remove, plus "Send a test notification", which is rate-limited to once a minute.
- **iOS and iPadOS:** web push works only for a Home Screen web app (iOS 16.4+). This needs a web app manifest, which the app does not have yet: add `app/manifest.ts` (name, icons, `display: standalone`, theme colors from the design tokens) and icons in `public/`. On iOS Safari outside a Home Screen app, the push switch is replaced by a short "Add Atalaya to your Home Screen to get push notifications" note.

### 4.5 Configuration

New optional environment variables, validated in `env.ts`. Push is on only when all of them are set. `/admin/users` already says when email is in log mode, and the new admin note says the same for push.

| Variable                                                                  | Secret | Purpose                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FIREBASE_SERVICE_ACCOUNT`                                                | Yes    | Service account JSON (raw or base64) with the _Firebase Cloud Messaging API Admin_ role. Read once at start, never logged; the logger redacts it. A Docker secret file path is also accepted (`FIREBASE_SERVICE_ACCOUNT_FILE`) |
| `FIREBASE_PROJECT_ID`                                                     | No     | The Firebase project                                                                                                                                                                                                           |
| `FIREBASE_WEB_API_KEY`, `FIREBASE_MESSAGING_SENDER_ID`, `FIREBASE_APP_ID` | No     | The public web app config, given to the browser and the service worker                                                                                                                                                         |
| `FIREBASE_VAPID_KEY`                                                      | No     | The public Web Push certificate key from the Firebase console                                                                                                                                                                  |

The browser gets the public values from the server at render time (a small server component passes them to the client islands), not from `NEXT_PUBLIC_*` build-time variables, because one published image serves every install.

**Content Security Policy** (`lib/security-headers.ts`): when push is configured, `connect-src` adds the Firebase hosts the web SDK calls to register a token (expected: `https://firebaseinstallations.googleapis.com` and `https://fcmregistrations.googleapis.com`; confirm against the browser console during phase 3 and pin them in `security.test.ts`). `worker-src 'self'` already allows the service worker. The service worker's own response gets a CSP header allowing the same hosts.

---

## 5. Settings UI

New page `(app)/settings/notifications`, linked from the settings menu next to Profile & account and MQTT brokers. It matches the existing settings cards.

- **Channels card.**
  - Email: "Sent to _address_". If the server is in log mode, it says email is not configured on this server.
  - Push: this browser's state (off, on, blocked, not supported, Home Screen required) with the turn-on button, the devices list and the test button. Hidden when push is not configured on the server.
- **Events card.** A table with one row per event the user can receive (site-admin events only for site admins). Each row has its label, a one-line description, and an Email and a Push switch. Switches save at once with `useOptimistic`, as the theme and time zone pickers do. A Push switch can be on before any device is registered; the row then notes "no devices yet".
  - The "Repeater not answering" row also has a select, "after **12 hours** without an answer". The choices are 2, 4, 6, 12, 24 and 48 hours, 3 days and 7 days. It is stored in `threshold_hours`, validated on the server to 2–168, and saved at once like the switches. It stays visible when both switches are off, so a user can set it before turning the alert on.
- **Repeater page (phase 4).** A "Mute notifications for this repeater" toggle in the header menu, and the same on the edge page.
- **Quiet hours (phase 4).** Start and end time in the user's time zone. Push is held back during quiet hours. Email is still sent, because it does not wake anyone.

All changes go through Server Actions with zod, and each writes an audit event (`notification.preferences_changed`, `push_device.added`, `push_device.removed`). A device token is never written to audit details; the label and device id are.

---

## 6. Triggers in existing code

### 6.1 Repeater unreachable and recovered

A single failed reading is not an alert: the hourly reading already retries each step and asks twice more 5 minutes apart. This event is about a repeater that has gone quiet for a long time, and each user decides how long that is.

**Recording answers.** A helper `markReplied(db, redis, repeaterId, at)` sets `repeaters.last_reply_at` and replaces the scattered `lastSeenAt: now` updates for command replies:

- `recordTelemetry` on an `ok` sample;
- the settings read and apply results (`services/config.ts`, `services/repeaters.ts`);
- enrollment, route tests and CLI replies.

Heard adverts keep updating only `last_seen_at`.

**The sweep.** A BullMQ job scheduler on the `notifications` queue runs `unreachable-sweep` every 15 minutes, with one run at a time across replicas, as the audit check does. It runs one query that finds pairs of (user, repeater) where:

- the user has email or push on for `repeater.unreachable`, and is not disabled;
- the user can view the repeater (owner, or a grant on it or its property);
- the repeater is trusted and has telemetry turned on, so something keeps asking it;
- `coalesce(last_reply_at, created_at)` is older than now minus the user's `threshold_hours` (default 12);
- at least one command to the repeater **since its last answer** ended `timeout` or `error`. A request reached the radio and went unanswered. An edge or radio that was offline the whole time produces only `edge_offline` or `radio_offline` outcomes, so it does not count, and `edge.offline` covers it;
- the repeater's edge is online and its radio connected right now. If not, the edge or radio alert is the one that matters;
- there is no `user_alert_states` row yet for that user, repeater and condition.

For each pair the sweep inserts the `user_alert_states` row (`ON CONFLICT DO NOTHING RETURNING`, so two runs cannot both send). It then sends `emitTo` to the users it inserted, grouped by repeater. The dedup key is `repeater.unreachable:{repeaterId}:{started_at}`. The message reads, for example, "_Hilltop_ has not answered since 03:12 (12 hours)", with the time in the user's time zone.

The query is bounded by the index on `last_reply_at`: only repeaters quiet for at least 2 hours (the smallest allowed threshold) are joined with grants and preferences. That is cheap even at the 5,000-repeater load target.

**Recovery.** `markReplied` deletes the repeater's `user_alert_states` rows for `repeater.unreachable` (`DELETE … RETURNING user_id`). If any were deleted, it sends `emitTo` to exactly those users: "_Hilltop_ is answering again, after 14 hours". Users who were never told get nothing.

**Changing the threshold.** Changing the setting takes effect at the next sweep. Raising it does not withdraw an alert already sent. Lowering it can send one at the next sweep. Turning both channels off deletes that user's open `user_alert_states` rows, so no recovery message follows.

### 6.2 Battery low and recovered

In `recordTelemetry` (`services/telemetry.ts`), after an `ok` sample with a battery reading, compute `batteryPercent`:

- At or below `LOW_BATTERY_PERCENT`: `raise("repeater.battery_low")`.
- At or above 25%: `clear` it.
- Between the two, nothing changes. This hysteresis stops alerts flapping around 20%.

### 6.3 Edge offline and online, with a grace period

Edges reconnect on every server deploy and often after short network blips, so an offline alert waits 5 minutes.

- In the gateway's `detach`, when the edge is really offline (`released === 1`), enqueue a delayed job `edge-offline-check` (delay 5 min, `jobId` = edge id + disconnect time). When it runs and the edge's status is still `offline`, `raise("edge.offline")`.
- On attach (edge `online`), `clear("edge.offline")`. If the edge came back within the grace period, there is nothing active to clear and nothing is sent.

### 6.4 Radio disconnected, with a grace period

In `setLink` (gateway), when a radio of an online edge moves out of `connected`, enqueue a delayed check (5 min). When it runs and the radio is still not connected while its edge is online, `raise("radio.disconnected")`. When the link reports `connected`, `clear` it. When the edge goes offline, radio checks find the edge offline and do nothing.

### 6.5 Settings applied

In `onApplyFinished` (`services/config.ts`):

- `emit("repeater.config_changed")` with the requester as actor. The audience skips the actor and anyone without `config:read`.
- If the outcome is partial or failed, also `emit("repeater.apply_failed")` to the requester.
- The body names the fields changed (labels only, no values), as the history page does.

### 6.6 Share received

In `services/sharing.ts`, replace the direct `enqueueMail(share_notice)` with `emit("share.received")`. The fan-out applies the user's preference (default email on), and push becomes possible.

### 6.7 Audit chain broken

In `jobs/audit.ts`, when the nightly check fails, `emit("admin.audit_chain_broken")` with the first broken row id. The dedup key is per day.

---

## 7. Limits and noise control

- **Collapse:** push notifications use `tag` = `event:resource`, so each repeater or edge shows at most one notification per condition on a device.
- **Per-user rate limit:** at most 20 push notifications per user per 10 minutes, through Redis (same helper as `rate-limit.ts`). Beyond that, push is skipped (`push_status = skipped`) and one summary push says "More alerts: open Atalaya". Email has its own limit of 30 an hour, and the overflow goes into a single digest email at the end of the hour.
- **Bulk outages:** when an edge goes offline, its repeaters are not alerted (§2), so one push covers a whole site.

---

## 8. Security and privacy

- Notifications are opt-in. Preferences, devices and unsubscribe all write audit events.
- The Firebase service account is a secret: env or Docker secret only, never logged, never sent to the browser. The web config and VAPID key are public by design.
- Push device tokens are stored as given (they are useless without the service account) but never logged or put in audit details. They are deleted when the user removes a device, signs out of that browser, is deleted, or when FCM reports them dead.
- `registerPushDevice` needs a session and only ever attaches a token to the signed-in user. If a token is already registered to another user (shared computer), it is moved to the current user, and the old row goes.
- Payloads carry no secrets or settings values (§4.4). Links are relative paths and are checked again in the service worker.
- Unsubscribe tokens can only turn off one email preference. A `GET` never changes anything.
- The threat model in the implementation plan (§13) gains: a stolen service account can send push to every device (rotate the key in Google Cloud; tokens stay valid), and alert spam through a compromised edge (bounded by the rate limit and the incident rules).

---

## 9. Observability

- New metrics:
  - `atalaya.notifications.emitted` by event.
  - `atalaya.notifications.delivered` by channel and status.
  - `atalaya.push.tokens_pruned`.
  - `atalaya.notifications.unreachable_open`: open unreachable incidents (repeaters, not users), and the sweep's duration.
- `"notifications"` and `"push"` are added to the queue-depth gauge in `server.ts`.
- Spans: `notification.fanout` and `notification.push`, linked to the trace of the command that raised the alert where there is one.
- `/admin/users` (or a new admin status card) shows whether email and push are configured. A site admin can send themselves a test of each channel.

---

## 10. Testing

| Level                                               | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit                                                | Catalog defaults and audience rules; preference resolution with defaults; quiet hours across midnight and DST in the user's zone; battery hysteresis; unsubscribe token sign and verify; payload builders (no settings values, relative links)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Integration (Testcontainers, as the existing tests) | `raise` and `clear` are idempotent across concurrent callers; the edge offline grace (quick reconnect sends nothing, 5 minutes sends one, reconnect sends recovery); the unreachable sweep with a moved clock (two users with 4- and 12-hour thresholds are told at 4 and 12 hours, each once; a reply sends recovery to both and to no one else; a repeater whose edge was offline the whole time, or that nothing asked, is never reported; an advert heard does not count as an answer; turning the alert off drops the open state without a recovery message; two sweeps at once send one alert); `edge_offline` outcomes raise nothing; a Viewer gets battery alerts but not config changes; a revoked grant stops delivery; fan-out is idempotent on job retry; push worker with a fake `PushSender` prunes `registration-token-not-registered` tokens and retries transient errors; one-click unsubscribe |
| Gateway test                                        | A shared editor's apply notifies the owner and not the editor (extends `gateway.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| End-to-end (Playwright)                             | Settings page toggles persist; with the log sender, an edge kill produces the expected log lines. Real push to a browser is checked by hand against a test Firebase project, in Chrome, Firefox, and an iOS Home Screen app                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Security                                            | CSP tests pin the Firebase hosts only when push is configured; the service account never appears in logs (redaction test)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

---

## 11. Phases

| #   | Phase                    | Scope                                                                                                                                                                                                                                                                | Exit criteria                                                                                                                                                             |
| --- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Foundations and email    | Schema and migration; catalog; `emit`, `raise` and `clear`; `notifications` queue and fan-out worker; email channel with templates, `List-Unsubscribe` and unsubscribe route; Settings → Notifications with email switches; `share.received` moved onto the new path | A user turns on email for an event and receives it; unsubscribe turns it off; share notices still arrive by default                                                       |
| 2   | Triggers                 | `last_reply_at` and `markReplied`; the unreachable sweep with per-user thresholds and recovery, battery low and recovered, edge offline with grace, radio disconnected, settings applied by others, apply failed, audit chain broken; root-cause suppression         | Integration tests for every trigger pass; a real edge restart (deploy) sends nothing, a real edge stopped for 5 minutes sends one alert and one recovery                  |
| 3   | Push                     | `packages/push` with Firebase and log senders; env and CSP; manifest and icons; service worker bundle; turn-on flow, devices list, test push; token refresh and sign-out cleanup; dead-token pruning                                                                 | Push arrives on desktop Chrome and Firefox, Android Chrome and an iOS Home Screen app; removing a device or signing out stops it; a dead token is pruned on the next send |
| 4   | Noise control and polish | Per-repeater and per-edge mutes; quiet hours; rate limits, digests; metrics and spans; retention job; operations guide (Firebase project setup, service account role, privacy note); CHANGELOG                                                                       | A simulated outage of 50 repeaters behind one edge produces one push per user; quiet hours hold push and still send email                                                 |

**Progress.** Phases 1 and 2 are built. Phase 1: tables `notification_preferences` and `notifications`, the catalog, the fan-out worker, notification emails with one-click unsubscribe, Settings → Notifications (email column), and share notices moved onto it. Phase 2: `alert_states`, `user_alert_states`, `repeaters.last_reply_at` (set when any step of a command gets a reply), `raise` and `clear`, every trigger in §6, the 15-minute unreachable sweep with each user's threshold, and recovery messages to the people who were told. Phase 3: `packages/push` (Firebase and log senders), `push_devices`, the push queue and worker (retries only unreached devices, forgets dead tokens, stops a device after 5 failed notifications in a row), the service worker and web app manifest, the Push card and column in settings, weekly token refresh, sign-out cleanup, and CSP for Firebase's token services. Still to check by hand against a real Firebase project: Chrome, Firefox, Android and an iOS Home Screen app. Phase 4: `notification_mutes` and `notification_settings` (quiet hours with the zone they were set in), a `held` channel status, mutes in the fan-out and the sweep, quiet hours and the push limit held for one summary push, the email limit held for an hourly digest, metrics and the `notification.fanout` and `notification.push` spans, and the nightly clean-up. Not done: linking spans to the trace of the command that raised the alert, and a test email for site admins.

Phases 1 and 2 are useful without Firebase. Phase 3 can start in parallel with phase 2 once phase 1's queue and `notifications` table exist.

---

## 12. Operator setup (for `docs/operations.md`)

1. Create a Firebase project (or use an existing Google Cloud project) and add a **Web app** to it. Copy the web config values.
2. In _Project settings → Cloud Messaging_, generate a **Web Push certificate** key pair and copy the public key (`FIREBASE_VAPID_KEY`).
3. Create a service account with the _Firebase Cloud Messaging API Admin_ role, download its JSON key, and give it to the server as a Docker secret (`FIREBASE_SERVICE_ACCOUNT_FILE`).
4. Set the variables from §4.5 on the server service and redeploy. The admin status card shows push as configured; send yourself a test.

Each install brings its own Firebase project. The public images contain no Firebase configuration.

---

## 13. Open decisions

- **Which events ship first.** This plan proposes all eight in §2. `repeater.unreachable`, `repeater.battery_low` and `edge.offline` give the most value and could ship alone in phase 2.
- **Defaults.** Everything is off except the share email, which keeps today's behavior. An alternative is to turn on `edge.offline` email for edge owners by default, since it is rare and always worth knowing.
- **Shared users and incident alerts.** This plan lets anyone who can view a repeater opt in to its unreachable and battery alerts. If owners should control that, add a per-grant "may receive alerts" flag.
- **Thresholds.** How long a repeater may stay quiet is set by each user (default 12 hours). The low-battery level (20%, cleared at 25%) and the 5-minute grace periods are fixed in version one. A per-repeater override of the quiet time (for example a solar site that sleeps overnight) would be a follow-up.
- **In-app inbox.** The `notifications` table is enough to show a bell with recent notifications later. Is it wanted in this round?
