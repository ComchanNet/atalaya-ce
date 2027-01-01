export interface EdgeDeployOptions {
  apiKey: string;
  publicUrl: string;
  image: string;
}

export interface EdgeDeployFormat {
  id: string;
  /** The tab's name. */
  label: string;
  copyLabel: string;
  /** What to do with the snippet. A part in backquotes is shown as code. */
  hint: string;
  snippet: (options: EdgeDeployOptions) => string;
}

/** The edge refuses a plain HTTP server unless it is told to accept one. */
const isInsecure = (url: string) => url.startsWith("http://");

export function dockerRunSnippet({ apiKey, publicUrl, image }: EdgeDeployOptions): string {
  return [
    "docker run -d --name atalaya-edge --restart unless-stopped \\",
    "  -v /dev:/dev --device-cgroup-rule='c 166:* rmw' --device-cgroup-rule='c 188:* rmw' \\",
    "  --group-add dialout \\",
    "  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \\",
    `  -e ATALAYA_API_KEY=${apiKey} \\`,
    `  -e ATALAYA_URL=${publicUrl} \\`,
    ...(isInsecure(publicUrl) ? ["  -e ATALAYA_ALLOW_INSECURE=true \\"] : []),
    `  ${image}`,
  ].join("\n");
}

/** A double-quoted YAML string. Compose reads `$` as the start of a variable, so it is doubled. */
const composeString = (value: string) => JSON.stringify(value).replaceAll("$", "$$$$");

/** A whole compose.yaml that starts the same container as the docker run command. */
export function dockerComposeSnippet({ apiKey, publicUrl, image }: EdgeDeployOptions): string {
  return [
    "services:",
    "  atalaya-edge:",
    `    image: ${composeString(image)}`,
    "    container_name: atalaya-edge",
    "    restart: unless-stopped",
    "    environment:",
    `      ATALAYA_API_KEY: ${composeString(apiKey)}`,
    `      ATALAYA_URL: ${composeString(publicUrl)}`,
    ...(isInsecure(publicUrl) ? ['      ATALAYA_ALLOW_INSECURE: "true"'] : []),
    "    volumes:",
    "      - /dev:/dev",
    "    device_cgroup_rules:",
    '      - "c 166:* rmw"',
    '      - "c 188:* rmw"',
    "    group_add:",
    "      - dialout",
    "    read_only: true",
    "    tmpfs:",
    "      - /tmp",
    "    cap_drop:",
    "      - ALL",
    "    security_opt:",
    "      - no-new-privileges",
    "",
  ].join("\n");
}

/** What to type on a MeshCore device that runs the edge itself. It takes no plain HTTP server. */
export function deviceSnippet({ apiKey, publicUrl }: EdgeDeployOptions): string {
  return [
    `set atalaya.url ${publicUrl}`,
    `set atalaya.key ${apiKey}`,
    "set atalaya.enabled on",
    "get atalaya.status",
  ].join("\n");
}

/** The ways to start an edge, in the order of their tabs. The first is shown at first. */
export const EDGE_DEPLOY_FORMATS: readonly [EdgeDeployFormat, ...EdgeDeployFormat[]] = [
  {
    id: "docker-run",
    label: "docker run",
    copyLabel: "Copy command",
    hint: "Run this command on the computer your radios are plugged into. It gives the edge `/dev`, so radios plugged in later can be added without restarting it.",
    snippet: dockerRunSnippet,
  },
  {
    id: "docker-compose",
    label: "Docker Compose",
    copyLabel: "Copy file",
    hint: "Save this as `compose.yaml` on the computer your radios are plugged into, then run `docker compose up -d` in the same folder. The file holds the key, so keep it private.",
    snippet: dockerComposeSnippet,
  },
  {
    id: "device",
    label: "On a MeshCore device",
    copyLabel: "Copy lines",
    hint: "For a companion radio whose firmware has the Atalaya edge built in, with Wi-Fi set up. Type these lines one at a time on its own console (USB, app or web client). Its radio then appears by itself. The server needs an `https://` address.",
    snippet: deviceSnippet,
  },
];
