import { describe, expect, it } from "vitest";
import { parseFirmwareName, suggestBoards } from "@/lib/firmware-files";
import { installNotice, type InstallCommand } from "@/lib/firmware-install";
import { downloadFirmware, installable } from "@/server/firmware/releases";

describe("firmware file names", () => {
  it.each([
    ["heltec_v4_companion_radio_usb-v1.19.0-a292187.bin", "heltec_v4", "usb", "v1.19.0"],
    ["Heltec_v3_companion_radio_usb-v1.19.0-a292187-merged.bin", "Heltec_v3", "usb", "v1.19.0"],
    ["LilyGo_T-Echo-Lite_companion_radio_usb-v1.18.0-1a2b3c4.zip", "LilyGo_T-Echo-Lite", "usb", "v1.18.0"],
    [
      "heltec_v4_companion_observer_mqtt-v1.19.0.20-dev-5acfdd7.bin",
      "heltec_v4",
      "observer",
      "v1.19.0.20-dev",
    ],
    [
      "heltec_v4_companion_observer_web-v1.19.0-alpha-5acfdd7.bin",
      "heltec_v4 + web client",
      "observer",
      "v1.19.0-alpha",
    ],
    [
      "heltec_v4_companion_observer_mqtt-v1.19.0.2-atalaya-2dee485.bin",
      "heltec_v4",
      "observer",
      "v1.19.0.2-atalaya",
    ],
  ])("reads %s", (file, board, role, version) => {
    expect(parseFirmwareName(file)).toEqual({ board, role, version });
  });

  it("knows what Atalaya cannot talk to, and what it does not know", () => {
    for (const file of [
      "heltec_v4_repeater-v1.19.0-a292187.bin",
      "RAK_4631_room_server-v1.19.0-a292187.zip",
      "Heltec_v3_companion_radio_ble-v1.19.0-a292187.bin",
      "Heltec_v3_companion_radio_wifi-v1.19.0-a292187.bin",
    ])
      expect(parseFirmwareName(file)?.role).toBe("other");
    expect(parseFirmwareName("firmware.bin")).toBeNull();
  });

  it("suggests the boards that a model may be, and never one with another number", () => {
    const boards = [
      "Heltec_v3",
      "heltec_v4",
      "heltec_v4_tft",
      "Heltec_E213",
      "RAK_4631",
      "t1000e",
      "ThinkNode_M1",
      "ThinkNode_M7",
      "Xiao_S3",
      "Xiao_S3_WIO",
    ];
    expect(suggestBoards("Heltec V4.3 OLED", boards)).toEqual(["heltec_v4", "heltec_v4_tft"]);
    expect(suggestBoards("RAK 4631", boards)).toEqual(["RAK_4631"]);
    expect(suggestBoards("Seeed Tracker T1000-E", boards)).toEqual(["t1000e"]);
    expect(suggestBoards("Elecrow ThinkNode M7", boards)).toEqual(["ThinkNode_M7"]);
    expect(suggestBoards("Xiao S3 WIO", boards)[0]).toBe("Xiao_S3_WIO");
    expect(suggestBoards("Generic ESP32", boards)).toEqual([]);
    expect(suggestBoards(undefined, boards)).toEqual([]);
  });
});

const asset = (repo: string, tag: string, name: string, over: object = {}) => ({
  name,
  size: 1000,
  digest: `sha256:${"a".repeat(64)}`,
  browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${name}`,
  ...over,
});
const release = (repo: string, tag: string, names: (string | [string, object])[], over: object = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: "2026-12-01T00:00:00Z",
  html_url: `https://github.com/${repo}/releases/tag/${tag}`,
  assets: names.map((n) => (typeof n === "string" ? asset(repo, tag, n) : asset(repo, tag, ...n))),
  ...over,
});

describe("the published releases", () => {
  it("lists what can be installed over USB, newest first", () => {
    const repo = "meshcore-dev/MeshCore";
    const both = (name: string) => [`${name}.bin`, `${name}-merged.bin`];
    const usb = "companion_radio_usb-v1.19.0-a292187";
    const list = installable("official", [
      release(repo, "companion-v1.9.0", both("Heltec_v3_companion_radio_usb-v1.9.0-a292187")),
      release(repo, "companion-v1.19.0", [
        ...both(`Heltec_v3_${usb}`),
        ...both("Heltec_v3_companion_radio_ble-v1.19.0-a292187"),
        `RAK_4631_${usb}.zip`,
        `RAK_4631_${usb}.uf2`,
        `PicoW_${usb}.bin`, // not an ESP32: no merged file
        [`Heltec_v2_${usb}.bin`, { digest: null }],
        `Heltec_v2_${usb}-merged.bin`,
        [`t1000e_${usb}.zip`, { browser_download_url: "https://example.com/t1000e.zip" }],
        [`t1000x_${usb}.zip`, { size: 9 * 1024 * 1024 }],
      ]),
      release(repo, "repeater-v1.19.0", both("Heltec_v3_repeater-v1.19.0-a292187")),
      release(repo, "companion-v2.0.0", both("Heltec_v3_companion_radio_usb-v2.0.0-a292187"), {
        draft: true,
      }),
      release("someone/else", "companion-v3.0.0", both("Heltec_v3_companion_radio_usb-v3.0.0-a292187")),
    ]);
    expect(list.map((r) => [r.version, r.stage, r.files.map((f) => f.board)])).toEqual([
      ["v1.19.0", "release", ["Heltec_v3", "RAK_4631"]],
      ["v1.9.0", "release", ["Heltec_v3"]],
    ]);
    expect(list[0]!.files[0]!.name).toBe(`Heltec_v3_${usb}.bin`);
  });

  it("splits an observer release that holds two builds, and puts test versions last", () => {
    const repo = "agessaman/MeshCore";
    const build = (v: string) =>
      ["", "-merged"].map((m) => `heltec_v4_companion_observer_mqtt-${v}-5acfdd7${m}.bin`);
    const list = installable("observer", [
      release(repo, "cwc-alpha-1", build("v1.20.0-alpha"), { prerelease: true }),
      release(repo, "observer-mqtt-beta-latest", [...build("v1.19.0.19-dev"), ...build("v1.19.0.20-dev")], {
        prerelease: true,
      }),
      release(repo, "mbedtls-4k", ["libmbedtls.zip"], { prerelease: true }),
    ]);
    expect(list.map((r) => [r.version, r.stage])).toEqual([
      ["v1.19.0.20-dev", "beta"],
      ["v1.19.0.19-dev", "beta"],
      ["v1.20.0-alpha", "alpha"],
    ]);
  });

  it("lists the Atalaya edge firmware with the file for an erased radio", () => {
    const repo = "ComchanNet/MeshCore";
    const name = (v: string) => `heltec_v4_companion_observer_mqtt-${v}-atalaya-2dee485`;
    const merged = { digest: `sha256:${"b".repeat(64)}`, size: 2000 };
    const both = (v: string, over: object = merged): (string | [string, object])[] => [
      `${name(v)}.bin`,
      [`${name(v)}-merged.bin`, over],
    ];
    const list = installable("atalaya", [
      release(repo, "atalaya-v1.19.0.4", both("v1.19.0.4"), { draft: true }),
      release(repo, "atalaya-v1.19.0.3", both("v1.19.0.3", { digest: null })),
      release(repo, "atalaya-v1.19.0.2", [...both("v1.19.0.2"), "SHA256SUMS"]),
      release(repo, "atalaya-v1.19.0.1", both("v1.19.0.1")),
    ]);
    expect(list.map((r) => [r.version, r.stage])).toEqual([
      ["v1.19.0.2-atalaya", "release"],
      ["v1.19.0.1-atalaya", "release"],
    ]);
    expect(list[0]!.files).toEqual([
      expect.objectContaining({
        name: `${name("v1.19.0.2")}.bin`,
        sha256: "a".repeat(64),
        merged: {
          name: `${name("v1.19.0.2")}-merged.bin`,
          size: 2000,
          sha256: "b".repeat(64),
          url: `https://github.com/${repo}/releases/download/atalaya-v1.19.0.2/${name("v1.19.0.2")}-merged.bin`,
        },
      }),
    ]);
  });

  it("takes a download only if it is the file that GitHub lists", async () => {
    const file = { board: "x", name: "x.bin", size: 3, url: "https://github.com/x" };
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const get =
      (body: string, status = 200) =>
      async () =>
        new Response(body, { status });
    expect((await downloadFirmware({ ...file, sha256: abc }, get("abc"))).toString()).toBe("abc");
    for (const answer of [get("abd"), get("abcd"), get("abc", 404)])
      await expect(downloadFirmware({ ...file, sha256: abc }, answer)).rejects.toThrow(/could not download/);
  });
});

describe("how an install goes", () => {
  const NOW = Date.parse("2026-12-29T12:00:00Z");
  const last = (over: Partial<InstallCommand>) =>
    installNotice(
      { name: "x.bin", to: "v2", status: "acked", completedAt: null, error: null, data: undefined, ...over },
      NOW,
    );
  const ago = (min: number) => new Date(NOW - min * 60_000);

  it("follows the edge's steps, and says how it ended", () => {
    expect(installNotice(null)).toBeNull();
    expect(last({})).toEqual({ state: "installing", name: "x.bin", phase: "fetching", percent: null });
    expect(last({ data: { phase: "writing", percent: 40 } })).toMatchObject({
      phase: "writing",
      percent: 40,
    });
    const done = { status: "succeeded", completedAt: ago(5) };
    expect(last({ ...done, data: { phase: "done", firmware: "v2-abc" } })).toMatchObject({
      state: "installed",
      firmware: "v2-abc",
      address: null,
    });
    expect(
      last({ ...done, data: { phase: "done", address: { host: "10.0.0.5", port: 5000 } } }),
    ).toMatchObject({ firmware: "v2", address: "10.0.0.5" });
    expect(last({ ...done, completedAt: ago(61) })).toBeNull();
    expect(last({ status: "failed", completedAt: ago(61), error: "No." })).toMatchObject({ error: "No." });
    expect(last({ status: "timeout", completedAt: ago(5) })).toMatchObject({ state: "failed" });
    expect(last({ status: "failed", completedAt: ago(1441), error: "No." })).toBeNull();
  });
});
