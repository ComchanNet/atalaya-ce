import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import pg from "pg";
import { PROTOCOL_VERSION, type RadioInfo } from "@atalaya/protocol";
import { sampleEsp32App } from "@atalaya/driver-core/firmware-samples";
import { companionConsole, heltecV4 } from "../test/simulated-device";
import { startStack, type Stack } from "./stack";

// One person's first hour with Atalaya, a step per test. Each needs the ones before it.
test.describe.configure({ mode: "serial" });

let stack: Stack;
let page: Page;
let edgePath = "";
let repeaterPath = "";
/** What the browser complained about: a hydration mismatch, a blocked script, an exception. */
const complaints: string[] = [];
const MAP_IMAGE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mM8c+bMfwAGgAL+oL1RkwAAAABJRU5ErkJggg==",
  "base64",
);

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  stack = await startStack();
  const context = await browser.newContext({ baseURL: stack.url });
  // The maps' images, without asking OpenStreetMap for them: the tests load nothing from outside.
  await context.route("https://tile.openstreetmap.org/**", (r) =>
    r.fulfill({ contentType: "image/png", body: MAP_IMAGE }),
  );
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

async function accessible(within = "html", check: "everything" | "colors" = "everything") {
  // Legacy mode leaves out frames from other sites, and takes half the time. There are none.
  expect(page.frames()).toHaveLength(1);
  const axe = new AxeBuilder({ page }).setLegacyMode(true).include(within);
  if (check === "colors") axe.withRules(["color-contrast", "link-in-text-block"]);
  else axe.withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]);
  const { violations } = await axe.analyze();
  const { pathname, search } = new URL(page.url());
  const theme = await page.locator("html").getAttribute("data-theme");
  for (const v of violations)
    for (const n of v.nodes)
      barriers.add(
        `${v.id} at ${pathname}${search} (${theme}): ${n.target.join(" ")} ${n.html} ${n.failureSummary}`,
      );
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

  // Its firmware takes commands from the edge, so its settings, observer and CLI are on tabs.
  const own = page.getByRole("region", { name: "Test radio" }).getByRole("region", { name: "Device" });
  await expect(own.getByLabel("Name")).toHaveValue("Sim e2e");
  // It has no Wi-Fi, so there is no password to set.
  await expect(own.getByText("Password", { exact: true })).toBeVisible();
  await expect(own.locator("input[type=password]")).toHaveCount(0);
  await expect(own.getByRole("textbox")).toHaveCount(1);
  await own.getByRole("tab", { name: "Observer" }).click();
  await expect(own.getByRole("group", { name: "Observer" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Observer" })).toHaveCount(1);
  await own.getByRole("tab", { name: "CLI" }).click();
  await own.getByLabel("Command").fill("get radio");
  await own.getByRole("button", { name: "Send" }).click();
  await expect(own.getByRole("log").getByText("> 910.525,62.5,7,5")).toBeVisible();
  await own.getByRole("tab", { name: "General" }).click();
  await own.getByLabel("Name").fill("Desk radio");
  await own.getByRole("button", { name: "Save changes" }).click();
  await own.getByRole("button", { name: /^Apply 1 change/ }).click();
  await expect(own.getByText(/Applied/).first()).toBeVisible();
  await expect(own.getByLabel("Name")).toHaveValue("Desk radio");
  await accessible();
  if (process.env.SHOTS)
    await page.screenshot({ path: `${process.env.SHOTS}/usb-radio.png`, fullPage: true });
  await own.getByRole("button", { name: "Restart", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Restart" }).click();
  // It comes back by itself, and has been running for no time.
  await expect(async () => {
    await own.getByRole("button", { name: "Check status" }).click({ timeout: 1_000 });
    await expect(own.getByText("0 min", { exact: true })).toBeVisible({ timeout: 2_000 });
  }).toPass();
});

test("installs firmware on a radio: from a list, or a file after a look at it", async () => {
  await page.goto(edgePath);
  const firmware = page.getByRole("region", { name: "Test radio" }).getByRole("region", { name: "Firmware" });
  await expect(firmware.getByText(/MeshCore v1\.21\.0 is out/)).toBeVisible();
  await firmware.getByRole("button", { name: "Install firmware" }).click();
  const dialog = page.getByRole("dialog", { name: "Install firmware" });
  const shot = (name: string) =>
    process.env.SHOTS
      ? page.screenshot({ path: `${process.env.SHOTS}/firmware-${name}.png` })
      : Promise.resolve();
  await expect(dialog.getByLabel("Version")).toContainText("v1.20.0");
  // The board is its owner's to say.
  await expect(dialog.getByRole("button", { name: "Continue" })).toBeDisabled();
  await dialog.getByLabel("Board").selectOption("heltec_v4");
  await expect(dialog.getByRole("button", { name: "Continue" })).toBeEnabled();
  await accessible();
  await shot("list");

  await dialog.getByRole("button", { name: "Upload a file" }).click();
  const send = async (name: string, buffer: Buffer) => {
    await dialog.getByLabel("Firmware file").setInputFiles({ name, mimeType: "application/zip", buffer });
    await dialog.getByRole("button", { name: "Continue" }).click();
  };
  await send("photo.bin", Buffer.from("not firmware"));
  await expect(dialog.getByRole("alert")).toBeVisible();
  await shot("refused");
  await send("mine.bin", sampleEsp32App());
  await expect(dialog.getByText(/does not say what kind/)).toBeVisible();
  await dialog.getByRole("switch", { name: /observer firmware/ }).click();
  await expect(dialog.getByLabel("Wi-Fi name")).toBeVisible();
  await accessible();
  await shot("wifi");
  await dialog.getByRole("button", { name: "Back" }).click();
  await send("heltec_v4_companion_radio_usb-v1.21.0-a292187.bin", sampleEsp32App());
  await expect(dialog.getByText("ESP32-S3")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Install" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /for my board/ }).check();
  await shot("check");
  // The edge fetches the file, writes it to the simulated radio, and finds the radio again.
  await dialog.getByRole("button", { name: "Install" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(firmware.getByText(/Leave the radio plugged in/)).toBeVisible();
  await shot("installing");
  await expect(firmware.getByText(/The radio now runs v1\.21\.0/)).toBeVisible();
  await expect(firmware.getByText(/is out/)).toHaveCount(0);
  await shot("installed");
  await accessible();
  // Nobody gets a file without an edge's key.
  const none = await page.request.get(`/api/edge/v1/firmware/${"0".repeat(64)}`);
  expect(none.status()).toBe(401);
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

test("keeps edits in every tab of Device Settings, saves them together and reads them back", async () => {
  const tab = (name: string) => page.getByRole("tab", { name: new RegExp(`^${name}`) });
  const name = page.getByLabel("Name", { exact: true });
  await page.goto(`${repeaterPath}?tab=settings`);
  await expect(name).toBeVisible({ timeout: 40_000 });
  await expect(tab("General")).toHaveAttribute("aria-selected", "true");
  await tab("Timing").click();
  await expect(page).toHaveURL(/section=timing/);
  await tab("General").click();
  await expect(page).toHaveURL(/section=general/);
  await name.fill("Hilltop East");
  await expect(tab("General")).toHaveAccessibleName("General 1 unsaved change");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("button", { name: "Apply 1 change" })).toBeVisible();
  await accessible();
  await page.getByRole("button", { name: "Back to editing" }).click();
  await page.getByLabel("Latitude").fill("200");
  await page.getByLabel("Longitude").fill("-97.22893");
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
  await expect(tab("General")).toHaveAccessibleName("General 3 unsaved changes");
  await expect(tab("Routing")).toHaveAccessibleName("Routing 2 unsaved changes");
  await page.context().setOffline(false);
  await accessible();

  // One review for all of them, wherever it is opened. A refused value opens its tab.
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("heading", { name: "Review 5 changes" })).toBeFocused();
  await page.getByRole("button", { name: "Apply 5 changes" }).click();
  await expect(tab("General")).toHaveAttribute("aria-selected", "true");
  await expect(tab("General")).toHaveAccessibleName("General 3 unsaved changes, not accepted");
  await expect(page.getByLabel("Latitude")).toHaveAttribute("aria-invalid", "true");
  await accessible();

  // The repeater prints these coordinates as 33.0000686 and -97.2289276.
  await page.getByLabel("Latitude").fill("33.00007");
  await tab("Routing").click();
  await expect(region).toHaveValue("kept-region");
  await page.getByRole("button", { name: "Apply 5 changes" }).click();
  // Switching while the change runs does not lose the news that it is done.
  await tab("History").click();
  await expect(page).toHaveURL(/section=history/);
  await expect(page.getByText(/^Airtime factor: 1 → 2$/).first()).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText("A change is being applied. Wait for it to finish.")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Hilltop East" })).toBeVisible();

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

  // "Last change" lists each setting with what became of it. Coordinates stay as entered, also after
  // a re-read.
  for (const change of [/^Latitude.* → 33\.00007\s*Applied$/, /^Longitude.* → -97\.22893\s*Applied$/])
    await expect(page.getByRole("listitem").filter({ hasText: change })).toBeVisible();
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
  await tab("General").click();
  await expect(page.getByLabel("Latitude")).toHaveValue("33.00007");
  await expect(page.getByLabel("Longitude")).toHaveValue("-97.22893");
});

test("sets coordinates on a map, starting from the device's location when there are none", async () => {
  let images = 0;
  await page.route("https://tile.openstreetmap.org/**", (r) => {
    images++;
    return r.fulfill({ contentType: "image/png", body: MAP_IMAGE });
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

test("reads the neighbors, and shows them on the map", async () => {
  await page.goto(`${repeaterPath}?tab=neighbours`);
  await page.getByRole("button", { name: "Refresh neighbors" }).click();
  await expect(page.getByText("Heard directly")).toBeVisible({ timeout: 40_000 });
  await expect(page.getByRole("group", { name: /^Map: Neighbors of/ })).toBeVisible();
  await accessible();
});

test("says where a radio went that its edge cannot reach, and takes another address", async () => {
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  const edgeId = edgePath.split("/").at(-1)!;
  try {
    // As its firmware was installed: it is on Wi-Fi, where the edge does not get to it.
    const { rows } = await db.query(
      `INSERT INTO radios (edge_id, owner_id, name, technology, transport, transport_config, status, self_public_key, confirmed_at)
       SELECT id, owner_id, 'Moved radio', 'meshcore', 'tcp', '{"kind":"tcp","host":"127.0.0.1","port":9}', 'active', $2, now()
       FROM edges WHERE id = $1 RETURNING id`,
      [edgeId, "ab".repeat(32)],
    );
    const error =
      "The firmware is installed and the radio is on Wi-Fi at 127.0.0.1, but the edge cannot connect to it: timeout";
    const data = { phase: "unreached", address: { host: "127.0.0.1", port: 9 } };
    await db.query(
      `INSERT INTO commands (edge_id, radio_id, origin, kind, operations, status, priority, timeout_ms, completed_at, settled_at, error, result)
       VALUES ($1, $2, 'user', 'reboot', $3, 'failed', 'interactive', 600000, now(), now(), $4, $5)`,
      [
        edgeId,
        rows[0].id,
        JSON.stringify([{ kind: "flash", file: { sha256: "0".repeat(64), size: 1, name: "observer.bin" } }]),
        error,
        JSON.stringify({ results: [{ index: 0, ok: false, data, error, durationMs: 1 }] }),
      ],
    );
    await page.goto(edgePath);
    const radio = page.getByRole("region", { name: "Moved radio" });
    await expect(radio.getByText(/The firmware is installed .* The edge keeps trying\./)).toBeVisible();
    await expect(radio.getByText(/was not installed/)).toHaveCount(0);
    await expect(radio.getByLabel("Host")).toHaveValue("127.0.0.1");
    await radio.getByLabel("Host").fill("not an address");
    await radio.getByRole("button", { name: "Save connection" }).click();
    await expect(radio.getByText("Host name or IP address")).toBeVisible();
    await expect(radio.getByLabel("Host")).toHaveValue("not an address");
    await accessible();
    if (process.env.SHOTS) await radio.screenshot({ path: `${process.env.SHOTS}/connection.png` });
    await radio.getByLabel("Host").fill("localhost");
    await radio.getByLabel("Port").fill("10");
    await radio.getByRole("button", { name: "Save connection" }).click();
    await expect(radio.getByText(/TCP · localhost:10/)).toBeVisible();
    // The edge has it from there on: it says that nothing answers.
    await expect(radio.getByText(/ECONNREFUSED/)).toBeVisible();
    await accessible();
  } finally {
    await db.query(
      "DELETE FROM commands WHERE radio_id IN (SELECT id FROM radios WHERE name = 'Moved radio')",
    );
    await db.query("DELETE FROM radios WHERE name = 'Moved radio'");
    await db.end();
  }
});

test("says when an edge is out of date, and asks before a new key in its own dialog", async () => {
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
    await setProtocol(PROTOCOL_VERSION + 1);
    await page.reload();
    await expect(page.getByText(/This edge is newer than the server/)).toBeVisible();
    await accessible();
  } finally {
    await setProtocol(current);
    await db.end();
  }
  await page.reload();
  await expect(page.getByText(/This edge is/)).toHaveCount(0);

  // The keyboard can leave the dialog, and nothing has happened.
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

test("writes dates and numbers, and colors every page, as the person chose", async () => {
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

  // At once, and on the pages the server sends from then on. Light stays, for the checks below.
  for (const theme of ["dark", "light"]) {
    await page.getByRole("radio", { name: theme === "light" ? /^Light/ : /^Dark/ }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  }
});

/** Every page of the story, once there is an edge and a repeater. */
const paths = () => [
  "/",
  ...["telemetry", "neighbours", "settings", "paths", "activity", "sharing"].map(
    (t) => `${repeaterPath}?tab=${t}`,
  ),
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

/** Switches the open page's colors, as the theme picker does, and waits until they have changed. */
async function colors(theme: "light" | "dark") {
  await page.evaluate(async (t) => {
    document.documentElement.dataset.theme = t;
    // Only transitions: some animations never end.
    const changing = document.getAnimations().filter((a) => a instanceof CSSTransition);
    await Promise.allSettled(changing.map((a) => a.finished));
  }, theme);
}

test("every page passes the accessibility checks, light and dark, and fits a phone", async () => {
  test.setTimeout(180_000);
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
  const tooWide: string[] = [];
  for (const path of paths()) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await accessible();
    // The same page in other colors: the rest of the checks would find the same again.
    await colors("dark");
    await accessible("html", "colors");
    await page.setViewportSize({ width: 320, height: 640 });
    // Charts take their new width a frame later.
    const over = await page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
      return document.documentElement.scrollWidth - window.innerWidth;
    });
    if (over > 0) tooWide.push(`${path} by ${over}px`);
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  expect.soft(tooWide).toEqual([]);

  // Regions three deep: each name keeps a readable width, and no control covers another.
  await page.setViewportSize({ width: 320, height: 640 });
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

test("folds a repeater's sections and the main menu away on a phone", async () => {
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  const rename = (name: string) =>
    db.query("UPDATE repeaters SET name = $1 WHERE id = $2", [name, repeaterPath.split("/").pop()]);
  // As long as a name can be, with nowhere to break.
  const long = "KYBRKCRSRPRMASL239NORTHRIDGE001";
  const column = page.getByRole("region", { name: "Repeaters" });
  const sections = page.getByRole("button", { name: /^Section:/ });
  const button = page.getByRole("button", { name: "Open menu" });
  const beside = page.getByRole("navigation", { name: "Main" });
  const menu = page.getByRole("dialog", { name: "Menu" });
  const height = async (l: Locator) => (await l.boundingBox())!.height;
  try {
    await rename(long);
    await page.goto(`${repeaterPath}?tab=telemetry`);
    await expect(column.getByRole("link", { name: "Paths" })).toBeVisible();
    await expect(sections).toBeHidden();
    await expect(beside).toBeVisible();
    await expect(button).toBeHidden();
    expect(await height(column.getByText(long))).toBeLessThan(40);

    await page.setViewportSize({ width: 320, height: 640 });
    await expect(button).toBeVisible();
    await expect(beside).toBeHidden();
    await expect(sections).toHaveText("Section: Telemetry");
    await expect(column.getByRole("link", { name: "Paths" })).toBeHidden();
    // One row for the menu, bell and account, and one for the repeater's sections.
    const rows = (await column.boundingBox())!;
    expect(rows.height).toBeLessThan(80);
    expect(rows.y).toBeLessThan(60);
    expect(rows.y + rows.height).toBeLessThan(125);
    const heading = page.getByRole("heading", { level: 1, name: long });
    expect(await heading.evaluate((h) => h.scrollWidth - h.clientWidth)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);

    await accessible();
    await sections.click();
    const list = page.getByRole("menu");
    await expect(list.getByRole("menuitem", { name: "Telemetry" })).toHaveAttribute("aria-current", "page");
    expect(await height(list.getByText(long))).toBeLessThan(30);
    // Only the menu: an open one hides the page behind it and keeps the focus, which axe allows for
    // dialogs but reports for menus.
    await accessible('[role="menu"]');
    await list.getByRole("menuitem", { name: "Paths" }).click();
    await expect(page).toHaveURL(/tab=paths/);
    await expect(sections).toHaveText("Section: Paths");
    await expect(list).toBeHidden();
    await expect(page.getByRole("heading", { level: 2, name: "Paths", exact: true })).toBeVisible();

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
    await expect(page).toHaveURL(/tab=paths/);
    await expect(menu).toBeHidden();

    await column.getByRole("link", { name: "All repeaters" }).click();
    await expect(page).toHaveURL(stack.url + "/");
  } finally {
    await rename("Hilltop East");
    await db.end();
    await page.setViewportSize({ width: 1280, height: 720 });
  }
});

test("shows the radio of a MeshCore device that connects by itself, with nothing to add", async () => {
  await page.goto("/edges");
  await page.getByLabel("Name").fill("Roof device");
  await page.getByRole("button", { name: /Create edge/ }).click();
  const key = page.locator("code", { hasText: /^atl_edge_/ }).first();
  await page.getByRole("tab", { name: "On a MeshCore device" }).click();
  await expect(page.getByText("set atalaya.enabled on")).toBeVisible();
  await accessible();
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 1280, height: 720 });
  const apiKey = (await key.innerText()).trim();
  await page.getByRole("link", { name: "Open the edge" }).click();
  await expect(page.getByRole("heading", { name: "Add a radio" })).toBeVisible();

  const devicePath = new URL(page.url()).pathname;

  // The header's buttons stand in one row, all of one height.
  const heights = await Promise.all(
    ["Mute notifications", "Rotate key", "Revoke"].map(
      async (name) => (await page.getByRole("button", { name }).boundingBox())!.height,
    ),
  );
  expect(heights).toEqual([36, 36, 36]);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/edge-header.png` });

  // The page follows by itself: nobody presses anything.
  const device = companionConsole();
  const v4 = heltecV4(randomBytes(32).toString("hex"));
  let connection = stack.startDevice(apiKey, v4, device.answer);
  const radio = page.getByRole("region", { name: "Ridge companion" });
  await expect(radio.getByText("Connected", { exact: true })).toBeVisible();
  await expect(radio.getByText(/Heltec V4 OLED · firmware 1\.19\.0/)).toBeVisible();
  await expect(radio.getByText("910.525 MHz")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Add a radio" })).toBeHidden();
  await accessible();

  // Its own settings and status came with it; a change is sent, read back and restarted for.
  const own = radio.getByRole("region", { name: "Device", exact: true });
  await expect(own.getByText(/^4[.,]12 V$/)).toBeVisible();
  await own.getByLabel("Time zone").fill("-5");
  await own.getByRole("tab", { name: /^Radio/ }).click();
  await expect(own.getByLabel("Spreading factor")).toHaveValue("7");
  await own.getByLabel("Spreading factor").fill("8");
  await accessible();
  await own.getByRole("button", { name: "Save changes" }).click();
  await expect(own.getByText(/hears no other node/)).toBeVisible();
  await own.getByLabel(/^Type Ridge companion to confirm/).fill("Ridge companion");
  await accessible();
  await own.getByRole("button", { name: "Apply 2 changes" }).click();
  await expect(own.getByText("Spreading factor takes effect after the device restarts.")).toBeVisible();
  expect(device.settings).toMatchObject({ radio: "910.525,62.5,8,5", "tz.offset": "-5" });
  // The CLI has its own tab, without the settings' save bar. It opens at the last line, and keeps what
  // was typed while another tab is open.
  const cli = own.getByRole("region", { name: "Device console" });
  await expect(cli).toBeHidden();
  await own.getByRole("tab", { name: "CLI" }).click();
  await expect(page).toHaveURL(/section=cli/);
  await expect(own.getByRole("button", { name: "Save changes" })).toBeHidden();
  const lines = cli.getByRole("log").getByText("> 910.525,62.5,8,5");
  for (let n = 1; n <= 9; n++) {
    await cli.getByLabel("Command").fill("get radio");
    await cli.getByRole("button", { name: "Send" }).click();
    await expect(lines).toHaveCount(n);
  }
  await own.getByRole("tab", { name: /^Radio/ }).click();
  await expect(cli).toBeHidden();
  await expect(own.getByRole("button", { name: "Save changes" })).toBeVisible();
  await expect(page).toHaveURL(/section=radio/);
  await page.reload();
  await expect(own.getByLabel("Spreading factor")).toBeVisible();
  await own.getByRole("tab", { name: "CLI" }).click();
  const position = () =>
    cli.getByRole("log").evaluate((el) => {
      const end = el.scrollHeight - el.clientHeight;
      return end > 20 && end - el.scrollTop < 2 ? "last line" : `${el.scrollTop} of ${end}`;
    });
  await expect.poll(position).toBe("last line");
  await cli.getByLabel("Command").fill("get tx");
  await own.getByRole("tab", { name: "General" }).click();
  await own.getByRole("tab", { name: "CLI" }).click();
  await expect(cli.getByLabel("Command")).toHaveValue("get tx");
  await accessible();
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await cli.getByRole("button", { name: "Send" }).scrollIntoViewIfNeeded();
  await expect(cli.getByRole("button", { name: "Send" })).toBeInViewport({ ratio: 1 });
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/phone.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/desk.png`, fullPage: true });
  await own.getByRole("button", { name: "Restart now" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Restart now" }).click();
  await expect(own.getByText(/takes effect after the device restarts/)).toBeHidden();
  expect(device.restarts()).toBe(1);

  // It keeps only repeaters on its contact list, like any radio, and its observer has a tab too.
  await expect(radio.getByText(/adds repeaters only, and replaces the oldest when full/)).toBeVisible();
  await expect(radio.getByLabel("Add a known service")).toBeHidden();
  await own.getByRole("tab", { name: "Observer" }).click();
  // It saves for itself: one bar, and nothing to save yet.
  const observer = own.getByRole("group", { name: "Observer" });
  const save = own.getByRole("button", { name: "Save changes" });
  await expect(save).toHaveCount(1);
  await expect(save).toBeDisabled();
  // A known service is one choice, with no broker to add first; a refused one adds nothing.
  await radio.getByLabel("Add a known service").selectOption("comchan");
  await radio.getByLabel("Region").fill("TEST");
  await save.click();
  await expect(radio.getByText(/does not take the region TEST/)).toBeVisible();
  await expect(radio.getByLabel("comchan")).toHaveCount(0);
  await expect(radio.getByLabel("Add a known service")).toHaveValue("comchan");
  await radio.getByLabel("Region").fill("AUS");
  await save.click();
  await expect(radio.getByRole("switch", { name: "comchan" })).toBeChecked();
  await expect(observer.getByText(/^Connected/)).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(radio.getByLabel("Add a known service")).toHaveValue("");
  await accessible();
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const right = async (l: Locator) => l.evaluate((el) => el.getBoundingClientRect().right);
  const services = radio.getByLabel("Add a known service");
  expect(await right(services)).toBeLessThanOrEqual(await right(services.locator("xpath=ancestor::form")));
  if (process.env.SHOTS) await radio.screenshot({ path: `${process.env.SHOTS}/observer-phone.png` });
  await page.setViewportSize({ width: 1280, height: 720 });
  if (process.env.SHOTS) await radio.screenshot({ path: `${process.env.SHOTS}/observer.png` });
  // No wider than a form needs on a wide screen.
  await page.setViewportSize({ width: 1920, height: 1080 });
  const width = async (l: Locator) => (await l.boundingBox())!.width;
  expect(await width(observer)).toBeLessThanOrEqual(672);
  expect(await width(own)).toBeGreaterThan(800);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/observer-wide.png` });
  await page.setViewportSize({ width: 1280, height: 720 });
  await radio.getByRole("button", { name: "Turn off" }).click();
  await expect(radio.getByText("Off: this radio publishes nothing.")).toBeVisible();

  // On the brokers' page a service fills in the form, with the login its observers share. One that
  // gives each user a login asks for it.
  await page.goto("/settings/brokers");
  const known = page.getByLabel("Known service");
  await known.selectOption("inwmesh");
  await expect(page.getByLabel("Username").last()).toBeVisible();
  await expect(page.getByLabel("Username").last()).toHaveValue("");
  await expect(page.getByText("Fill in the username and password this service gave you.")).toBeVisible();
  await known.selectOption("tennmesh");
  await expect(page.getByLabel("Username").last()).toHaveValue("mqttfeed");
  await expect(page.getByLabel("Password").last()).not.toHaveValue("");
  await expect(page.getByText("Its observers all share one public login")).toBeVisible();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/login.png`, fullPage: true });
  await known.selectOption("inwmesh");
  await expect(page.getByLabel("Username").last()).toHaveValue("");
  await expect(page.getByLabel("Password").last()).toHaveValue("");
  await known.selectOption("meshsonar");
  await expect(page.getByLabel("Audience").last()).toHaveValue("mqtt.meshsonar.com");
  await accessible();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/brokers.png`, fullPage: true });
  await page.getByRole("button", { name: "Add broker" }).click();
  await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(2);
  await expect(known).toHaveValue("");
  await expect(known.locator("option", { hasText: "meshsonar" })).toHaveCount(0);

  // It publishes to a broker from Atalaya, and says how that goes.
  await page.getByLabel("Name").last().fill("Roof broker");
  await page
    .getByLabel(/^Address/)
    .last()
    .fill("mqtts://mqtt.example.org:8883");
  await page.getByLabel("Login").last().selectOption("none");
  await page.getByRole("button", { name: /^Add/ }).last().click();
  await expect(page.getByText("Roof broker").first()).toBeVisible();
  await page.goto(`${devicePath}?section=observer`);
  await radio.getByLabel("Region").fill("TEST");
  const roof = radio.getByRole("switch", { name: "Roof broker" });
  await roof.click();
  await expect(own.getByText("2 unsaved changes.")).toBeVisible();
  await save.click();
  await expect(radio.getByText(/does not take the region TEST/)).toBeVisible();
  await radio.getByLabel("Region").fill("AUS");
  await save.click();
  await expect(radio.getByText("Publishing as AUS")).toBeVisible();
  await expect(observer.getByText(/^Connected/)).toBeVisible();
  // Without its last broker it publishes nothing.
  await roof.click();
  await own.getByRole("button", { name: "Discard" }).click();
  await expect(roof).toBeChecked();
  await roof.click();
  await save.click();
  await expect(radio.getByText("Off: this radio publishes nothing.")).toBeVisible();
  await expect(roof).not.toBeChecked();

  // It finds newer firmware for itself, and installs it when asked: once it fails, then it works.
  const shot = async (name: string) => {
    if (!process.env.SHOTS) return;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: `${process.env.SHOTS}/update-${name}.png` });
  };
  const comeBack = async (firmware: string, update: NonNullable<RadioInfo["update"]>) => {
    connection.stop();
    await connection.closed;
    const now = { features: ["nodes", "update"], radio: { ...v4.radio, firmware, update } };
    connection = stack.startDevice(apiKey, { ...v4, ...now }, device.answer);
  };
  const found = { checkedAt: Date.now(), version: "1.20.0" };
  await comeBack("1.19.0", found);
  await expect(own.getByText("Firmware 1.20.0 is available.")).toBeVisible();
  await accessible();
  await shot("available");
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/edges");
  await expect(page.getByText("New firmware", { exact: true })).toBeVisible();
  await page.goto(devicePath);
  await own.getByRole("button", { name: "Update now" }).click();
  await shot("asked");
  await page.getByRole("alertdialog").getByRole("button", { name: "Update now" }).click();
  await expect(own.getByText("Installing 1.20.0.")).toBeVisible();
  await expect(own.getByRole("button", { name: "Restart", exact: true })).toBeDisabled();
  await shot("installing");
  await comeBack("1.19.0", { ...found, failed: "manifest HTTP 404" });
  await expect(own.getByText(/The update to 1\.20\.0 did not work\. manifest HTTP 404/)).toBeVisible();
  await accessible();
  await shot("failed");
  await own.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Try again" }).click();
  await expect(own.getByText("Installing 1.20.0.")).toBeVisible();
  await comeBack("1.20.0", { checkedAt: Date.now() });
  await expect(own.getByText("The device now runs 1.20.0.")).toBeVisible();
  expect(device.updates()).toBe(2);
  await accessible();
  await shot("updated");

  // Removed by its owner, it comes back only when they say so.
  await radio.getByRole("button", { name: "Disable" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Disable" }).click();
  await radio.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(radio).toBeHidden();
  await accessible();
  await page.getByRole("button", { name: /^Attach this device/ }).click();
  await expect(radio.getByText("Connected", { exact: true })).toBeVisible();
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
