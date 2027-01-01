# Security review, v1.0

Reviewed 17 December 2026, before the first release. It covers the server, the edge client, the
edge protocol and the container images. Anything fixed during the review is marked **fixed**, and
anything accepted is marked **accepted**, with the reason. [A second look](#december-2026-a-second-look)
found that the first had been too kind to the audit log and to how passwords are handled; the table
below says what holds now.

To report a problem, see the [security policy](../SECURITY.md).

## What Atalaya protects

- **Control of repeaters.** Anyone who can issue commands through an edge can reconfigure or
  reboot repeaters on a mesh that other people rely on.
- **Repeater admin passwords.** They live on the radios. The server and the edge never store them.
- **MQTT broker passwords.** Stored encrypted, shown to no one, and sent only to the edges that
  publish to the broker.
- **Accounts, edge keys and the audit trail.** The audit trail is what an operator relies on to
  find out who changed what.

## Design controls

| Area               | Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in            | Better Auth with usernames, no sign-up. Accounts are created and changed only through the Users page (Better Auth's own admin endpoints are closed, and no one can sign in as someone else), and the first admin password is generated at startup. Passwords are hashed with scrypt. Sign-in is rate limited per IP through Redis. Session cookies are `HttpOnly` and `SameSite=Lax`, and `Secure` over HTTPS.                                                                                                                                                                                                            |
| Authorization      | Every Server Action and route starts by resolving the session (`actionCtx`, `requireUser`, `requireSiteAdmin`). Repeater access goes through `requireRepeater(ctx, id, capability)`. A missing role gives "not found", so a probe learns nothing. Capabilities are tested in `packages/auth-policy` (31 tests).                                                                                                                                                                                                                                                                                                           |
| Repeater passwords | A password the user enters is sealed with AES-256-GCM, bound to the command id. It is unsealed only on the replica that holds the edge, and sent once in `credential.set` just before its command. The edge keeps it in memory for that one command. Stored command operations are redacted by the driver, and replies and errors that echo a password (`password …`, and `get` or `set` of a setting that holds a secret, such as `guest.password` or `wifi.pwd`) are redacted on the edge, and again on the server for older edges, before they are stored, logged or shown.                                            |
| Edge keys          | 256 random bits. Only a SHA-256 hash and an 8-character prefix are stored, and the key is shown once. Revoking or rotating a key closes the edge's connection within a second on every replica. Failed handshakes are limited per IP (429).                                                                                                                                                                                                                                                                                                                                                                               |
| Edge protocol      | Every frame is validated against a zod schema and is at most 64 KiB (`maxPayload`). Binary frames are refused. Every message an edge sends (results, acks, test results, link status, discovered nodes, trust reports) is matched against rows that belong to that edge, so an edge cannot report on another edge's commands or radios.                                                                                                                                                                                                                                                                                   |
| Remote CLI         | Only owners and admins of a repeater can use it, and only the owner can send `password`, `setperm`, `erase`, and `set` of `prv.key`, `web.password` or `atalaya.*`. Lines are a single printable line of at most 160 characters. Dangerous commands (`reboot`, `erase`, `set tx`, …) need the repeater's name typed, as do the same settings in the form, which editors cannot change, and each user may send 30 lines a minute. The console of a device that runs the edge itself is for the edge's owner alone, under the same rules, and the device refuses lines that would move it to another server or turn it off. |
| Audit              | `audit_events` is append-only (a trigger rejects UPDATE and DELETE) and hash-chained. The whole chain is checked every night, with the newest entry of the last check, and site admins can check it on demand. It shows changes made through the application or by accident. It is no proof against someone with the database password: see [What the audit log proves](operations.md#what-the-audit-log-proves).                                                                                                                                                                                                         |
| Browser            | A nonce-based CSP with `strict-dynamic`, no inline script, `frame-ancestors 'none'`, `form-action 'self'`, HSTS over HTTPS, `nosniff`, a strict referrer policy, COOP and CORP `same-origin`, and a Permissions-Policy that denies the camera, microphone, USB and serial, and allows geolocation to this site only (the location picker). Server Actions check the Origin header (Next.js).                                                                                                                                                                                                                              |
| Containers         | Non-root (`node`, uid 1000). tini runs as PID 1. Both images run with a read-only root filesystem and no Linux capabilities (verified). Multi-arch images get signatures, an SBOM, provenance and a vulnerability scan in CI (see the release workflow).                                                                                                                                                                                                                                                                                                                                                                  |

## Findings

### 1. Client IP addresses could be spoofed (fixed, medium)

The edge gateway, Better Auth's rate limiter and the audit log all took the client address from
the leftmost `X-Forwarded-For` entry, and the client chooses that entry. A client could avoid
the per-IP limits on sign-in and edge handshakes by changing the header on each request, and
could write any address into the audit log.

**Fix.** `server.ts` now settles the address once per request and upgrade
(`src/server/client-ip.ts`). It trusts only the hops that `ATALAYA_TRUSTED_PROXIES` declares
(default 0, which ignores the header), rewrites `X-Forwarded-For` to that one address, and drops
`X-Real-IP`. Tests are in `test/security.test.ts`. Behind a load balancer, operators set
`ATALAYA_TRUSTED_PROXIES=1`; see [operations](operations.md).

### 2. A connected edge could flood the server (fixed, medium)

Frames were size-limited but not rate-limited. A stolen or misbehaving edge key could send
thousands of valid frames a second, each one a database write (for example `node.advert`
upserts). A repeated `hello` re-sent the radio set and replayed pending commands each time.

**Fix.** Each connection has a token bucket: 300 frames in a burst, then 100 a second. Beyond
that the connection is closed with a new close code, 4429, and the edge reconnects after its
backoff. A second `hello` on one connection closes it with 4400. Real edges send a few frames a
second; the load test stayed far below the limit. Tested in `test/gateway.test.ts`.

### 3. No server-side limits on sharing, exports or SSE streams (fixed, low)

The CLI had a limit kept in each replica's memory. Invitations, CSV exports and event streams
had none.

**Fix.** There is one Redis-backed limiter for all replicas (`src/server/rate-limit.ts`):

| What                          | Limit                                                |
| ----------------------------- | ---------------------------------------------------- |
| CLI lines                     | 30 per user per minute                               |
| Activity CSV exports          | 10 per user per minute (HTTP 429 with `Retry-After`) |
| Share invitations             | 30 per user per hour                                 |
| Event streams (`/api/events`) | 12 open per user per replica                         |

### 4. No Content Security Policy (fixed, low)

The app sent security headers but no CSP, so an XSS bug would have had no second line of defense.

**Fix.** A per-request nonce CSP is set in `src/proxy.ts` (see the table above). Checked in the
browser: every script carries the nonce and the console shows no violations.

### 5. Containers ran with default privileges (fixed, low)

**Fix.** tini runs as PID 1, so SIGTERM reaches Node and a shutdown hands edges to other
replicas. The compose file runs both images `read_only` with a tmpfs `/tmp`,
`cap_drop: [ALL]` and `no-new-privileges`. The operations guide recommends the same.

### 6. A failed bus message logged its whole payload (fixed, informational)

A command message carries its sealed operations. They are encrypted, but the log line had no
need for them, and now records only the message type and command id.

### 7. TCP radios can point at any host on the edge's network (accepted, with a control)

A radio's TCP transport takes any host and port, and the edge connects from the network it runs
on. Only the owner of an edge can add radios to it, so this gives a user no reach beyond their
own network. The edge then speaks only the MeshCore companion protocol.

Edge operators who want a tighter boundary set `ATALAYA_ALLOWED_TCP_HOSTS` (host names, IP
addresses and IPv4 CIDR ranges). The edge then refuses any other host before opening a socket.
The [Raspberry Pi guide](edge-raspberry-pi.md) recommends it. Unset, any host is allowed, which
keeps the first setup simple.

### 7a. Observers publish to any broker the owner names (accepted, with a control)

A radio's observer connects from the edge to the brokers its owner chose, and sends there what the
radio hears on the mesh, which is public on the air. As with TCP radios, only the edge's owner
chooses, so this gives a user no reach beyond their own network. Broker passwords are sealed in
the database (AES-256-GCM, a key derived from `BETTER_AUTH_SECRET` apart from the relay key, bound
to the broker's id), never returned to the browser, left out of audit entries, and redacted in
edge logs. Token logins store nothing: the radio signs each token with its own key, which never
leaves it. Operators who want a tighter boundary set `ATALAYA_ALLOWED_MQTT_HOSTS`. A MeshCore device that runs the edge itself stores the passwords of the brokers it is given, so that it
keeps publishing without Atalaya. Its flash is not encrypted: someone holding the device can read them.

### 8. esbuild advisory GHSA-67mh-4wv8-2f99 (accepted)

`pnpm audit --prod` reports one moderate advisory. esbuild ≤ 0.24.2 reaches us through
`better-auth → drizzle-kit → @esbuild-kit`. The issue affects esbuild's development server,
which Atalaya never runs. It will go away when Better Auth updates drizzle-kit.

### 9. Edge-reported data is trusted for display (accepted)

Telemetry, discovered node names and CLI replies come from the edge, and from the mesh behind
it. They are validated for shape and size and rendered as text (React escaping, plus CSV formula
defusing in exports), but their content is believed. A hostile edge owner can only falsify
readings about their own repeaters.

## December 2026: a second look

An outside review of the public repository, and a check of each point, led to these fixes:

- **Better Auth's admin endpoints were reachable.** A site admin could sign in as another user or
  change accounts without an audit entry. They are closed.
- **A repeater password could be kept in plain text.** When a `password` line got no reply, the error
  quoted it, in the edge's log, its outbox and the database. Both sides redact it now, and a migration
  cleans stored errors.
- **Editors could cut a repeater off** through TX power, repeating and the flood hop limit. These need
  the admin role and the repeater's name.
- **The audit check missed entries removed from the end.** It remembers the newest entry of the last
  check. What it still cannot show is now written down.
- **A resend could repeat a dangerous command.** `erase` and `start ota` are sent once, every other
  line at most four times.
- **An edge could fill the database** with heard nodes or progress entries. Both have limits, and old
  records are removed.
- **Editors saw other people's IP addresses** in the activity export, and sharing revealed whether an
  account exists.
- **The example deployment** left Redis without a password, put everyone behind Caddy's address in the
  rate limits unless a setting was added by hand, and followed `latest`.

- **An admin could take a repeater over.** Its CLI let them change the admin password or the access
  list, or erase it, and taking their role away did not undo that. Those lines are now the owner's.

Accepted for now: any admin of a repeater can use the rest of its CLI, which can also update its
firmware and take it off the air, so give that role only to people you would trust with the repeater.

## Checked with no finding

- CSRF: Server Actions check the Origin header. The GET routes (`/api/health`,
  `/api/events`, `/api/repeaters/[id]/activity.csv`, `/api/edge/v1/firmware/[sha256]`) change nothing.
- Firmware files: only a radio's owner can upload, choose or install one. A release's file must have the
  SHA-256 that GitHub lists, and comes from two fixed repositories. The edge gets a file only with its key
  and for one of its own radios, and checks its SHA-256 again. The upload route takes only
  `application/octet-stream`, which a page elsewhere cannot send for a user. A Wi-Fi password for the radio
  is hidden in the stored command and in the audit log.
- `/api/health` reveals only whether PostgreSQL and Redis answer: no versions and no errors.
- Secrets in logs: pino redacts passwords and the cookie and authorization headers. The edge
  and the MeshCore driver never log operations, CLI lines or `credential.set`.
- A user who loses access mid-session is refused on their next action: every action re-checks
  the role.
- Edge key comparison is constant-time (`timingSafeEqual`).
- Migrations run under an advisory lock, so replicas starting together do not race.

## Before and after each release

- CI fails pull requests and `main` on Trivy findings rated HIGH or CRITICAL that have a fix
  available.
- `pnpm audit --prod` before tagging, with any new advisory triaged here.
- Re-run the load test when the protocol or the command path changes.
