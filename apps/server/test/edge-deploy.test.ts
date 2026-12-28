import { describe, expect, it } from "vitest";
import {
  deviceSnippet,
  dockerComposeSnippet,
  dockerRunSnippet,
  EDGE_DEPLOY_FORMATS,
} from "../src/lib/edge-deploy";

const options = {
  apiKey: "atl_edge_0a1b2c3d_abc-DEF_123",
  publicUrl: "https://atalaya.example.org",
  image: "ghcr.io/comchannet/atalaya-edge:latest",
};

describe("edge deploy snippets", () => {
  it("writes a compose file with the settings of the docker run command", () => {
    expect(dockerComposeSnippet(options)).toBe(`services:
  atalaya-edge:
    image: "ghcr.io/comchannet/atalaya-edge:latest"
    container_name: atalaya-edge
    restart: unless-stopped
    environment:
      ATALAYA_API_KEY: "atl_edge_0a1b2c3d_abc-DEF_123"
      ATALAYA_URL: "https://atalaya.example.org"
    volumes:
      - /dev:/dev
    device_cgroup_rules:
      - "c 166:* rmw"
      - "c 188:* rmw"
    group_add:
      - dialout
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges
`);
  });

  it("keeps the docker run command as it was", () => {
    expect(dockerRunSnippet(options)).toBe(
      `docker run -d --name atalaya-edge --restart unless-stopped \\
  -v /dev:/dev --device-cgroup-rule='c 166:* rmw' --device-cgroup-rule='c 188:* rmw' \\
  --group-add dialout \\
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \\
  -e ATALAYA_API_KEY=atl_edge_0a1b2c3d_abc-DEF_123 \\
  -e ATALAYA_URL=https://atalaya.example.org \\
  ghcr.io/comchannet/atalaya-edge:latest`,
    );
  });

  it("allows an insecure server only when its address is plain HTTP", () => {
    for (const { id, snippet } of EDGE_DEPLOY_FORMATS) {
      if (id === "device") continue; // it has no such setting
      expect(snippet(options)).not.toContain("ATALAYA_ALLOW_INSECURE");
      expect(snippet({ ...options, publicUrl: "http://10.0.0.5:3000" })).toMatch(
        /ATALAYA_ALLOW_INSECURE(=true|: "true")/,
      );
    }
  });

  it("gives a device the server and the key as console lines", () => {
    expect(deviceSnippet(options)).toBe(`set atalaya.url https://atalaya.example.org
set atalaya.key atl_edge_0a1b2c3d_abc-DEF_123
set atalaya.enabled on
get atalaya.status`);
  });

  it("keeps compose from reading a dollar sign as a variable", () => {
    expect(dockerComposeSnippet({ ...options, image: "registry/$team/edge" })).toContain(
      'image: "registry/$$team/edge"',
    );
  });
});
