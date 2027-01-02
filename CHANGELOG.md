# Changelog

Versions are `YY.MM.CC`: the year, the month, and the commit's number that month on `main` (see
`scripts/version.sh`). Every commit to `main` publishes images tagged with its version, `YY.MM`
(the newest that month) and `latest`. A GitHub release is a `vYY.MM.CC` tag on one of those
commits; its notes start with the section here headed with that version.

## Unreleased

### Upgrading

- Migration 0020 runs when the first new server replica starts: the outcome and progress of neighbor
  reads on `neighbour_snapshots`, the `neighbours` command, and `neighbours_enabled` on `repeaters`, on
  for every repeater. Back up the database first.
- Daily neighbor reads start by themselves for every trusted repeater, which adds a little traffic on
  the mesh.
- The neighbor map loads its images from OpenStreetMap in each viewer's browser, which so learns the
  area around the repeater. `MAP_TILE_URL` points at another provider, and `none` turns the images off
  ([operations](docs/operations.md#map-images)).

### Added

- Each repeater's page has a **Neighbors** section: the nodes it hears directly, as a list (signal, when
  last heard, distance and direction) and as a map with a line to each neighbor, styled by signal:
  strong (5 dB or more), fair, or weak (below −5 dB), and faded when not heard for a day. Neighbors are
  named and placed from the repeaters you manage and the contacts the owner's radios have heard; a
  repeater that is not shared with you keeps its name and place to itself.
- The table is read once a day per trusted repeater, at a time spread across the day, and on demand with
  **Refresh neighbors** (editors and up, once every 10 minutes). A read that stops part-way is resumed
  10 minutes later, up to three times.
- Reading the whole table needs an edge on protocol 5 and repeater firmware v1.9 or later. Otherwise the
  list holds only what fits in one reply, and the page says so.

### Fixed

- **Set up a device** shows erasing as a step of its own, which takes up to a minute. It stood at 0% for
  that long and looked stuck.
- When the server's answer with a new device's key is lost, **Try again** sets up the same edge. It made a
  second one of the same name.

## 27.01.06

The fourth release: a MeshCore device can be an edge itself and be set up from the browser, firmware for
radios on USB, and many fixes to commands, access and the phone layout.

### Upgrading

- Upgrade the server before the edges: it refuses an edge with a newer protocol than its own, and
  edges on a computer now speak protocol 6, and those in a device's firmware 7. Edges from protocol 2 on
  keep working. A refused edge tries again every hour.
- **Upgrade the edges too.** Some fixes are in the edge, and upgrading the server does not bring them:
  until an edge is upgraded it can send `erase` and `start ota` to a repeater more than once, leave a
  password from an unanswered CLI line in its log or outbox file, and lose results sent as its
  connection drops. Connected radios marks the edges that are out of date.
- Migrations 0016 to 0019 run when the first new server replica starts. Back up the database first.
- If someone changed a repeater's password from the CLI and the repeater did not answer, the new
  password may be in the edge's log and, until its results were delivered, in its outbox file. Migration
  0016 removes it from the database. Check old edge logs, and database backups you share.
- The Compose example in `deploy/` needs two new values in `.env`: `REDIS_PASSWORD` and
  `ATALAYA_VERSION`. See [Upgrading](deploy/README.md#upgrading). The development stack in `docker/`
  listens on this computer only; set `ATALAYA_DEV_BIND=0.0.0.0` to reach it from others.
- Someone who set a Wi-Fi password, MQTT password or token, alert key, bridge secret, read-only or web
  password, or private key from the CLI tab has it in the database, in the command history and the audit
  log. New ones are hidden (see Access and audit). Change those that matter: the audit log cannot be
  edited.

### Edges on a MeshCore device

- **A MeshCore device can be an edge itself**, with no computer next to it, once it runs a companion
  firmware with the Atalaya edge built in. Create an edge and pick **On a MeshCore device** for the lines
  to type on it. Its radio attaches itself when it first connects: there is nothing to add, test or confirm.
- **Set up a Heltec V4 from the browser.** Plug it into your computer and press **Set up a device** under
  **Connected radios**. Atalaya installs the firmware, writes your Wi-Fi, radio settings and a new API key to
  it over the cable, and waits until it is online, with its MQTT observer on if you want one. It keeps what
  is on the board or erases it, as you choose. The Wi-Fi password goes only to the device. It needs a browser
  that can use USB serial ports, such as Chrome, Edge or Firefox 151 on a computer, and Atalaya on https.
- **The device is managed from its edge's page**: battery, noise and packets, its radio, GPS, time zone and
  Wi-Fi settings, its MQTT observer and CLI on tabs, and a restart. Changes are read back, and risky
  ones ask for the radio's name first. Only the edge's owner can do this. The device's own
  `set atalaya.self` limits Atalaya to reading it, or to nothing.
- **It can be updated from there too.** The device looks for newer firmware a few minutes after it
  connects and then every six hours. Its page says when there is some, and **Update now** has the device
  download and install it, which takes it offline for about two minutes. The page follows along, and says why
  when it did not work. A new notification, **New firmware for a device**, tells you without opening the
  page; it is off until you turn it on. Firmware you built yourself does not update itself.
- **So is a radio attached to a computer's edge**, over USB or TCP, when its firmware takes CLI commands
  from the app (companion protocol 14 or later): the same status, settings, CLI and restart. Upgrade the
  edge for it. A radio with older firmware keeps the page it had.
- **It manages other repeaters like any edge**: enroll them through its radio, read and change their
  settings, use their console, follow their telemetry. `set atalaya.nodes off` on the device keeps
  Atalaya from using its radio for that.
- Like any companion radio, the device adds only repeaters to its contact list and replaces its oldest
  contact when the list is full. It is set each time it connects, unless its owner lets Atalaya only read it.
- The device publishes to the MQTT brokers you choose for its radio, next to those set on the device
  itself, which Atalaya leaves alone. Brokers it has no room for are refused with the reason.
- A radio you already use over USB or TCP can be moved to its own edge, with its repeaters, from the
  device's page.

### Firmware for radios on USB

- **Install firmware on a radio from its edge's page**, over the USB cable it is attached with: MeshCore's
  own companion releases, those of the MeshCore observer project, or a file you upload. It works for ESP32
  and nRF52 boards, and also when the radio does not start any more. Upgrade the edge for it.
- **Nothing is written before you have seen what it is.** Atalaya checks that the file is whole, that it is
  firmware for the radio's chip and that it fits, refuses repeater and Bluetooth builds, and asks you to
  confirm the board: a chip is on many boards, and the wrong board's firmware may not start. Test versions
  are marked. The page follows the install and says why when it did not work.
- **Observer firmware moves the radio to Wi-Fi.** Its USB port no longer talks to apps, so you enter a
  network, the edge has the radio join it, and Atalaya reaches it there from then on. The password is not kept.
  When the edge cannot reach it there, the page says at which address it is.
  Atalaya cannot install another kind of firmware on such a radio: use MeshCore's flasher for that.
- **Change the connection** of a radio you already have, when its address or port has changed or you moved
  it between USB and Wi-Fi. It keeps its repeaters. Before, it had to be removed and added again.
- **A radio on Wi-Fi that fetches its own firmware** says when there is newer, and **Update now** installs
  it, as for a device that is its own edge.
- The server asks GitHub for the list of releases when someone opens that window, and downloads the file
  they choose. Uploads work without that.

### MQTT observers

- **The services MeshCore observers know are a choice now**, such as MeshMapper and the Let's Mesh
  analyzers: the presets of the observer firmware, on an edge on a computer too. Pick one under
  **Add a known service** on the radio, or fill in the form on the MQTT brokers page with it. Two presets
  are left out, meshrank and mesh-chaun14, which work in ways Atalaya's brokers do not. Services
  whose observers share one public login come with it, as in the firmware; inwmesh, which gives each user
  a login, asks for it.

### Commands

- A command for an edge that stays offline now expires when its time is up, instead of leaving the
  repeater "reading" and its telemetry busy until the edge came back.
- What follows a command (saving the settings read, closing a settings change, recording a sample)
  is run again if it failed or the server stopped halfway, and one failure no longer holds up the
  others.
- A result that arrives after the server gave up is still taken for reads, settings changes,
  enrollments and CLI lines. A change shown as failed is corrected when it did go through.
- A settings change sent again after a reconnect keeps the repeater to itself for its whole time.
- An edge whose server replica crashed is marked offline after about 90 seconds, so its owner
  is told.

### Access and audit

- **Only a repeater's owner can send `password`, `setperm` and `erase` from the CLI.** Admins could
  use them to take the repeater over, and removing their access did not undo it. They keep the rest
  of the CLI, `start ota` included. A line that starts with a tag (`ab|`) is refused, since the
  repeater would skip it.
- **More secrets are hidden** in stored CLI lines, replies and audit entries: the read-only and web
  passwords, the private key, the bridge secret, and on observer firmware the Wi-Fi password, MQTT
  passwords and tokens, the alert key and the Atalaya key. Before, only the admin and guest passwords were.
- Only the owner can `set` a repeater's `prv.key`, `web.password` or `atalaya.*` from the CLI, and
  confirms it with the repeater's name: these hand the repeater over too.
- **Editors can no longer change TX power, repeating or the flood hop limit**, which can cut a
  repeater off. Admins and the owner confirm these with the repeater's name, as from the CLI.
- Site admins can no longer sign in as another user, and accounts change only through the Users
  page: `/api/auth/admin/*` is closed. Before, those requests skipped the audit log and the check
  that keeps the last site admin.
- The audit check reports when the newest entries were removed. The
  [operations guide](docs/operations.md#what-the-audit-log-proves) says what the log can and cannot
  prove.
- A password reset asked for by anyone always sends the one-hour reset email. Only a site admin can
  send the 72-hour setup link.
- Editors no longer see other people's IP addresses in a repeater's activity export, and someone who
  may not share a repeater no longer learns whether an account exists.
- The server keeps at most 1,000 heard nodes per radio and one progress entry per step of a
  command.

### Repeaters

- **Power saving** can be turned on and off under Device Settings, for repeaters on firmware v1.12 or
  later. It shows "Not read" until the repeater's settings are read again. A board that cannot sleep
  says so when you turn it on.
- **Device Settings has tabs:** General, Radio, Routing, Timing and History, instead of one long page.
  Edits stay when you switch, each tab counts its unsaved ones, and they are reviewed and saved
  together. A tab has its own address, so it can be linked to and stays open after a reload.
- A repeater's latitude and longitude are shown as you entered them. The repeater keeps them exactly but
  prints them rounded, so 33.00007 came back as 33.0000686 and the change as "Read back differently".
  Coordinates read before the upgrade are corrected at the next read of the settings.
- **A repeater's coordinates can be set on a map**, with Set on a map under Device Settings. Drag the map
  until the pin marks the place. Without coordinates it opens where your device is, if you allow it. For
  privacy, choose a point near the repeater, not the exact spot. While the map is open, your browser loads
  its images from OpenStreetMap, which so sees your address and the area shown. `MAP_TILE_URL` points at
  another provider, or turns the map off; see [Map images](docs/operations.md#map-images).
- On a phone, a repeater's sections are a drop-down instead of a list that filled the screen above the
  page. The menu cuts a long repeater name to one line, and the page's heading now wraps one that has
  nowhere to break instead of running off the side.

### Data and notifications

- Old records are removed every night: commands of scheduled telemetry after 7 days, other commands
  after a year, notifications and the record of emails after 90 days. Commands that settings history
  refers to stay. `ATALAYA_KEEP_*` changes these; see
  [What is kept](docs/operations.md#what-is-kept). **To keep commands longer, set it before
  upgrading.**
- Each repeater has a battery type: lithium-ion (as before), LiFePO4, or none. A LiFePO4 pack no
  longer shows as nearly empty with an alert that never ends. Set it under Device Settings.
- The one-year chart shows every day that has samples. Days before the summary was last rebuilt were
  missing; they are filled in within an hour of the upgrade.
- An email is not sent again because recording it failed, and one the provider refuses for good is
  tried once.
- Times in notifications are in your browser's time zone, and written as it writes dates, when Time
  zone and Dates and numbers under Profile & account are left on Automatic. They were in UTC, with
  British dates. This starts once you have opened Atalaya after the upgrade; notifications already sent
  keep their text.
- Quiet hours that end at a time the clocks skip end after the gap instead of an hour early.

### Interface

- The bell lists your notifications of the last 90 days and counts the new ones. It shows what you
  chose to get by email or push, and only about things you can still see.
- A page that fails, or is not there, says so in the app's design with a way on. A button, switch or
  menu that could not save says so and goes back, instead of taking the page down.
- Signing in blames the password only when it was refused, not when the server fails or is not
  reached.
- Adding a repeater stays open when the login could not be sent, and the next try only logs in.
- Destructive actions ask in the app's own dialog, which says what happens. Removing an MQTT broker
  now asks too, naming the radios that stop publishing to it.
- "5 minutes ago" keeps counting while a page is open.
- Browser tabs and bookmarks show Atalaya's icon.
- Dates and numbers follow your browser's language settings, or what you pick under Profile &
  account. Emails do too.
- Keys and commands can be copied on a server without HTTPS. Where the browser refuses, the text is
  selected for you to copy.
- Pages load less: what each radio has heard is loaded when you add a repeater, and a page reloads
  only for changes to what it shows, at most once a second.
- Charts give their lowest, highest and latest values to screen readers, the region editor names each
  region's level and parent, and long names wrap instead of being cut off.
- On a phone, the main menu opens from a button in the top bar, over the page. The menu, the bell and the
  account button took three rows above every page; now they share one. The menu also lists your
  connected radios there, which only wider screens showed.
- Pages fit a phone: the users, edge, Paths and Activity tables scroll in their own box instead of
  widening the page, the telemetry charts shrink to the screen, and each region scope's name has a
  line of its own above its controls. A long USB port name on an edge's page wraps.
- **Rotate key**, **Revoke** and **Delete edge** on an edge's page are as high as the buttons beside them
  and on other pages.
- A long CLI log can be scrolled with the keyboard.

### Edges

- The health check fails for a radio that never connects. Each try to reconnect used to start its
  grace period over.
- A password in a `password` or `set guest.password` line no longer appears in an error, the log or
  the outbox when the repeater does not answer. The server removes it for older edges.
- `erase` and `start ota` are never sent twice. Every other line is sent at most 4 times; it could be
  16 when nothing was confirmed.
- CLI lines carry a tag that the repeater repeats in its reply, so a late reply is never taken for
  the answer to the next line.
- Results are kept until the server confirms them, so those sent as the link died are delivered
  after the edge reconnects. A large backlog is sent at a pace the server accepts.
- Edges speak protocol 6. They can read a repeater's neighbor table in pages (repeater firmware
  v1.9 on), and can stop reporting the nodes heard by a radio that is only an observer. This
  server does not ask for either yet.
- An edge that is older than the server is marked **Out of date** under Connected radios, and its page
  says what it lacks and how to upgrade it. An edge the server refuses, because it is too old or newer
  than the server, no longer just looks offline: its page says why. A repeater's Paths section says
  when the edge is too old to set a path.
- Only a change worth upgrading an edge for marks it, not every release: a new protocol version, or a
  new edge revision, which edges now report.
- Settings and Connected radios show the version the server runs.
- A new edge's key is shown with a choice of ways to start the edge: the `docker run` command, or a
  Docker Compose file to copy and paste.
- A radio on USB that had been left unread no longer fails its test or its first connection: the edge drops
  what waited in the port before it asks the radio anything.

### Deployment

- The Compose example runs the version you name instead of the newest build, with fixed versions of
  TimescaleDB, Redis and Caddy. Redis asks for a password.
- Setting `ATALAYA_DOMAIN` for HTTPS is enough for the server to see each client's own address.
  Behind another proxy, it logs a warning when `ATALAYA_TRUSTED_PROXIES` was forgotten.
- A server on another port than 3000 no longer asks port 3000 for the page an action leads to.
- Every commit on `main` is published, also when several merge at once, and `latest` and `YY.MM`
  always end at the newest.
- There is a [security policy](SECURITY.md) and a [contributing guide](CONTRIBUTING.md).

### License

- Atalaya is now licensed under the [Apache License 2.0](LICENSE). Derivatives are welcome; they keep
  the credit in [NOTICE](NOTICE).

## 26.12.41

The third release: notifications by email and push, a menu for each repeater's sections, and a
chart of the packets a repeater failed to receive.

### Upgrading

- Migrations 0012 to 0015 run when the first new server replica starts. Back up the database first.
- Upgrade edges after the server. Older edges keep working, but do not send the receive error
  count.
- Push notifications are off until the six `FIREBASE_*` settings are set. See Push notifications in
  the [operations guide](docs/operations.md#push-notifications).

### Notifications

- A new Settings → Notifications page (also in the account menu) lets each person choose which
  notifications they get by email. Every notification email says why it was sent and has a link
  to stop that kind of email, plus a one-click unsubscribe header that mail apps show as a button.
  Unsubscribing asks first in the browser, so link scanners cannot turn emails off.
- The email when a property or repeater is shared with you is now the first notification. It
  stays on by default, can be turned off, and is no longer sent if your access was removed before
  it went out. Notifications are queued and retried, and each one is sent once.
- Changing a notification setting or unsubscribing is recorded in the audit log.
- New notifications, each off until you turn it on:
  - **A repeater stops answering:** it has not answered for the time you choose (12 hours by
    default, from 2 hours to 7 days), while its radio and edge were online and its readings got no
    reply. Each person sets their own time. Everyone who was told hears when it answers again.
    A heard advert does not count as an answer.
  - **A repeater's battery is low:** 20% or less, and again when it is back to 25%.
  - **An edge goes offline:** after 5 minutes, so restarts and short drops send nothing, and
    again when it reconnects. Its radios and repeaters are not announced separately.
  - **A radio disconnects:** after 5 minutes on an online edge, and again when it reconnects.
  - **Someone changes a repeater's settings**, for those who can see them, naming the settings
    but not their values; and **your settings change does not take**, when it was only partly
    applied or not at all.
  - **The audit log check fails**, for site admins, at most once a day.
- Times in notification emails are written in your time zone.
- **Push notifications** through Firebase Cloud Messaging, when the server is set up for it
  (see the operations guide). Turn push on in each browser from Settings → Notifications, then
  choose which notifications to get by push next to email. Your devices are listed there, with
  Remove and a test notification. A problem and its recovery replace each other on a device.
- Atalaya can be added to a phone's Home Screen, which iPhone and iPad need for push.
- Signing out stops push to that browser, so the next person to use it does not get your
  notifications.
- **Mute a repeater or an edge** from its page: you hear nothing about it on any channel. Muting
  an edge covers its radios. Your mutes are listed in Settings → Notifications, with Unmute.
- **Quiet hours:** push notifications wait until they end, then arrive as one summary. Email is
  still sent at once. Set them on your own clock.
- **Limits:** at most 20 push notifications in 10 minutes and 30 emails an hour. Push beyond
  the limit is summarized when the 10 minutes end; email beyond it arrives as one digest at the
  end of the hour.
- Notifications older than 90 days, and push devices not seen for 60 days, are removed nightly.

### Repeater page

- Picking a repeater turns the middle column into its menu: Telemetry, Device Settings, Paths, CLI,
  Activity and Sharing, with All repeaters to go back. It replaces the tabs, and existing links to
  them still work. The main menu folds to icons while a repeater is open, and can be opened again.
- Current state and the location map show with Telemetry only. Command history moved to Activity,
  and Remove repeater to Device Settings.
- The Telemetry section charts receive errors: packets the repeater's radio heard but could not read.
  The edge dropped the count from the repeater's status reply, so it was never stored. It is
  recorded from the first reading after the edge is updated, on firmware that reports it. The
  Errors chart is unchanged: it shows the firmware's fault flags, not packets.

## 26.12.35

The second release: how radios reach each repeater, region scopes, MQTT observers, settings only
some boards have, retries for every command over LoRa, and times on each viewer's own clock.

### Paths to repeaters

- Every path a radio uses to reach a repeater is recorded with how commands along it went. After
  two commands in a row get no reply, the next one switches to the known path with the best
  success rate it has not tried yet, and floods once none is left. A radio never gives up a stale
  path by itself, and a flood's reply does not always teach it the best one.
- A new Paths tab on the repeater page shows the current path and every known path, with hops
  named where the radio knows them. Editors can test the path now, flood next time, choose a path
  for the next command, add one by hand, or forget one.
- Path hash size, 1-, 2- or 3-byte hop hashes, can be set for a radio on the edge page and for a
  repeater (firmware v1.14 or later) in its Device Settings. The edge sets a radio's size each time
  it connects. Paths are recorded at their own size, and the Paths tab shows it.
- Settings with a list of choices show the choice's name instead of its raw value in the settings
  summary and the change history.

### Repeater page

- A telemetry request on its way shows on the Telemetry tab for everyone who can see the
  repeater (Waiting, whose request or the scheduled reading, and when it was sent), and Request
  telemetry stays off until it is back. Before, only the owner's page heard about the request, and
  someone the repeater is shared with learned it was still running only by asking again.
- Times show on the viewer's own clock: the browser tells the server its time zone in a cookie,
  and pages format times in it (command and change history, activity, CLI log, telemetry gaps
  and chart dates, the radio page, users and the audit log). Until the browser has said, times
  are in UTC.
- Profile & account has a Time zone setting: Automatic (the browser's) or any zone. It decides the
  clock pages show and the times in the repeater activity CSV, written as ISO 8601 with the
  zone's offset (2026-12-18T18:08:35.250-06:00; UTC stays as before). Migration 0011 adds
  users.time_zone.
- A map beside the current state shows where the repeater is, with the other repeaters of its
  property around it to scale. It is drawn from the coordinates alone, with no map service, so no
  one else learns where the repeaters are. It shows only to people who can read the settings, and
  plots only the neighbors whose settings they can read too. Farther neighbors are named with
  their distance and direction. Distances are measured on the globe, so they read the same from
  either repeater.
- Every command to a repeater tries each step again when it gets no reply: after 5 seconds, up to
  3 more times. This covers reading and changing settings, logins, enrollment, status checks,
  telemetry, adverts and CLI lines. Over LoRa one lost packet was enough to fail a command. A step
  the repeater answers with an error is not tried again, and neither is a reboot, `erase` or
  `start ota`: a repeater doing those does not reply, so sending them again could repeat them.
  Commands have more time to allow for the retries (a CLI line 150 seconds, enrollment 5 minutes).
  When a command runs out of time while trying again, it reports why the last try failed.
- Enrolling with a wrong admin password takes longer to report: the repeater ignores it, which
  looks like a lost reply, so it is tried again first.
- Reading a repeater's settings asks its board too (the `board` command, e.g. "Heltec V4.3 OLED").
  The board shows beside the firmware and decides which board-only settings are read and offered.
  On the first read after adding a repeater, those settings are read straight after.
- New settings in the Radio group: Boosted RX gain (`radio.rxgain`, every board) and Front-end RX
  gain (`radio.fem.rxgain`, the LNA on Heltec V4 boards that can switch it). A radio without the
  hardware is shown as unsupported: its "Error: unsupported" reply no longer counts as a failed
  read.
- Current state on the repeater page follows the design: the board and firmware with a drawing of
  the board, then the latest telemetry (battery and charge, temperature, uptime, last RSSI and SNR,
  noise floor, hops, queue, packets received, last heard). Everyone who can see the repeater sees
  it; the radio settings it showed before are on the Device Settings tab.
- Re-read settings moved from the top of the page to the Device Settings tab, beside when the
  settings were last read.
- The Telemetry tab has a Request telemetry button for a reading now, outside the schedule. Editors
  and above can use it. The reading is recorded like a scheduled one.
- Re-reading settings and requesting telemetry by hand wait a minute between requests to the same
  repeater, whoever asks: each step already tries again after no reply, so asking sooner only adds
  traffic on the mesh. The button counts down the wait.
- The add repeater button sits right after the last repeater in the list. When the list is taller
  than the window, it stays at the window's bottom edge. It used to sit at the bottom of the page,
  out of sight once telemetry made the page long.

### Region scopes

- Device Settings has a Regions section for a repeater's region scopes (firmware v1.10 or later).
  The regions show as an outline, each indented under its parent as the `region` command prints
  them, with a switch for whether floods are allowed and a choice of home region. Regions can be
  added, renamed, removed with what is inside them, and moved in or out a level. Saving sends only
  the `region` commands the change needs, then `region save`, and reads the tree back.
- The default scope, for the floods the repeater starts itself, can be set to any listed region that
  allows floods, or to none.
- The review before saving and snapshot comparisons list region changes in words, such as "Add
  coast under west, allowing floods". The change history sums them up, such as "2 regions → 3
  regions · home coast".
- A change that sends many commands gets more time, up to 10 minutes.
- A region list too long for the repeater's 159-character reply is shown as unreadable, to be
  changed with the CLI.

### MQTT observers

- A companion radio can publish every packet it hears to MQTT brokers, in the format MeshCore
  observers use, for services such as CoreScope. Brokers are added once under **Settings → MQTT
  brokers**; on the edge's page each radio gets a region (an airport code, or `TEST`) and the
  brokers it publishes to, with each broker's state. Packets, raw packets and a retained status
  (offline as the last will) are published.
- Brokers take no login, a username and password, or a MeshCore auth token. A token is signed on
  the radio by its own key for every connection, so nothing is stored. A password is stored
  encrypted, never shown again, and sent only to the edges of radios that use it.
- A radio whose firmware will not finish signing (some forks answer the first signing command
  and then stop answering for a while) is asked once; its token brokers then say why, and it is
  not asked again until its firmware changes.
- `ATALAYA_ALLOWED_MQTT_HOSTS` limits the brokers an edge may reach.
- The edge protocol is now version 3. The server still accepts edges of the first release, which
  publish nothing until they are updated; edges older than that are refused.

### Server

- When a scheduled telemetry collection fails on the mesh (no reply or an error, after the edge's
  step retries), it is asked again 5 minutes later, at most twice; then the repeater waits for its
  next interval, which starts the count again. Each try is recorded as a sample, so the chart
  shows the misses. Manual requests and an offline edge or radio are not followed up.
- The sign-in and password reset pages are light, like a new account, instead of following the
  device: signing in on a dark-mode device no longer switches the page from dark to light.
- Forms submitted before the page's scripts load (a slow proxy, a failed download) no longer put
  their fields in the address. Sign-in, password reset, broker passwords and CLI lines could end
  up in the URL, and so in browser history and proxy logs. Every form now posts, and a test keeps
  it that way.
- Each edge's messages are handled in the order the edge sent them. Out of order, a radio could
  be shown as connecting after its edge reconnected, though it was connected.
- The nodes a radio has heard are listed most recently heard first, 25 at a time, with a search
  by name or key and a filter by type. A full contact list made the radio's page hundreds of rows
  long.

### Edge

- A radio with a large contact list (a few hundred contacts with long names) no longer drops its
  link right after connecting. The edge sent its contacts to the server in one message, which was
  over the size limit; it now splits them by size.
- The edge closes a radio link that failed before opening the next one. It used to leave it open,
  and a companion that serves one client then dropped the newer link: the edge reconnected about
  once a second, which can leave a companion answering no one until it is restarted.
- The delay between reconnects keeps growing while each link drops right after it opens, and
  starts over only after a link that stayed up for 30 seconds.
- The edge checks its radios every 30 seconds. A radio that has sent nothing for 30 seconds is
  asked for its battery; if it does not answer within 10 seconds, the edge drops the link and
  reconnects, rather than failing every command on a link whose radio no longer listens.
- The edge's health endpoint shows each radio's state, since when, and when it last sent
  anything. A radio down for longer than `ATALAYA_HEALTH_RADIO_GRACE` seconds (600 by default; 0
  turns this off) makes the health check fail, so Docker Swarm restarts the edge.
- Adding a repeater the radio has not heard says whether the radio refused the contact (its
  list may be full) or did not answer.
- A login or CLI command the radio does not confirm sending within 15 seconds is sent once more,
  if the radio still answers. A companion busy on the air can miss the confirmation; one that has
  stopped answering still fails at once.
- The edge no longer keeps its list of radios on disk. The server sends it each time the edge
  connects, so radios connect once the server is reached. A `radios.json` left by an older version
  is deleted.
- The `/data` volume is optional, and the image no longer declares one. It holds only results not
  yet delivered, so they survive a restart; without it they wait in memory. The edge starts with a
  read-only root filesystem and no volume.
- When a radio hears a node it has no contact for, its whole contact list is now reported in one
  message. It was one message per contact, and with a few hundred contacts the server closed the
  connection for sending too many messages, several times an hour.
- Each companion radio is set, whenever the edge connects to it, to add only repeaters to its
  contact list and to replace its oldest contact when the list is full. Both settings live on the
  radio. Firmware without per-type auto-add is left as it is, and the edge page says so.

## 26.12.18 — the first release

The first release: configuration management and telemetry history for MeshCore repeaters.

### Server

- Sign-in with usernames, with no sign-up. The first admin is created at startup, and site admins
  create accounts and send setup links by email (Postal).
- Edges with hashed, rotatable and revocable keys. Commands reach an edge through any replica,
  queue while it is offline and replay when it returns.
- Radios over USB or TCP, tested and confirmed before use. Simulated radios are available for
  demos.
- Repeater enrollment. The admin password is used once and never stored, and the radio is added to
  the repeater's access list, so later logins need no password.
- Device settings read into versioned snapshots, changes applied field by field with read-back
  verification, conflict detection, and a settings history with comparison.
- Telemetry collected on a per-repeater schedule into TimescaleDB, with gap samples and charts
  from 24 hours to a year.
- Properties, and sharing with Viewer, Editor and Admin roles.
- Light and dark themes, or match the device, chosen per user in account settings.
- Metric or imperial units, chosen per user in account settings: temperature in °C or °F.
- A remote CLI for owners and admins. Dangerous commands need the repeater's name typed, and
  passwords are redacted everywhere.
- A hash-chained, append-only audit log, checked every night, with per-repeater activity and CSV
  export.
- OpenTelemetry traces and metrics over OTLP (opt-in).
- Security hardening: a nonce-based CSP, per-user rate limits in Redis, a per-edge message limit,
  trusted-proxy client addresses, and read-only, capability-free containers. See
  [docs/security-review.md](docs/security-review.md).

### Edge

- One edge serves several radios, keeps an outbox across restarts, and has an optional TCP host
  allowlist.
- Multi-arch image (amd64, arm64) that runs read-only. See the
  [Raspberry Pi guide](docs/edge-raspberry-pi.md).
- Copes with slow, busy companions: it waits up to 15 s for the radio to confirm each send, and
  retries an enroll or login step once when its reply is lost on the air. Tested against an
  openHop repeater-companion over TCP.

### Operations

- [Operations guide](docs/operations.md): configuration, load balancing, backups, upgrades,
  observability.
- [Docker Compose example](deploy/README.md) for one host: server, TimescaleDB, Redis, optional
  HTTPS through Caddy, an optional edge, and backup and restore.
- [Load test](docs/load-test.md): 500 edges and 5,000 repeaters on two replicas.
- Runtime images hold only Node and Atalaya: no npm, corepack or Yarn, and no build or test tools.
- Images are signed with cosign (keyless) and carry an SBOM and SLSA provenance. Releases fail on
  fixable HIGH or CRITICAL vulnerabilities.
