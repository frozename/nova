# AGENTS.md — Nova

Agent instructions for any AI coding tool (Claude Code, Cursor,
Codex, Copilot) working in this repo. See `README.md` for the
user-facing overview.

## What this repo is

Nova is an AI-provider SDK + MCP server scaffolding:

- `@novaproto/contracts` — canonical Zod schemas + TS interfaces for
  chat, embeddings, models, health, stream, usage; `AiProvider`
  interface; OpenAI-compat adapter factory.
- `@novaproto/mcp-shared` — transport-agnostic helpers for MCP servers
  (audit sink, content envelopes, usage sink + reader).
- `@novaproto/mcp` — unified operator MCP facade. Consumer of the two
  above.
- `@novaproto/exec-primitives` — host-configured execution
  primitives (process supervision, stdio ACP transport + permissions,
  warm-process pool, ACP session bootstrap). No runtime dependencies;
  published to npm.

Nova publishes to npm under the `@novaproto` scope; sibling repos
(`llamactl`, `sirius-gateway`, `embersynth`, and anything else built
on top) consume it via a real `^version` range. **Nova does not know
about its consumers.** Resist adding llamactl/sirius/embersynth-specific
shapes here; put them in the consumer.

## Tech stack

- Bun 1.4.3 as the dev + CI runtime (`bun test`, `bun install`,
  `bun run …`); pinned in every workflow. Published packages are
  node-portable — Bun is not required to consume them.
- TypeScript 5.9+, `"type": "module"`, `.js` import specifiers on TS
  paths (standard NodeNext + ESM).
- Zod 4.3+ (`z.enum`, `z.discriminatedUnion`, `.partial()` for
  forward-compat record shapes).
- `@modelcontextprotocol/sdk` 1.32.3.
- `yaml` for the three operator YAMLs the MCP facade reads.
- **No framework** — no Nest, no Express, no tRPC in this repo.

## Layout

```
packages/
├── contracts/        @novaproto/contracts  — schemas + interfaces only
├── mcp-shared/       @novaproto/mcp-shared — audit + content + usage
├── mcp/              @novaproto/mcp        — operator MCP facade
└── exec-primitives/  @novaproto/exec-primitives — execution primitives
```

Each package carries its own `package.json`, `tsconfig.json`, and
`test/`. Packages build to `dist/` (`tsc --build`); `main` points at
the compiled `dist/src/index.js` and `types` at the `.d.ts`, so the
published artifacts are **node-portable** — consumers do not need Bun.
The three packages reference each other internally with `workspace:*`,
which `bun pm pack` in the release workflow rewrites to the exact
version recorded for the dependency under `workspaces` in `bun.lock`;
npm itself does not rewrite `workspace:` specs. `bun install` does not
update that entry, so a version bump sets it in `bun.lock` by hand.
`@novaproto/exec-primitives` has no `@novaproto/*` dependencies and is
released by its own workflow; its release process is in
`packages/exec-primitives/README.md`.

## Commands

```bash
bun install                # workspace install (also installs the Husky hook)
bun run build              # tsc --build -> dist for every package
bun run typecheck:strict   # tsc --noEmit over the whole tree
bun run lint               # no-cross-package-relative + eslint --max-warnings=0 + strict typecheck
bun test                   # all packages
bun run format             # Prettier write (format:check for CI-style verify)
bun packages/mcp/bin/nova-mcp.ts   # stdio MCP server
```

Every PR runs the full gate `bun run lint && bun run build && bun test`
from the repo root before committing. This is a **hard, zero-tolerance
gate** — ESLint runs with `--max-warnings=0`, and CI
(`.github/workflows/check.yml`) re-runs install (frozen lockfile) →
`typecheck:strict` → `lint` → `build` → test on every PR and push to
`main`. A Husky `pre-commit` hook runs `lint-staged` (Prettier on
staged files); `bun install` installs it via the `prepare` script.

When the lint gate flags new code, fix it — do not weaken a rule.
A scoped `// eslint-disable-next-line <rule> -- <reason>` with a real
justification is the only sanctioned escape hatch (see the existing
ones in `packages/mcp-shared/test/`).

## Code style

- **No comments that explain WHAT** — the identifier does that.
  Write comments for WHY (non-obvious constraints, workarounds,
  subtle invariants). Single-line max for most; reserve multi-line
  for module headers where the orientation earns it.
- **No unused backwards-compat shims** — if something is unused,
  delete it.
- **Zod 4 idioms:**
  - `z.record(z.string(), z.unknown())` (NOT `z.record(z.unknown())`
    — Zod 4 requires key + value).
  - `.default({})` on optional object fields when the default makes
    downstream code cleaner.
  - `z.object({...}).partial()` when you want "all fields optional
    but unknown keys stripped." Strict `z.record(EnumSchema, X)`
    forces all keys present — usually wrong for forward-compat.
  - `z.discriminatedUnion('type', [...])` for tagged unions; always
    tag the discriminator with `z.literal('...')`.
- **Fail closed** on validation boundaries. Malformed input at an
  MCP boundary → structured error response, never a thrown stack.
- **Fire-and-forget for hot paths.** `appendUsageBackground` swallows
  errors by design; never block a request on telemetry.

## Testing

- `bun:test` throughout. `describe` + `test`, `expect(...).to*`.
- Temp dirs for file I/O:
  ```ts
  import { mkdtempSync, rmSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nova-xyz-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  ```
- MCP integration tests use `InMemoryTransport.createLinkedPair()`;
  no subprocess needed.
- **Don't mock what you can construct.** For schema tests, build a
  real object and `.parse()` it. For MCP tests, build the real
  server + client and exercise the envelope.
- Clock injection: every writer / time-sensitive function takes
  `now?: () => Date` so tests are deterministic.

## Schema changes = semver event

Changing any Zod schema in `@novaproto/contracts` is a wire-shape change.
Follow this sequence:

1. Edit the schema + add/update tests.
2. `bun run lint && bun run build && bun test` at the nova root.
3. Bump `version` in the affected package (`packages/contracts/package.json`).
4. In each downstream consumer (`llamactl`, `sirius-gateway`,
   `embersynth`, …), bump the `@novaproto/*` range, `bun install` to
   refresh the lockfile, then run that consumer's full test suite.
5. Commit the consumer's lockfile bump alongside any code changes
   the schema change required. One commit per consumer.

Never split a "nova schema" commit from its "consumer lockfile"
commit without a good reason — agents should batch.

## MCP facade (`@novaproto/mcp`) patterns

- Tool handlers are thin. Validate input at the Zod boundary
  (`inputSchema` in `registerTool`), call a pure helper in
  `src/cost/`, `src/planner/`, etc., then `appendAudit` + return
  `toTextContent(payload)`.
- Audit records: put outcome / executor / step-count under
  `result`. The audit interface persists a specific set of fields
  (server, tool, input, result, dryRun, actor) — arbitrary top-level
  keys get dropped.
- MCP SDK may not strictly enforce Zod `min(1)` at the transport
  boundary. Duplicate critical guards inside the handler (e.g.,
  `runPlanner` re-checks empty goal).
- Planner executor interface is injectable. Never bake a specific
  model binding into `@novaproto/mcp`; consumers pass executors at
  construction time via `buildNovaMcpServer({ plannerExecutor })`.

### Facade config (`~/.llamactl/nova-mcp.yaml`)

`@novaproto/mcp` is a unified facade over the three downstream servers
(`@llamactl/mcp`, `@sirius/mcp`, `@embersynth/mcp`). The facade reads
a YAML config at `~/.llamactl/nova-mcp.yaml` (overridable via
`NOVA_MCP_CONFIG`) that declares each downstream's transport.
`${VAR}` leaves are interpolated from `process.env` at load time;
unset vars keep the literal `${VAR}` placeholder so the operator sees
the breadcrumb. Missing file → one stderr warning, facade still boots
with its native `nova.*` tools. Malformed YAML or Zod validation
failure throws at boot.

Copy-pasteable example:

```yaml
version: 1
downstreams:
  - name: llamactl
    transport: stdio
    command: llamactl-mcp
    args: []
    env:
      LLAMACTL_MCP_TOKEN: ${LLAMACTL_MCP_TOKEN}
  - name: sirius
    transport: http
    url: http://127.0.0.1:4401/mcp
    token: ${SIRIUS_MCP_TOKEN}
  - name: embersynth
    transport: stdio
    command: embersynth-mcp
    args: []
    env:
      EMBERSYNTH_CONFIG: /path/to/embersynth.yaml
```

Schema source of truth: `packages/mcp/src/facade/config.ts`
(`NovaMcpConfigV1`, `DownstreamSpec`). `stdio` carries
`{command, args, env}`; `http` carries `{url, token?}` and is wired to
`StreamableHTTPClientTransport` with a bearer-auth `fetch` wrapper
(`packages/mcp/src/facade/auth.ts::createBearerAuth`).

#### Transport defaults the SDK enforces

The facade passes no redirect or buffer options to the SDK transports
(`packages/mcp/src/facade/downstream.ts::buildTransport`,
`packages/mcp/bin/nova-mcp.ts`), so the SDK's secure defaults apply
and the config has no key to relax them:

- **HTTP redirects stay within the origin** (SDK 1.32 and later).
  `StreamableHTTPClientTransport` follows a redirect, at most five in
  a row, only when it keeps the request method (307 or 308 for the
  POSTs that carry messages) and its target has the endpoint's scheme,
  host and port, or is the https form of an http endpoint on the same
  host with both URLs on the default port (`http://host/mcp` to
  `https://host/mcp` is followed; `http://host:8080/mcp` to
  `https://host:8443/mcp` is not). A redirect that adds userinfo
  (`user:password@`) is refused even within the origin. A redirect
  that is not followed fails the request and its target receives no
  request, so a `token` is never sent off the configured origin. The
  error names the failed request and the target without userinfo,
  query or fragment, for example
  `Error POSTing to endpoint: Redirect to <url> not followed (redirectPolicy: 'same-origin')`;
  a redirect from https to plain http says
  `Redirect to plain http not followed; try <https url> instead`. A
  downstream that moved to another host, port or scheme needs its new
  `url` in the config; a failed boot shows as
  `nova-mcp: downstream "<name>" failed to connect: Streamable HTTP error: Error POSTing to endpoint: Redirect to <url> not followed (redirectPolicy: 'same-origin')`.
  `createBearerAuth` passes the transport's `redirect` option through
  unchanged; `packages/mcp/test/facade-http-redirect.test.ts` pins
  that, the cross-origin, port-changing and userinfo refusals, and the
  error text.
- **Stdio messages are capped at 10 MiB** (SDK 1.30 and later).
  `StdioClientTransport` and `StdioServerTransport` read
  newline-delimited JSON-RPC and close the transport once more than
  10 MiB arrives without a newline. A stdio downstream that sends a
  larger message is disconnected: stderr at once gets
  `nova-mcp: downstream "<name>" closed (ReadBuffer exceeded maximum size of 10485760 bytes); its tools fail until nova-mcp restarts`,
  the SDK ends the child's stdin and stops the child if it does not
  exit, the pending call fails with `Connection closed` once the
  child's stdio has closed, and later calls to its tools fail with
  `Not connected` until nova-mcp restarts. A downstream started
  through a wrapper that does not `exec` its server can leave the
  server running with stdout open after the wrapper is stopped: the
  line still appears at once, but the pending call fails only when the
  request times out. A client request over the limit closes
  nova-mcp's own stdio server transport, which then reads nothing
  more; stderr gets
  `nova-mcp: stdio server transport closed (ReadBuffer exceeded maximum size of 10485760 bytes); nova-mcp reads no further requests`
  and the client has to restart nova-mcp. The lines carry no request
  or response content: the overflow message, which names only the
  byte limit, is the one transport error quoted as a cause
  (`packages/mcp/src/facade/transport-close.ts`).
  `packages/mcp/test/facade-stdio-close.test.ts` pins the lines, that
  the overflow is reported once and before the transport has closed,
  and that errors quoting a downstream's line stay off stderr.

### Native tools

Five tools live on the facade itself, regardless of downstream
availability:

- `nova.ops.overview` — reads the three operator YAMLs llamactl
  authors (kubeconfig, sirius-providers, embersynth) and returns a
  unified snapshot of agents + gateways + providers + profiles +
  synthetic models.
- `nova.ops.healthcheck` — probes each cloud-bound node's endpoint
  and reports per-node reachability; fails-soft so one flaky URL
  doesn't poison the report.
- `nova.ops.cost.snapshot` — rolls up usage + pricing into a cost
  report (via `@novaproto/mcp-shared::readUsage`/`loadPricing`).
- `nova.operator.plan` — natural-language goal → JSON plan of MCP
  tool calls; stub + LLM executor modes, injectable via
  `buildNovaMcpServer({ plannerExecutor })`.
- `nova.models.list` — aggregates each reachable downstream's model
  catalog (`llamactl.catalog.list`, `sirius.models.list`,
  `embersynth.synthetic.list`) in parallel, merges with a fixed
  priority (`llamactl` → `sirius` → `embersynth`), dedupes by `id`
  (first wins, later occurrences append to `alsoAvailableIn`), and
  tags each entry with its `provenance`. Partial failures surface
  under `partial: {failed, errors}`; the facade still returns what
  it could collect.

### Passthrough layer

Every tool from a configured downstream becomes callable at the
facade under its original, fully-qualified name. No renaming — an
`embersynth.nodes.inspect` tool stays `embersynth.nodes.inspect` on
the facade. Boot sequence:

1. `loadConfig()` reads the YAML.
2. `bootAll(config)` (`Promise.allSettled`) opens an MCP `Client`
   per downstream. Failed downstreams log to stderr and are omitted;
   the facade boots partial.
3. `mountProxyTools(server, downstreams)` calls `client.listTools()`
   on each and registers a 1:1 proxy handler on the upstream server.
   Collisions → first wins, stderr warning.

The SDK validates a `tools/call` that omits `arguments` as `{}`
(1.32 and later), so native tools with only optional inputs run with
their defaults, `nova.operator.plan` still fails validation on its
missing `goal`, and a proxy handler forwards `arguments: {}` to the
downstream. A downstream on an SDK before 1.32 rejects a call
without `arguments`, so it still gets an object to validate against
its own input schema. `smoke.test.ts`, `planner-tool.test.ts` and
`facade-proxy.test.ts` pin all three.

Snapshot is taken **at boot only** — no hot reload. If a downstream
restarts, the facade's proxy handlers call through a dead client and
surface the error; the operator restarts the facade to pick up new
tools. A downstream whose transport closes without the facade asking
writes one stderr line naming it
(`nova-mcp: downstream "<name>" closed; its tools fail until nova-mcp restarts`,
with the cause in parentheses for a read-buffer overflow, written as
soon as the overflow is seen); closing it at shutdown writes none.
Reconnect / live-refresh is a future slice, not a bug.

### Sibling MCP fleet

The Nova-aware MCP fleet has a fourth peer that isn't a downstream of
this facade: `@penumbradev/mcp` (local-first observability + cross-agent
chat orchestrator), published on npm under the `@penumbradev` scope and
developed locally at
`/Volumes/WorkSSD/repos/personal/penumbra/packages/mcp/`. It exposes
`memory.observe`, `memory.recall`, `session.end`,
`handoff.list_pending`, `handoff.approve`, and `chain.start` — useful
when a Nova-orchestrated workflow needs to hand a sub-task off to a
separate agent (Claude / Gemini / Codex / local LLM) and observe the
result. Penumbra registers as its own `mcpServers.penumbra` entry in
the harness configs, alongside `nova`. Don't proxy it through Nova's
facade; the two coexist as siblings.

### What to avoid (facade-specific)

- Dynamic re-discovery of downstream tools at call time. Boot-time
  snapshot is the contract; clients should not observe surface
  changes without a restart.
- Renaming proxied tools (stripping the `llamactl.` / `sirius.` /
  `embersynth.` prefix). Namespace preservation is load-bearing —
  operators and agents reason about provenance by prefix.
- Caching proxied responses. Every call passes through.
- `SSEClientTransport` — deprecated in SDK 1.29.0. Use
  `StreamableHTTPClientTransport` for HTTP downstreams.
- `server.setRequestHandler(...)` — old low-level API. Always
  `server.registerTool(...)`.

## What to avoid

- Importing from `@llamactl/*`, `@sirius/*`, or `@embersynth/*` —
  Nova is the dependency, not the dependent.
- Adding runtime deps to `@novaproto/contracts`. It's schemas +
  interfaces; no HTTP, no SDK wrappers, no file I/O.
- Committing `.env` or secrets.
- `z.record(z.unknown())` (Zod 3 shape — compile-errors in Zod 4).
- Cross-package **relative** imports (`../../contracts/src/...`). The
  `no-cross-package-relative` lint guard fails the build on these;
  import the package by name (`@novaproto/contracts`) instead. The internal
  `workspace:*` deps are deliberate — `bun pm pack` in the release
  workflow rewrites them to the exact version recorded in `bun.lock`
  (npm itself does not rewrite `workspace:` specs), so they do not leak
  to consumers.

## When in doubt

1. Check the sibling package's tests for a pattern.
2. Read the package's `README`/`AGENTS.md` at the repo root.
3. If a change touches multiple packages or consumers, write a plan
   first (describe the cross-repo sequence + expected test counts)
   before editing.
