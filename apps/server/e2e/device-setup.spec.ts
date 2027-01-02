import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { companionConsole, heltecV4, type SimulatedDevice } from "../test/simulated-device";
import { FakeV4, fakeSerial, type Connected } from "./fake-serial";
import { startStack, type Stack } from "./stack";

// Setting up a device in the browser, with a simulated Heltec V4 on its USB port.
test.describe.configure({ mode: "serial" });

const WIFI = "correct-horse-battery";
let stack: Stack;
let page: Page;
let serial: Awaited<ReturnType<typeof fakeSerial>>;
let roof: FakeV4;
/** What the page sent, and what the browser complained about. */
const sent: string[] = [];
const complaints: string[] = [];

function v4(settings?: Record<string, string>) {
  let connection: SimulatedDevice | undefined;
  const online = ({ apiKey, name, publicKey }: Connected) => {
    const device = heltecV4(publicKey);
    connection = stack.startDevice(
      apiKey,
      { ...device, radio: { ...device.radio, name } },
      companionConsole({ name }).answer,
    );
  };
  return new FakeV4(WIFI, online, () => connection?.stop(), settings);
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  stack = await startStack();
  const context = await browser.newContext({ baseURL: stack.url });
  page = await context.newPage();
  page.on("request", (r) => sent.push(`${r.url()} ${r.postData() ?? ""}`));
  page.on("pageerror", (e) => complaints.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) complaints.push(m.text());
  });
  await page.goto("/");
  await page.getByLabel(/username/i).fill("admin");
  await page.getByLabel("Password", { exact: true }).fill(stack.adminPassword);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/change-password/);
  const next = randomBytes(12).toString("hex");
  await page.locator("input[name=currentPassword]").fill(stack.adminPassword);
  await page.locator("input[name=newPassword]").fill(next);
  await page.locator("input[name=confirm]").fill(next);
  await page.locator("button[type=submit]").click();
  await expect(page.getByRole("button", { name: /^Notifications/ })).toBeVisible();
});
test.afterAll(async () => {
  await page?.context().close();
  await stack?.stop();
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) console.log(stack?.logs(), complaints);
});

/** Passes the accessibility checks in both themes, and fits a phone. */
async function good(name: string) {
  const look = async () => {
    const axe = new AxeBuilder({ page }).setLegacyMode(true);
    const { violations } = await axe
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect.soft(violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.html}`))).toEqual([]);
  };
  await look();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true });
  await page.evaluate(() => void (document.documentElement.dataset.theme = "dark"));
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished),
    ),
  );
  await look();
  if (process.env.SHOTS)
    await page.screenshot({ path: `${process.env.SHOTS}/${name}-dark.png`, fullPage: true });
  await page.evaluate(() => void (document.documentElement.dataset.theme = "light"));
  await page.setViewportSize({ width: 320, height: 640 });
  expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(320);
  // Nor does a field stick out of the box it is in, which the page's width does not show.
  const sticksOut = await page.locator("main").evaluate((main) =>
    [...main.querySelectorAll("input, select, button, pre")]
      .filter((el) => {
        const { right } = el.getBoundingClientRect();
        for (let box = el.parentElement; box && box !== main; box = box.parentElement)
          if (right > box.getBoundingClientRect().right + 1) return true;
        return false;
      })
      .map((el) => `${el.tagName} ${el.id || el.textContent}`),
  );
  expect.soft(sticksOut, name).toEqual([]);
  if (process.env.SHOTS)
    await page.screenshot({ path: `${process.env.SHOTS}/${name}-phone.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
}

const press = (name: string | RegExp) => page.getByRole("button", { name }).click();
const title = (text: string | RegExp) => page.getByRole("heading", { name: text });
const asksBeforeLeaving = () =>
  page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

async function connect() {
  await page.goto("/edges/setup");
  await press("Connect over USB");
  await expect(page.getByText("Heltec V4 found.")).toBeVisible({ timeout: 40_000 });
}
async function settings(password = WIFI) {
  await press("Continue");
  await page.getByLabel("Network", { exact: true }).fill("Hilltop");
  await page.getByLabel("Password", { exact: true }).fill(password);
}
async function install(button: string) {
  await press("Continue");
  await expect(title("Ready to install")).toBeVisible();
  await expect(page.getByRole("button", { name: button })).toBeDisabled();
  await page.getByLabel("The board on this cable is a Heltec V4.").check();
  await press(button);
}

test("says which browsers can do it, in one that cannot", async () => {
  const other = await page.context().newPage();
  await other.addInitScript(() => Object.defineProperty(navigator, "serial", { value: undefined }));
  await other.goto("/edges/setup");
  await expect(other.getByText("This browser cannot reach USB devices")).toBeVisible();
  await expect(other.getByText(/Chrome, Edge or Firefox on a computer/)).toBeVisible();
  await expect(other.getByRole("button", { name: "Connect over USB" })).toBeHidden();
  await other.close();
  serial = await fakeSerial(page);
});

test("erases a device, sets it up and waits until it is online with its observer", async () => {
  test.setTimeout(150_000);
  roof = v4();
  serial.plug(roof);
  await page.goto("/edges");
  await good("edges");
  await page.getByRole("link", { name: "Set up a device" }).click();
  await expect(title("Which board is it?")).toBeVisible();
  await good("device");
  await press("Connect over USB");
  await expect(page.getByText("Heltec V4 found.")).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText(/MeshCore v1\.19\.0\.2-atalaya as “Porch”/)).toBeVisible();
  await expect(page.getByLabel(/^Keep its settings/)).toBeChecked();
  await page.getByLabel(/^Erase everything/).check();
  await good("found");

  // What the device cannot take is refused here, and not after it was erased.
  await settings();
  await page.getByLabel("Name on the mesh").fill("Roof:V4");
  await press("Continue");
  await expect(page.getByText(/cannot have any of these/)).toBeVisible();
  await expect(page.getByLabel("Name on the mesh")).toBeFocused();
  await page.getByLabel("Name on the mesh").fill("Roof V4");
  await page.getByLabel("Frequency and modulation").selectOption("us");
  await page.getByRole("switch", { name: "MQTT observer" }).click();
  await page.getByLabel("Region").fill("aus");
  // The many known services are in a menu; those chosen are listed, and can be taken out again.
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  for (const name of ["comchan", "meshmapper"])
    await page.getByLabel("Add a known service").selectOption(name);
  await page.getByLabel(/^meshmapper/).uncheck();
  await expect(page.getByLabel(/^comchan/)).toBeChecked();
  await good("settings");
  await press("Continue");
  await expect(page.getByText(/cannot be undone/)).toBeVisible();
  await good("review");

  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  await page.getByLabel("The board on this cable is a Heltec V4.").check();
  expect(await asksBeforeLeaving()).toBe(false);
  let erased!: () => void;
  roof.holdErase = new Promise<void>((r) => (erased = r));
  await press("Erase and install");
  // The chip does not say how far it is, so neither does the page.
  await expect.poll(asksBeforeLeaving).toBe(true);
  const step = page.locator("[aria-current=step]");
  await expect(step).toHaveText(/Erasing the device.*up to a minute/);
  await expect(page.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
  await good("erasing");
  erased();
  await expect(step).toHaveText(/Writing the firmware.*%/, { timeout: 30_000 });
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", /[1-9]/, { timeout: 30_000 });
  roof.hold = hold;
  expect(await asksBeforeLeaving()).toBe(true);
  await page.getByRole("link", { name: "Connected radios" }).first().click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  // The browser's own Back button too, each time.
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => history.back());
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("alertdialog")).toBeHidden();
  }
  await expect(page).toHaveURL(/\/edges\/setup$/);
  await good("writing");
  release();

  await expect(title("Roof V4 is online")).toBeVisible({ timeout: 60_000 });
  expect(await asksBeforeLeaving()).toBe(false);
  await page.getByText("What the device says").click();
  await expect(page.getByText(/set wifi\.pwd ••••/)).toBeVisible();
  await good("done");
  const shown = await page.content();
  for (const secret of [WIFI, roof.keys[0]!]) expect(shown).not.toContain(secret);

  const { merged } = stack.firmware;
  expect(roof.esp.flash.subarray(0, merged.length).equals(merged)).toBe(true);
  expect(roof.esp.flash.subarray(merged.length, 0xc90000).every((b) => b === 0xff)).toBe(true);
  expect(roof.console.settings).toMatchObject({
    name: "Roof V4",
    radio: "910.525,62.5,7,5",
    "wifi.ssid": "Hilltop",
    "atalaya.url": stack.url,
  });
  await page.getByRole("link", { name: "Open Roof V4" }).click();
  const radio = page.getByRole("region", { name: "Roof V4" }).first();
  await expect(radio.getByText("Connected", { exact: true }).first()).toBeVisible();
  await radio.getByRole("tab", { name: "Observer" }).click();
  await expect(radio.getByText("Publishing as AUS")).toBeVisible();
});

test("keeps a device's settings, and moves its radio from the edge that has it", async () => {
  test.setTimeout(120_000);
  const before = { memory: roof.settingsInMemory(), key: roof.publicKey };
  await connect();
  await settings();
  await expect(page.getByLabel("Name on the mesh")).toHaveValue("Roof V4");
  await expect(page.getByLabel("Frequency and modulation")).toHaveValue("us");
  await page.getByLabel("Name on the mesh").fill("Café roof");
  await install("Install");
  await expect(title("Café roof is online")).toBeVisible({ timeout: 60_000 });
  expect({ memory: roof.settingsInMemory(), key: roof.publicKey }).toEqual(before);
  const { app } = stack.firmware;
  expect(roof.esp.flash.subarray(0x10000, 0x10000 + app.length).equals(app)).toBe(true);

  await expect(page.getByText("This radio is on another edge")).toBeVisible();
  await expect(page.getByText(/Roof V4 has a radio with this key/)).toBeVisible();
  await good("elsewhere");
  await press("Move it here");
  await expect(page.getByText("This radio is on another edge")).toBeHidden();
  await page.getByRole("link", { name: "Open Café roof" }).click();
  await expect(page.getByText("Connected", { exact: true }).first()).toBeVisible();
});

test("starts over when the cable came out while writing", async () => {
  test.setTimeout(120_000);
  const device = v4();
  device.esp.unplugAfter = 40_000;
  serial.plug(device);
  await connect();
  await settings();
  await page.getByLabel("Name on the mesh").fill("Loose cable");
  await install("Install");
  await expect(page.getByText(/^The cable came out at [1-9]\d?%$/)).toBeVisible({ timeout: 40_000 });
  await good("unplugged");
  serial.plugInAgain();
  await press("Install again");
  await expect(title("Loose cable is online")).toBeVisible({ timeout: 60_000 });
});

test("takes another Wi-Fi password without writing again, or another key", async () => {
  test.setTimeout(120_000);
  const device = v4();
  serial.plug(device);
  // Its time is the test's: the device gets a minute to join.
  await page.clock.install();
  await connect();
  await settings("wrong-password");
  await page.getByLabel("Name on the mesh").fill("Shed");
  await install("Install");
  await expect(page.locator("[aria-current=step]", { hasText: "Joining Hilltop" })).toBeVisible({
    timeout: 40_000,
  });
  await expect.poll(() => device.console.restarts).toBe(1);
  await page.waitForTimeout(3_500);
  await page.clock.fastForward(70_000);
  await expect(page.getByText("It did not join “Hilltop”")).toBeVisible();
  await good("no-wifi");
  const written = device.updates;
  await page.getByLabel("Password", { exact: true }).fill(WIFI);
  await press("Try again");
  await expect(title("Shed is online")).toBeVisible({ timeout: 60_000 });
  expect(device.updates).toBe(written);

  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  const made = await db.query("SELECT count(*)::int AS n FROM edges WHERE name = 'Shed'");
  const setups = await db.query(
    "SELECT details FROM audit_events WHERE action = 'edge.device_setup' ORDER BY id",
  );
  await db.end();
  expect(made.rows[0].n).toBe(1);
  expect(setups.rows.map((r) => r.details.erased)).toEqual([true, false, false, false]);
});

test("makes one edge, also when the server's answer with its key is lost", async () => {
  test.setTimeout(120_000);
  serial.plug(v4());
  await connect();
  await settings();
  await page.getByLabel("Name on the mesh").fill("Bad line");
  let lost = 0;
  await page.route("**/edges/setup", async (route) => {
    if (lost || !route.request().postData()?.includes("Bad line")) return route.fallback();
    lost++;
    await route.fetch();
    await route.abort();
  });
  await install("Install");
  await expect(page.getByText(/Atalaya could not be reached/)).toBeVisible({ timeout: 60_000 });
  await press("Try again");
  await expect(title("Bad line is online")).toBeVisible({ timeout: 60_000 });
  await page.unroute("**/edges/setup");
  expect(lost).toBe(1);
  const db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  const made = await db.query("SELECT count(*)::int AS n FROM edges WHERE name = 'Bad line'");
  await db.end();
  expect(made.rows[0].n).toBe(1);
});

test("lets go of the device when the page is left while it installs", async () => {
  test.setTimeout(120_000);
  const device = v4();
  serial.plug(device);
  await connect();
  await settings();
  await page.getByLabel("Name on the mesh").fill("Left alone");
  await install("Install");
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", /[1-9]/, { timeout: 30_000 });
  let release!: () => void;
  device.hold = new Promise<void>((r) => (release = r));
  await page.evaluate(() => history.back());
  await page.getByRole("alertdialog").getByRole("button", { name: "Leave" }).click();
  await expect(title("Add an edge")).toBeVisible();
  release();
  // Longer than the rest of an installation takes: it must not go on unseen, and make an edge.
  await page.waitForTimeout(12_000);
  expect(device.console.settings["atalaya.key"]).toBeUndefined();
  await page.getByRole("link", { name: "Set up a device" }).click();
  await press("Connect over USB");
  await expect(page.getByText("Heltec V4 found.")).toBeVisible({ timeout: 40_000 });
  await page.goto("/edges");
  await expect(page.getByText("Left alone")).toHaveCount(0);
});

test("never sent the Wi-Fi password to the server, and ran without complaints", async () => {
  expect(sent.length).toBeGreaterThan(20);
  for (const secret of [WIFI, "wrong-password", encodeURIComponent(WIFI)])
    expect(sent.filter((r) => r.includes(secret))).toEqual([]);
  expect(complaints).toEqual([]);
});
