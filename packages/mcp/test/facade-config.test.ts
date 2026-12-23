import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ZodError } from "zod";

import { defaultNovaMcpConfigPath, loadConfig } from "../src/facade/config.js";

/**
 * Covers the facade YAML loader at `src/facade/config.ts`.
 *  - valid v1 with stdio + http downstreams
 *  - bad version throws (Zod refusal)
 *  - env interpolation replaces known vars and leaves unknown
 *    literal (as a visible breadcrumb, not a silent empty string)
 *  - missing file returns null
 *  - malformed YAML throws
 *  - every `${VAR}` in a string, array item or map value is replaced,
 *    names that are not identifiers and bare `$VAR` stay literal, and
 *    interpolation runs before validation
 *  - `NOVA_MCP_CONFIG` (trimmed) picks the default path, blank falls
 *    back to ~/.llamactl/nova-mcp.yaml
 */

let workDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nova-mcp-cfg-"));
});
afterEach(() => {
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(workDir, { recursive: true, force: true });
});

function writeCfg(name: string, body: string): string {
  const p = join(workDir, name);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- file under the test-owned mkdtempSync tempdir; writing a canned config fixture
  writeFileSync(p, body);
  return p;
}

describe("facade/config loadConfig", () => {
  test("loads a valid v1 config with stdio + http downstreams", () => {
    const path = writeCfg(
      "ok.yaml",
      `version: 1
downstreams:
  - name: llamactl
    transport: stdio
    command: llamactl-mcp
    args: []
  - name: sirius
    transport: http
    url: http://127.0.0.1:4401/mcp
    token: tok-abc
`,
    );
    const cfg = loadConfig({ path });
    expect(cfg).not.toBeNull();
    expect(cfg!.version).toBe(1);
    expect(cfg!.downstreams).toHaveLength(2);
    const stdio = cfg!.downstreams[0]!;
    expect(stdio.name).toBe("llamactl");
    expect(stdio.transport).toBe("stdio");
    if (stdio.transport === "stdio") {
      expect(stdio.command).toBe("llamactl-mcp");
      expect(stdio.args).toEqual([]);
    }
    const http = cfg!.downstreams[1]!;
    expect(http.name).toBe("sirius");
    expect(http.transport).toBe("http");
    if (http.transport === "http") {
      expect(http.url).toBe("http://127.0.0.1:4401/mcp");
      expect(http.token).toBe("tok-abc");
    }
  });

  test("bad version throws", () => {
    const path = writeCfg(
      "badver.yaml",
      `version: 2
downstreams: []
`,
    );
    expect(() => loadConfig({ path })).toThrow();
  });

  test("env interpolation replaces known vars and leaves missing literal", () => {
    process.env["KNOWN"] = "resolved-value";
    delete process.env["MISSING"];
    const path = writeCfg(
      "interp.yaml",
      `version: 1
downstreams:
  - name: a
    transport: http
    url: http://example.com/mcp
    token: \${KNOWN}
  - name: b
    transport: stdio
    command: some-mcp
    args: []
    env:
      MISSING_VAR: \${MISSING}
`,
    );
    const cfg = loadConfig({ path });
    expect(cfg).not.toBeNull();
    const http = cfg!.downstreams[0]!;
    if (http.transport === "http") {
      expect(http.token).toBe("resolved-value");
    }
    const stdio = cfg!.downstreams[1]!;
    if (stdio.transport === "stdio") {
      expect(stdio.env?.["MISSING_VAR"]).toBe("${MISSING}");
    }
  });

  test("missing file returns null", () => {
    const cfg = loadConfig({ path: join(workDir, "does-not-exist.yaml") });
    expect(cfg).toBeNull();
  });

  test("malformed YAML throws", () => {
    const path = writeCfg("bad.yaml", ": : : not valid yaml [\n");
    expect(() => loadConfig({ path })).toThrow();
  });
});

describe("facade/config interpolation", () => {
  test("replaces each placeholder in strings, array items and map values; others stay literal", () => {
    process.env["NOVA_CFG_NAME"] = "named";
    process.env["NOVA_CFG_BIN"] = "/opt/nova/bin";
    process.env["NOVA_CFG_HOST"] = "host-a";
    process.env["NOVA_CFG_PORT"] = "8080";
    process.env["NOVA_CFG_TOKEN"] = "tok-x";
    // Set so that a regex accepting a leading digit would have a value to substitute.
    process.env["1NOVA_CFG_HOST"] = "digit-first";
    const path = writeCfg(
      "multi.yaml",
      `version: 1
downstreams:
  - name: \${NOVA_CFG_NAME}
    transport: stdio
    command: \${NOVA_CFG_BIN}/serve
    args: ["--host", "\${NOVA_CFG_HOST}:\${NOVA_CFG_PORT}", "$NOVA_CFG_HOST", "\${1NOVA_CFG_HOST}"]
    env:
      TOKEN: \${NOVA_CFG_TOKEN}
`,
    );
    const cfg = loadConfig({ path });
    expect(cfg).toEqual({
      version: 1,
      downstreams: [
        {
          name: "named",
          transport: "stdio",
          command: "/opt/nova/bin/serve",
          args: ["--host", "host-a:8080", "$NOVA_CFG_HOST", "${1NOVA_CFG_HOST}"],
          env: { TOKEN: "tok-x" },
        },
      ],
    });
  });

  test("runs before validation: a resolved url loads, an unresolved one is refused", () => {
    const path = writeCfg(
      "url.yaml",
      `version: 1
downstreams:
  - name: remote
    transport: http
    url: \${NOVA_CFG_URL}
`,
    );
    delete process.env["NOVA_CFG_URL"];
    expect(() => loadConfig({ path })).toThrow(ZodError);

    process.env["NOVA_CFG_URL"] = "http://localhost:4401/mcp";
    const cfg = loadConfig({ path });
    const http = cfg!.downstreams[0]!;
    expect(http.transport).toBe("http");
    if (http.transport === "http") {
      expect(http.url).toBe("http://localhost:4401/mcp");
    }
  });
});

describe("facade/config defaultNovaMcpConfigPath", () => {
  const homeDefault = join(homedir(), ".llamactl", "nova-mcp.yaml");

  test("NOVA_MCP_CONFIG wins and is trimmed", () => {
    expect(defaultNovaMcpConfigPath({ NOVA_MCP_CONFIG: "  /explicit/nova-mcp.yaml  " })).toBe(
      "/explicit/nova-mcp.yaml",
    );
  });

  test("a blank or missing NOVA_MCP_CONFIG falls back to ~/.llamactl/nova-mcp.yaml", () => {
    expect(defaultNovaMcpConfigPath({ NOVA_MCP_CONFIG: "   " })).toBe(homeDefault);
    expect(defaultNovaMcpConfigPath({})).toBe(homeDefault);
  });

  test("loadConfig without a path reads the file NOVA_MCP_CONFIG names", () => {
    process.env["NOVA_MCP_CONFIG"] = writeCfg("from-env.yaml", "version: 1\ndownstreams: []\n");
    expect(loadConfig()).toEqual({ version: 1, downstreams: [] });
  });
});
