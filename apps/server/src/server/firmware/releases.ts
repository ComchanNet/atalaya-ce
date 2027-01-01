// The firmware MeshCore and the observer project publish on GitHub, as far as Atalaya can install it on
// a radio over USB. The list is kept in Redis for an hour, and served when it is older while GitHub does
// not answer. A file counts only if GitHub gives its SHA-256, which the download is checked against.
import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { z } from "zod";
import { MAX_FIRMWARE_FILE_BYTES } from "@atalaya/protocol";
import { parseFirmwareName, type FirmwareStage } from "@/lib/firmware-files";
import { ConflictError } from "../dal/errors";

/** `atalaya`: the firmware with the Atalaya edge built in, which a browser installs on a new device. */
export type ReleaseSource = "official" | "observer" | "atalaya";
export const RELEASE_REPOS = {
  official: "meshcore-dev/MeshCore",
  observer: "agessaman/MeshCore",
  atalaya: "ComchanNet/MeshCore",
} as const satisfies Record<ReleaseSource, string>;

interface Asset {
  name: string;
  size: number;
  sha256: string;
  url: string;
}
export interface ReleaseFile extends Asset {
  board: string;
  /** The same build as a whole flash, for a radio that is erased first. Only from `atalaya`. */
  merged?: Asset;
}
export interface FirmwareRelease {
  version: string;
  stage: FirmwareStage;
  publishedAt: string;
  /** The release's page on GitHub. */
  page: string;
  files: ReleaseFile[];
}
export interface ReleaseList {
  fetchedAt: number;
  releases: FirmwareRelease[];
}

const FRESH_MS = 60 * 60_000;
const KEEP_S = 7 * 24 * 3600;
/** GitHub did not answer, or has had enough of us: it is left alone this long. */
const FAILED_S = 5 * 60;
const LIST_TIMEOUT_MS = 20_000;
const FILE_TIMEOUT_MS = 60_000;
export const releasesKey = (source: ReleaseSource) => `atalaya:firmware-releases:1:${source}`;
export const releasesFailedKey = (source: ReleaseSource) => `${releasesKey(source)}:failed`;

const githubReleases = z.array(
  z.object({
    tag_name: z.string(),
    draft: z.boolean().optional(),
    prerelease: z.boolean().optional(),
    published_at: z.string().nullish(),
    html_url: z.string(),
    assets: z.array(
      z.object({
        name: z.string(),
        size: z.number(),
        digest: z.string().nullish(),
        browser_download_url: z.string(),
      }),
    ),
  }),
);

const STAGES: FirmwareStage[] = ["release", "beta", "alpha"];
const stageOf = (tag: string, version: string, prerelease: boolean): FirmwareStage =>
  /alpha/i.test(tag) || /-alpha/i.test(version)
    ? "alpha"
    : /beta/i.test(tag) ||
        /-(beta|dev|rc)/i.test(version) ||
        (prerelease && !/^observer-mqtt-latest$/.test(tag))
      ? "beta"
      : "release";

/** A file whose SHA-256 GitHub gives, from the place it should come from, and not too large. */
function asset(a: z.infer<typeof githubReleases>[number]["assets"][number], from: string): Asset | undefined {
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(a.digest ?? "")?.[1];
  if (!sha256 || a.size > MAX_FIRMWARE_FILE_BYTES || !a.browser_download_url.startsWith(from))
    return undefined;
  return { name: a.name, size: a.size, sha256, url: a.browser_download_url };
}

/** The builds in GitHub's answer that can be installed over USB: newest first, tried ones before others. */
export function installable(source: ReleaseSource, answer: unknown): FirmwareRelease[] {
  const wanted = source === "official" ? "usb" : "observer";
  const from = `https://github.com/${RELEASE_REPOS[source]}/releases/`;
  const found = new Map<string, FirmwareRelease>();
  for (const r of githubReleases.parse(answer)) {
    if (r.draft || !r.html_url.startsWith(from)) continue;
    const names = new Set(r.assets.map((a) => a.name));
    const usable = new Map(
      r.assets.flatMap((a) => asset(a, `${from}download/`) ?? []).map((a) => [a.name, a]),
    );
    for (const a of usable.values()) {
      const name = parseFirmwareName(a.name);
      if (name?.role !== wanted) continue;
      // Every ESP32 build also comes as a whole flash; a .bin without one is for another chip.
      const program = a.name.endsWith(".bin") && !a.name.endsWith("-merged.bin");
      if (!a.name.endsWith(".zip") && !(program && names.has(a.name.replace(/\.bin$/, "-merged.bin"))))
        continue;
      const merged = source === "atalaya" ? usable.get(a.name.replace(/\.bin$/, "-merged.bin")) : undefined;
      if (source === "atalaya" && !merged) continue;
      const stage = stageOf(r.tag_name, name.version, !!r.prerelease);
      // Some of the observer project's releases hold two versions, and are added to over time.
      const key = `${r.tag_name} ${name.version}`;
      const release = found.get(key) ?? {
        version: name.version,
        stage,
        publishedAt: r.published_at ?? "",
        page: r.html_url,
        files: [],
      };
      if (!release.files.some((f) => f.board === name.board))
        release.files.push({ board: name.board, ...a, ...(merged ? { merged } : {}) });
      found.set(key, release);
    }
  }
  const numbers = (v: string) => (v.match(/\d+/g) ?? []).map(Number);
  const byVersion = (a: string, b: string) => {
    const [x, y] = [numbers(a), numbers(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++)
      if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    return 0;
  };
  return [...found.values()]
    .map((r) => ({
      ...r,
      files: r.files.sort((a, b) => a.board.localeCompare(b.board, "en", { sensitivity: "base" })),
    }))
    .sort(
      (a, b) =>
        STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) ||
        byVersion(a.version.replace(/-.*/, ""), b.version.replace(/-.*/, "")) ||
        b.publishedAt.localeCompare(a.publishedAt),
    );
}

type Fetch = typeof fetch;
const HEADERS = { "user-agent": "Atalaya", accept: "application/vnd.github+json" };
const UNREACHABLE =
  "Atalaya could not reach GitHub for the list of firmware. Try again later, or upload the file.";

async function known(redis: Redis, source: ReleaseSource): Promise<ReleaseList | null> {
  const text = await redis.get(releasesKey(source));
  return text ? (JSON.parse(text) as ReleaseList) : null;
}

/** What is published now, or when GitHub was last asked. Throws when neither is to be had. */
export async function firmwareReleases(
  redis: Redis,
  source: ReleaseSource,
  get: Fetch = fetch,
): Promise<ReleaseList> {
  const kept = await known(redis, source);
  if (kept && Date.now() - kept.fetchedAt < FRESH_MS) return kept;
  if (!(await redis.exists(releasesFailedKey(source)))) {
    // Those who ask at the same time share one answer.
    const asked = asking.get(source) ?? askGitHub(redis, source, get);
    asking.set(source, asked);
    const list = await asked.finally(() => asking.delete(source));
    if (list) return list;
  }
  if (kept) return kept;
  throw new ConflictError(UNREACHABLE);
}

const asking = new Map<ReleaseSource, Promise<ReleaseList | null>>();

/** Null when it cannot be had now, which is remembered for a while. */
async function askGitHub(redis: Redis, source: ReleaseSource, get: Fetch): Promise<ReleaseList | null> {
  try {
    const res = await get(`https://api.github.com/repos/${RELEASE_REPOS[source]}/releases?per_page=12`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list: ReleaseList = { fetchedAt: Date.now(), releases: installable(source, await res.json()) };
    await redis.set(releasesKey(source), JSON.stringify(list), "EX", KEEP_S);
    return list;
  } catch {
    await redis.set(releasesFailedKey(source), "1", "EX", FAILED_S);
    return null;
  }
}

/** The newest tried version, as far as is known without asking GitHub now. */
export async function newestKnown(redis: Redis, source: ReleaseSource): Promise<string | null> {
  return (await known(redis, source))?.releases.find((r) => r.stage === "release")?.version ?? null;
}

/** Downloads a release's file and makes sure it is the one GitHub lists. */
export async function downloadFirmware(
  file: Omit<ReleaseFile, "board" | "merged">,
  get: Fetch = fetch,
): Promise<Buffer> {
  const failed = () => new ConflictError("Atalaya could not download that file from GitHub. Try again.");
  try {
    const res = await get(file.url, {
      headers: { "user-agent": HEADERS["user-agent"] },
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    });
    const bytes = res.ok ? await readUpTo(res.body, file.size) : null;
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw failed();
    return bytes;
  } catch {
    throw failed();
  }
}

/** Reads a body of at most `max` bytes. Null: it is longer, or there is none. */
export async function readUpTo(body: ReadableStream<Uint8Array> | null, max: number): Promise<Buffer | null> {
  if (!body) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > max) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}
