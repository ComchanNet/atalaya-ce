import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import pg from "pg";
import { startStack, type Stack } from "./stack";

// One person's first hour with Atalaya, a step per test. Each needs the ones before it.
test.describe.configure({ mode: "serial" });

let stack: Stack;
let page: Page;
let edgePath = "";
let repeaterPath = "";
/** What the browser complained about: a hydration mismatch, a blocked script, an exception. */
const complaints: string[] = [];

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  stack = await startStack();
  const context = await browser.newContext({ baseURL: stack.url });
  page = await context.newPage();
  page.on("pageerror", (e) => complaints.push(`${page.url()}: ${e.message}`));
  page.on("console", (m) => {
    // Failed requests are logged by the browser too; the tests that cause them check the page.
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource"))
      complaints.push(`${page.url()}: ${m.text()}`);
  });
});

test.afterAll(async () => {
  await page?.context().close();
  await stack?.stop();
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(stack?.logs());
  if (barriers.size) console.log(`found by axe so far:\n${[...barriers].join("\n")}`);
});

/** What axe found, on every page and dialog of the story; the last test expects none. */
const barriers = new Set<string>();

async function accessible(within = "html") {
  const { violations } = await new AxeBuilder({ page })
    .include(within)
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const { pathname, search } = new URL(page.url());
  for (const v of violations)
    for (const n of v.nodes)
      barriers.add(`${v.id} at ${pathname}${search}: ${n.target.join(" ")} ${n.html} ${n.failureSummary}`);
}

test("signs in, and says what is wrong when it cannot", async () => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in/);
  await accessible();
  // Its icons are served before signing in.
  for (const [path, type] of [
    ["/icon.svg", "image/svg+xml"],
    ["/favicon.ico", "image/x-icon"],
  ] as const) {
    await expect(page.locator(`link[rel="icon"][href^="${path}"]`).first()).toBeAttached();
    const res = await page.request.get(path, { maxRedirects: 0 });
    expect([res.status(), res.headers()["content-type"]]).toEqual([200, type]);
  }
  const user = page.getByLabel(/username/i);
  const password = page.getByLabel("Password", { exact: true });
  const submit = page.getByRole("button", { name: "Sign in" });

  await user.fill("admin");
  await password.fill("not the password");
  await submit.click();
  await expect(page.getByText("The username or password is incorrect.")).toBeVisible();

  // A server that fails or is not there is not a wrong password.
  await page.route("**/api/auth/sign-in/**", (r) => r.abort());
  await submit.click();
  await expect(page.getByText(/could not be reached/)).toBeVisible();
  await page.unroute("**/api/auth/sign-in/**");
  await page.route("**/api/auth/sign-in/**", (r) => r.fulfill({ status: 503, body: "" }));
  await submit.click();
  await expect(page.getByText(/had a problem/)).toBeVisible();
  await page.unroute("**/api/auth/sign-in/**");

  await password.fill(stack.adminPassword);
  await submit.click();
  await expect(page).toHaveURL(/\/change-password/);
  await accessible();
  const next = randomBytes(12).toString("hex");
  await page.locator("input[name=currentPassword]").fill(stack.adminPassword);
  await page.locator("input[name=newPassword]").fill(next);
  await page.locator("input[name=confirm]").fill(next);
  await page.locator("button[type=submit]").click();
  await expect(page.getByRole("button", { name: /^Notifications/ })).toBeVisible();
  await accessible();
});

test("adds an edge with a simulated radio", async () => {
  await page.goto("/edges");
  await accessible();
  await page.getByLabel("Name").fill("Test edge");
  await page.getByRole("button", { name: /Create edge/ }).click();
  const key = page.locator("code", { hasText: /^atl_edge_/ }).first();
  await expect(key).toBeVisible();
  await accessible();
  await page.getByRole("tab", { name: "Docker Compose" }).click();
  await accessible();
  const apiKey = (await key.innerText()).trim();
  // As over plain HTTP, in a browser that will not copy at all: the text is selected instead.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    document.execCommand = () => false;
  });
  await page.getByRole("button", { name: "Copy key" }).click();
  await expect(page.getByRole("button", { name: "Press Ctrl+C to copy" })).toBeVisible();
  expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe(apiKey);
  await page.getByRole("button", { name: "Copy file" }).click();
  expect(await page.evaluate(() => getSelection()?.toString())).toContain("ATALAYA_API_KEY");
  stack.startEdge(apiKey);

  await page.getByRole("link", { name: "Open the edge" }).click();
  await expect(page).toHaveURL(/\/edges\/[0-9a-f-]{36}/);
  edgePath = new URL(page.url()).pathname;
  await expect(page.getByText("Online", { exact: true }).first()).toBeVisible();
  await page.getByLabel("Name").fill("Test radio");
  await page.getByLabel("Connection").selectOption("simulated");
  await page.getByLabel("Seed").fill("e2e");
  await page.getByRole("button", { name: "Add and test" }).click();
  await page.getByRole("button", { name: /^Confirm radio/ }).click();
  await expect(page.getByText("Connected", { exact: true }).first()).toBeVisible();
  await accessible();
});

test("adds a repeater, and keeps what was typed when that fails", async () => {
  await page.goto("/");
  const open = page.getByRole("button", { name: "Add a repeater" });
  const dialog = page.getByRole("dialog");
  // The radio reports what it hears a moment after it connects.
  await expect(async () => {
    await page.reload();
    await open.click();
    await dialog.locator("label", { hasText: "Hilltop" }).first().click({ timeout: 3_000 });
  }).toPass();
  await accessible();
  await dialog.getByRole("button", { name: "Continue" }).click();
  const password = dialog.getByLabel("Admin password");
  await password.fill("password");
  await accessible();

  await page.route("**/*", (r) => (r.request().method() === "POST" ? r.abort() : r.fallback()));
  await dialog.getByRole("button", { name: "Log in and add" }).click();
  await expect(dialog.getByText(/could not be reached/)).toBeVisible();
  await page.unroute("**/*");

  await password.fill("password");
  await dialog.getByRole("button", { name: "Log in and add" }).click();
  await expect(page).toHaveURL(/\/repeaters\/[0-9a-f-]{36}/);
  await expect(dialog).toBeHidden();
  repeaterPath = new URL(page.url()).pathname;
  // Nothing is reloaded by hand: the page follows the login and the first read.
  await expect(page.getByText("Ready", { exact: true }).first()).toBeVisible({ timeout: 40_000 });
});

test("changes a setting and reads it back", async () => {
  await page.goto(`${repeaterPath}?tab=settings`);
  const name = page.getByLabel("Name", { exact: true });
  await expect(name).toBeVisible({ timeout: 40_000 });
  await accessible();
  await name.fill("Hilltop East");
  await page.getByRole("button", { name: "Save changes" }).click();
  await accessible();
  await page.getByRole("button", { name: "Apply 1 change" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Hilltop East" })).toBeVisible({
    timeout: 40_000,
  });
});

test("keeps edits in every tab of Device Settings, and saves them together", async () => {
  const tab = (name: string) => page.getByRole("tab", { name: new RegExp(`^${name}`) });
  await page.goto(`${repeaterPath}?tab=settings`);
  await expect(tab("General")).toHaveAttribute("aria-selected", "true");
  await tab("Timing").click();
  await expect(page).toHaveURL(/section=timing/);
  await tab("General").click();
  await expect(page).toHaveURL(/section=general/);
  await page.getByLabel("Latitude").fill("200");
  // With edits to lose, switching asks nothing of the server, which may be out of reach.
  await page.context().setOffline(true);
  await tab("Routing").click();
  await page.getByLabel("Airtime factor").fill("2");
  // The region editor keeps what is typed to itself.
  await page.getByRole("button", { name: "Add region", exact: true }).click();
  const region = page.getByRole("list", { name: "Region scopes" }).getByRole("textbox").last();
  await region.fill("kept-region");
  await tab("Radio").click();
  await expect(region).toBeHidden();
  await expect(tab("General")).toHaveAccessibleName("General 1 unsaved change");
  await expect(tab("Routing")).toHaveAccessibleName("Routing 2 unsaved changes");
  await page.context().setOffline(false);
  await accessible();

  // One review for all of them, wherever it is opened. A refused value opens its tab.
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("heading", { name: "Review 3 changes" })).toBeFocused();
  await page.getByRole("button", { name: "Apply 3 changes" }).click();
  await expect(tab("General")).toHaveAttribute("aria-selected", "true");
  await expect(tab("General")).toHaveAccessibleName("General 1 unsaved change, not accepted");
  await expect(page.getByLabel("Latitude")).toHaveAttribute("aria-invalid", "true");
  await accessible();

  await page.getByLabel("Latitude").fill("12.5");
  await tab("Routing").click();
  await expect(region).toHaveValue("kept-region");
  await page.getByRole("button", { name: "Apply 3 changes" }).click();
  // Switching while the change runs does not lose the news that it is done.
  await tab("History").click();
  await expect(page).toHaveURL(/section=history/);
  await expect(page.getByText(/^Airtime factor: 1 → 2$/).first()).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText("A change is being applied. Wait for it to finish.")).toHaveCount(0);

  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page).toHaveURL(/from=/);
  await expect(tab("History")).toHaveAttribute("aria-selected", "true");
  await tab("Radio").click();
  await expect(page).toHaveURL(/section=radio/);
  await page.reload();
  await expect(tab("Radio")).toHaveAttribute("aria-selected", "true");
  await tab("Radio").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab("Routing")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Airtime factor")).toHaveValue("2");
});

test("shows coordinates as entered, also after a re-read", async () => {
  // The repeater prints these as 33.0000686 and -97.2289276.
  await page.goto(`${repeaterPath}?tab=settings`);
  await page.getByLabel("Latitude").fill("33.00007");
  await page.getByLabel("Longitude").fill("-97.22893");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByRole("button", { name: "Apply 2 changes" }).click();
  // "Last change" lists each setting with what became of it.
  for (const change of [/^Latitude.* → 33\.00007\s*Applied$/, /^Longitude.* → -97\.22893\s*Applied$/])
    await expect(page.getByRole("listitem").filter({ hasText: change })).toBeVisible({ timeout: 40_000 });

  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  try {
    const reads = async () =>
      (await db.query("SELECT count(*)::int AS n FROM config_snapshots WHERE source = 'read'")).rows[0].n;
    const before = await reads();
    await page.getByRole("button", { name: "Re-read settings" }).click();
    await expect.poll(reads, { timeout: 40_000 }).toBeGreaterThan(before);
  } finally {
    await db.end();
  }
  await page.reload();
  await expect(page.getByLabel("Latitude")).toHaveValue("33.00007");
  await expect(page.getByLabel("Longitude")).toHaveValue("-97.22893");
});

test("sets coordinates on a map, starting from the device's location when there are none", async () => {
  // The map's images, without asking OpenStreetMap for them.
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mM8c+bMfwAGgAL+oL1RkwAAAABJRU5ErkJggg==",
    "base64",
  );
  let images = 0;
  await page.route("https://tile.openstreetmap.org/**", (r) => {
    images++;
    return r.fulfill({ contentType: "image/png", body: image });
  });
  await page.context().grantPermissions(["geolocation"]);
  await page.context().setGeolocation({ latitude: 51.4779, longitude: -0.0015 });
  const lat = page.getByLabel("Latitude");
  const lon = page.getByLabel("Longitude");
  const dialog = page.getByRole("dialog");
  const map = dialog.getByRole("group", { name: /^Map/ });
  const open = () => page.getByRole("button", { name: "Set on a map" }).click();

  // It opens at the coordinates in the form. Zooming does not change them, dragging does.
  await page.goto(`${repeaterPath}?tab=settings`);
  expect(images).toBe(0);
  await open();
  await expect(dialog.getByText("33.00007, -97.22893")).toBeVisible();
  await expect(dialog.getByText("within 0.8 km of where it really is")).toBeVisible();
  await expect.poll(() => images).toBeGreaterThan(0);
  await accessible();
  const zoomIn = dialog.getByRole("button", { name: "Zoom in" });
  await zoomIn.click();
  await expect(map.locator(".leaflet-zoom-anim")).toHaveCount(0);
  await expect(dialog.getByText("33.00007, -97.22893")).toBeVisible();
  const drag = async () => {
    const b = (await map.boundingBox())!;
    const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 60, y + 40, { steps: 5 });
    // Held still, so that the map does not glide on.
    await page.waitForTimeout(200);
    await page.mouse.up();
  };
  await drag();
  await expect(dialog.getByText("33.00007, -97.22893")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(lat).toHaveValue("33.00007");

  // The spot goes into the form, to be reviewed and saved like any other edit.
  await open();
  await drag();
  await dialog.getByRole("button", { name: "Use this location" }).click();
  await expect(dialog).toHaveCount(0);
  // Pulled left and down: the pin is now further east and north.
  expect(Number(await lat.inputValue())).toBeGreaterThan(33.0001);
  expect(Number(await lat.inputValue())).toBeLessThan(33.01);
  expect(Number(await lon.inputValue())).toBeGreaterThan(-97.2289);
  expect(Number(await lon.inputValue())).toBeLessThan(-97.22);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("heading", { name: "Review 2 changes" })).toBeVisible();
  await page.getByRole("button", { name: "Back to editing" }).click();

  // Nothing set: where the device is, and the distance in the viewer's own units.
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  try {
    await db.query("UPDATE users SET units = 'imperial'");
    await page.reload();
    await lat.fill("0");
    await lon.fill("0");
    await open();
    await expect(dialog.getByText("51.4779, -0.0015")).toBeVisible();
    await expect(dialog.getByText("within 0.5 mi of where it really is")).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();

    // A device that does not say: the map is still there to move, with nothing chosen yet.
    await page.evaluate(() => {
      navigator.geolocation.getCurrentPosition = (_ok, refused) =>
        refused?.({ code: 1, message: "denied" } as GeolocationPositionError);
    });
    await open();
    await expect(dialog.getByText(/location is not available/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Use this location" })).toBeDisabled();
    await map.focus();
    await page.keyboard.press("ArrowUp");
    await expect(dialog.getByRole("button", { name: "Use this location" })).toBeEnabled();
    await page.keyboard.press("Escape");
  } finally {
    await db.query("UPDATE users SET units = 'metric'");
    await db.end();
  }
  await page.unroute("https://tile.openstreetmap.org/**");
});

test("sends a command, and asks before a dangerous one", async () => {
  await page.goto(`${repeaterPath}?tab=cli`);
  const line = page.getByLabel("Command");
  await line.fill("ver");
  await line.press("Enter");
  await expect(
    page
      .getByRole("log")
      .getByText(/v1\.\d+/)
      .first(),
  ).toBeVisible();
  await accessible();

  await line.fill("reboot");
  await line.press("Enter");
  const send = page.getByRole("button", { name: "Send anyway" });
  await expect(send).toBeDisabled();
  await accessible();
  await page.getByRole("button", { name: "Cancel" }).click();
});

test("asks in its own dialog, which the keyboard can leave", async () => {
  await page.goto(edgePath);
  const rotate = page.getByRole("button", { name: "Rotate key" });
  await rotate.click();
  const dialog = page.getByRole("alertdialog", { name: "Create a new key for Test edge?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await accessible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(rotate).toBeFocused();
  await expect(page.getByText("Online", { exact: true }).first()).toBeVisible();
});

test("says when an edge is out of date", async () => {
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  const setProtocol = (v: number) => db.query("UPDATE edges SET protocol_version = $1", [v]);
  const current = (await db.query("SELECT protocol_version AS v FROM edges")).rows[0].v as number;
  try {
    await page.goto("/edges");
    await expect(page.getByText("Online", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Out of date", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/^Atalaya server \S+$/)).toBeVisible();
    await setProtocol(2);
    await page.reload();
    await expect(page.getByText("Out of date", { exact: true })).toBeVisible();
    await accessible();
    await page.goto(edgePath);
    await expect(page.getByText("This edge is out of date.")).toBeVisible();
    await expect(page.getByText(/erase and start ota/)).toBeVisible();
    await accessible();
    await setProtocol(current + 1);
    await page.reload();
    await expect(page.getByText(/This edge is newer than the server/)).toBeVisible();
    await accessible();
  } finally {
    await setProtocol(current);
    await db.end();
  }
  await page.reload();
  await expect(page.getByText(/This edge is/)).toHaveCount(0);
});

test("lists notifications, and counts the new ones", async () => {
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  await db.query(
    `INSERT INTO notifications (id, user_id, event, title, body, link, dedup_key)
     SELECT gen_random_uuid(), id, 'edge.offline', 'Test edge is offline', 'Since just now.', $1, 'e2e'
     FROM users`,
    [edgePath],
  );
  await db.end();
  await page.goto("/");
  const bell = page.getByRole("button", { name: "Notifications, 1 unread" });
  await bell.click();
  await expect(page.getByRole("link", { name: /Test edge is offline/ })).toBeVisible();
  await accessible();
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.getByRole("button", { name: "Notifications, none unread" })).toBeVisible();
});

test("remembers the browser's time zone and locale, for notifications", async () => {
  const zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  try {
    // Saved after the page was sent.
    const saved = async () =>
      (await db.query("SELECT time_zone, browser_time_zone, browser_locale FROM users")).rows;
    await expect.poll(saved).toEqual([{ time_zone: null, browser_time_zone: zone, browser_locale: "en-GB" }]);
  } finally {
    await db.end();
  }
});

test("writes dates and numbers as the person chose", async () => {
  await page.goto("/settings/account");
  await expect(page.getByLabel("Dates and numbers")).toHaveValue("");
  await page.getByLabel("Dates and numbers").selectOption("de-DE");
  await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
  await page.goto(edgePath);
  await expect(page.getByText(/^\d,\d{2} V$/).first()).toBeVisible();
  await page.goto("/settings/account");
  await expect(page.getByLabel("Dates and numbers")).toHaveValue("de-DE");

  // Not saved: the choice goes back, and the page says so.
  await page.route("**/*", (r) => (r.request().method() === "POST" ? r.abort() : r.fallback()));
  await page.getByLabel("Dates and numbers").selectOption("fr-FR");
  await expect(page.getByText(/could not be reached/)).toBeVisible();
  await expect(page.getByLabel("Dates and numbers")).toHaveValue("de-DE");
  await page.unroute("**/*");
});

/** Every page of the story, once there is an edge and a repeater. */
const paths = () => [
  "/",
  ...["telemetry", "settings", "paths", "activity", "sharing"].map((t) => `${repeaterPath}?tab=${t}`),
  ...["radio", "routing", "timing", "history"].map((s) => `${repeaterPath}?tab=settings&section=${s}`),
  "/admin/audit",
  "/admin/users",
  "/edges",
  "/properties",
  "/settings",
  "/settings/account",
  "/settings/brokers",
  "/settings/notifications",
  "/sharing",
  edgePath,
];

test("every page passes the accessibility checks, light and dark", async () => {
  test.setTimeout(180_000);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.goto("/settings/account");
    await page.getByRole("radio", { name: colorScheme === "light" ? /^Light/ : /^Dark/ }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
    for (const path of paths()) {
      const response = await page.goto(path);
      expect(response?.status(), path).toBe(200);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await accessible();
    }
  }
});

test("fits a phone, with nothing to scroll sideways", async () => {
  // With a reading, the Telemetry page has charts.
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  await db.query(
    `INSERT INTO telemetry_samples (repeater_id, collected_at, outcome, uptime_s, battery_mv, noise_floor,
       last_rssi, last_snr, packets_recv, packets_sent, tx_queue_len, err_events)
     VALUES ($1, now(), 'ok', 800000, 4012, -112, -87, 7.25, 90210, 30114, 0, 0)`,
    [repeaterPath.split("/").at(-1)],
  );
  await db.end();
  await page.setViewportSize({ width: 320, height: 640 });
  const tooWide: string[] = [];
  for (const path of paths()) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 0) tooWide.push(`${path} by ${over}px`);
  }
  expect.soft(tooWide).toEqual([]);

  // Regions three deep: each name keeps a readable width, and no control covers another.
  await page.goto(`${repeaterPath}?tab=settings&section=routing`);
  const regions = page.getByRole("list", { name: "Region scopes" });
  await page.getByRole("button", { name: "Add region", exact: true }).click();
  await regions.getByRole("textbox").last().fill("europe-region");
  await page.getByRole("button", { name: "Add inside europe-region" }).click();
  await regions.getByRole("textbox").last().fill("nl-region");
  await page.getByRole("button", { name: "Add inside nl-region" }).click();
  await regions.getByRole("textbox").last().fill("utrecht-region");
  const squeezed = await regions.evaluate((list) => {
    const found: string[] = [];
    const edge = list.getBoundingClientRect().right;
    for (const row of list.querySelectorAll("[role=listitem]")) {
      const controls = [...row.querySelectorAll("button, input, label")].filter(
        (el) => !el.parentElement!.closest("label"),
      );
      const boxes = controls.map((el) => ({
        name: el.getAttribute("aria-label") ?? el.getAttribute("title") ?? "",
        box: el.getBoundingClientRect(),
      }));
      boxes.forEach((a, i) => {
        if (a.box.right > edge) found.push(`${a.name} is cut off`);
        if (a.name.startsWith("Region name") && a.box.width < 120)
          found.push(`${a.name} is ${Math.round(a.box.width)}px wide`);
        for (const b of boxes.slice(i + 1))
          if (
            a.box.left < b.box.right - 1 &&
            b.box.left < a.box.right - 1 &&
            a.box.top < b.box.bottom - 1 &&
            b.box.top < a.box.bottom - 1
          )
            found.push(`${a.name} overlaps ${b.name}`);
      });
    }
    return found;
  });
  expect.soft(squeezed).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 720 });
});

test("folds a repeater's sections into a drop-down on a phone", async () => {
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  const rename = (name: string) =>
    db.query("UPDATE repeaters SET name = $1 WHERE id = $2", [name, repeaterPath.split("/").pop()]);
  // As long as a name can be, with nowhere to break.
  const long = "KYBRKCRSRPRMASL239NORTHRIDGE001";
  const column = page.getByRole("region", { name: "Repeaters" });
  const menu = page.getByRole("button", { name: /^Section:/ });
  const height = async (l: Locator) => (await l.boundingBox())!.height;
  try {
    await rename(long);
    await page.goto(`${repeaterPath}?tab=telemetry`);
    await expect(column.getByRole("link", { name: "Paths" })).toBeVisible();
    await expect(menu).toBeHidden();
    expect(await height(column.getByText(long))).toBeLessThan(40);

    await page.setViewportSize({ width: 375, height: 667 });
    await expect(menu).toHaveText("Section: Telemetry");
    await expect(column.getByRole("link", { name: "Paths" })).toBeHidden();
    expect(await height(column)).toBeLessThan(80);
    const heading = page.getByRole("heading", { level: 1, name: long });
    expect(await heading.evaluate((h) => h.scrollWidth - h.clientWidth)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);

    await accessible();
    await menu.click();
    const list = page.getByRole("menu");
    await expect(list.getByRole("menuitem", { name: "Telemetry" })).toHaveAttribute("aria-current", "page");
    expect(await height(list.getByText(long))).toBeLessThan(30);
    // Only the menu: an open one hides the page behind it and keeps the focus, which axe allows for
    // dialogs but reports for menus.
    await accessible('[role="menu"]');
    await list.getByRole("menuitem", { name: "Paths" }).click();
    await expect(page).toHaveURL(/tab=paths/);
    await expect(menu).toHaveText("Section: Paths");
    await expect(list).toBeHidden();
    await expect(page.getByRole("heading", { level: 2, name: "Paths", exact: true })).toBeVisible();

    await column.getByRole("link", { name: "All repeaters" }).click();
    await expect(page).toHaveURL(stack.url + "/");
  } finally {
    await rename("Hilltop East");
    await db.end();
    await page.setViewportSize({ width: 1280, height: 720 });
  }
});

test("opens the main menu from the top bar on a phone", async () => {
  const button = page.getByRole("button", { name: "Open menu" });
  const beside = page.getByRole("navigation", { name: "Main" });
  const menu = page.getByRole("dialog", { name: "Menu" });
  await page.goto(`${repeaterPath}?tab=telemetry`);
  await expect(beside).toBeVisible();
  await expect(button).toBeHidden();
  try {
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(button).toBeVisible();
    await expect(beside).toBeHidden();
    // One row for the menu, bell and account, and one for the repeater's sections.
    const column = (await page.getByRole("region", { name: "Repeaters" }).boundingBox())!;
    expect(column.y).toBeLessThan(60);
    expect(column.y + column.height).toBeLessThan(125);
    await accessible();

    await button.click();
    await expect(menu.getByRole("link", { name: "Equipment" })).toHaveAttribute("aria-current", "page");
    await expect(menu.getByText("Connected radios")).toBeVisible();
    await expect(menu.locator(`a[href="${edgePath}"]`)).toBeVisible();
    // Fully in place, so that axe does not measure colors halfway through the fade.
    await menu.evaluate((m) => Promise.all(m.getAnimations().map((a) => a.finished)));
    await accessible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();

    // It closes on the way to another page, and for the page that is open already.
    await button.click();
    await menu.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(menu).toBeHidden();
    await button.click();
    await menu.getByRole("link", { name: "Settings" }).click();
    await expect(menu).toBeHidden();

    // So does the browser's back button.
    await button.click();
    await expect(menu).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/tab=telemetry/);
    await expect(menu).toBeHidden();
  } finally {
    await page.setViewportSize({ width: 1280, height: 720 });
  }
});

test("says when something is not there, or the server fails", async () => {
  await page.goto(`/repeaters/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await accessible();
  // Nothing the browser itself complained about, up to here.
  expect.soft(complaints).toEqual([]);

  await stack.stopDatabase();
  await page.goto("/settings/account").catch(() => undefined);
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await accessible();
  expect([...barriers]).toEqual([]);
});
