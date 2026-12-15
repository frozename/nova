# Proposal: consumer-neutral attribution envelope around `UsageRecordV2`

- Issue: frozename/nova#49
- Status: **proposal — maintainer decision pending** (accept / refuse is recorded on the
  issue, not here). No code ships with this document; implementation and release are
  tracked separately in nova#51.
- Target package: `@novaproto/contracts` (no runtime dependency beyond zod).
- Target version (proposal, see §7): next contracts **minor** (0.3.0), additive only.

## 1. Problem

`@novaproto/contracts` defines `UsageRecordV2` and `UsageObservationV1`
(`packages/contracts/src/schemas/usage.ts`), but it has no consumer-neutral way to say
**which unit of work** a usage record belongs to. Every service that produces or relays
usage would otherwise invent its own correlation fields, and no shared key would link a
piece of work to its cost across services.

Nova's charter rule applies: *Nova does not know about its consumers.* The envelope must
carry generic scope names only — no consumer-specific shapes.

## 2. Proposal summary

Three additive pieces:

1. `AttributionEnvelopeV1` — an identifier envelope naming the unit of work.
2. `AttributedUsageRecordV1` — a wrapper pairing an optional envelope with a
   `UsageRecordV2`.
3. An `x-attribution` HTTP header carrying a compact, length-capped encoding of the
   envelope, with parse rules that can never fail a request.

There is **no flag**: the change is additive, and consumers that do not read the field
are unaffected.

## 3. The envelope

```ts
// packages/contracts/src/schemas/attribution-envelope.ts (proposed location)
export const AttributionEnvelopeV1Schema = z.object({
  v: z.literal(1),
  workspace: z.string().min(1),
  project: z.string().min(1),
  session: z.string().min(1),
  run: z.string().min(1),
  task: z.string().min(1),
  attempt: z.string().min(1),
  issued_at: z.string().min(1),
  issuer: z.string().min(1),
});
export type AttributionEnvelopeV1 = z.infer<typeof AttributionEnvelopeV1Schema>;
```

All fields except the version tag `v` are **opaque strings**. Nova assigns them no grammar,
no character set, and no cross-field semantics beyond the scope hierarchy implied by
their names; the values are minted and interpreted by the issuer and by whoever owns the scope identifiers.
`issued_at` is expected to be an ISO-8601 UTC timestamp by convention, but the schema
does not enforce it — the charter forbids consumer-specific shapes, and over-validating
opaque identifiers would bake in one issuer's format.

### 3.1 Field semantics (per the decided identity/budgets split)

The platform that starts the work owns human identity, roles and budget definitions;
a gateway consumer keeps inference-request identity, grants and admission. Against that
split:

- `issuer` names the **service that minted the envelope** — normally the platform's
  control plane. It is a scope-identifier owner, not a principal.
- `workspace` and `project` are **that issuer's scope identifiers**. Nova does not
  define what a workspace or project *is* internally; it only names the slots, so any
  issuer can fill them with its own identifiers.
- `session`, `run`, `task`, `attempt` are the issuer's finer-grained work-unit
  identifiers, from coarse to fine. Which of them a consumer actually populates is the
  issuer's choice; the schema requires the keys to be present and non-empty. (If a
  coarser option proves sufficient in practice, relaxing individual fields to optional
  is a later-minor decision for #51 — the conservative default here is "all present".)

### 3.2 What the envelope is **not**

- **It is an identifier, never an authorisation.** Nothing may be granted, admitted,
  rate-limited differently, or budget-charged *because of* an envelope. Admission and
  grants belong to the gateway consumer; budget enforcement refers to the issuer's ceiling
  **by reference, elsewhere** — the envelope carries no budget, no grant, no role, no
  human identity, and no signature.
- **It is not verifiable by design.** An envelope is trustworthy only insofar as the
  channel that carried it is; a consumer that needs authenticity must authenticate the
  transport, not the payload.
- **It carries no PII by contract.** Values are opaque scope identifiers; a consumer
  that mints identity-bearing values into them violates its own privacy rules, not
  Nova's.

## 4. The wrapper

```ts
export const AttributedUsageRecordV1Schema = z.object({
  v: z.literal(1),
  attribution: AttributionEnvelopeV1Schema.optional(),
  usage: UsageRecordV2Schema,
});
export type AttributedUsageRecordV1 = z.infer<typeof AttributedUsageRecordV1Schema>;
```

The wrapper carries its own wire-format version tag, `v: z.literal(1)`, mirroring the
tag `UsageRecordV2` already carries (`v: z.literal(2)`): a sink holding a mix of
wrapped and unwrapped rows can route them by tag instead of sniffing payload contents.

`attribution` is optional: a record with no known unit of work is still a valid
record. `usage` is a plain `UsageRecordV2`, untouched — the wrapper adds context
*around* the record, never inside it. A wrapped record is written by whoever owns the
sink; Nova defines the shape, consumers decide whether to persist the wrapper or only
the inner record.

## 5. The `x-attribution` header

### 5.1 Encoding (proposal for the "needs spec" item)

The header value is the **UTF-8 JSON encoding of `AttributionEnvelopeV1`**, compact
(no insignificant whitespace), e.g.:

```
x-attribution: {"v":1,"workspace":"acme","project":"atlas","session":"s-17","run":"r-42","task":"t-9","attempt":"1","issued_at":"2026-10-06T00:00:00Z","issuer":"platform-control-plane"}
```

**Byte cap: 1024 bytes** for the whole header value. Rationale: nine short opaque
identifiers fit far below this in any plausible issuer scheme; the cap exists to bound
header-bloat cost at every hop that copies the header, and 1024 leaves generous
headroom so a legitimate envelope is never silently truncated. A value longer than the
cap is **dropped, not truncated** (truncation would produce malformed JSON and a
confusing failure instead of a clean miss).

JSON is chosen over a delimited or base64 form because:

- the fields are opaque strings with an uncontrolled character set, so any delimiter
  scheme needs an escaping rule Nova would have to invent;
- "unknown fields are ignored" (§5.2) is the natural behaviour of JSON-object parsing
  and of zod's default strip mode, for free;
- forward evolution (adding fields in a V2 envelope) needs no new grammar;
- at this size the wire difference versus a packed encoding is irrelevant, and a
  compact form can be layered on later inside the same cap without changing the
  schema.

A consumer that must relay the header verbatim relays the exact bytes it received;
only consumers that *interpret* it run the parse rules below.

### 5.2 Parsing rules

A parser implementing these rules is a consumer-side duty; Nova ships the schema and
the rules, not runtime plumbing (consistent with the contracts package having no
runtime logic beyond zod).

1. **Absent header** → no attribution. The request proceeds unchanged.
2. **Over the byte cap** → drop the header un-parsed; increment the consumer's
   parse-failure counter; the request proceeds.
3. **Invalid JSON, or JSON that fails `AttributionEnvelopeV1Schema`** (missing key,
   empty string, wrong type, `v` not `1`) → drop; increment the parse-failure counter;
   the request proceeds.
4. **Unknown fields inside an otherwise-valid JSON object** → ignored. Parsers use
   zod's default strip behaviour (or equivalent); a future envelope version's extra
   keys never break an old parser.
5. **Parsing never fails a request.** No rule above may produce an error response, a
   rejected admission, or a thrown exception that escapes the parser. The worst
   outcome of any malformed input is "treat as absent", plus a count.
6. **The counter is the parser's.** Nova names the accounting ("dropped and counted")
   but defines no metric plumbing; each consumer exposes it under its own
   observability conventions.
7. **No authority.** A successfully parsed envelope grants nothing (§3.2). A parser
   must not use the envelope to admit, prefer, throttle or charge anything.

## 6. Relation to existing fields — no second meaning of "attribution"

Nova already uses "attributed" in `UsageObservationV1` for **cost attribution**:
`cost` (a number in `currency` units), `currency` (ISO-4217-style code qualifying
`cost`), and `pricing_revision` (the pricing-table revision the cost was computed
against). Those fields answer *"how was this dollar figure derived?"*. The envelope
answers a different question — *"which unit of work does this record belong to?"* —
and is named **work attribution** throughout. The two never overlap:

| Concept | Fields | Question answered | Layer |
| --- | --- | --- | --- |
| Cost attribution (existing) | `observation.cost`, `observation.currency`, `observation.pricing_revision` | how the cost figure was derived | per-record, numeric |
| Work attribution (this proposal) | `AttributionEnvelopeV1` | which unit of work caused the record | per-work-unit, identifier |
| Request correlation (existing) | `UsageRecordV2.request_id`, `UsageRecordV2.attempt_id` | which inference request / retry attempt this row is | per-inference-request |

### 6.1 Relation to `UsageRecordV2.request_id`

`request_id` is an opaque correlation id for **one inference request**, used to
cross-reference a usage row with traces; `attempt_id` identifies which retry attempt
within a logical request produced the row. Both live *inside* the record and describe
the call itself.

The envelope lives *outside* the record (in the wrapper / header) and describes the
**work** that caused possibly-many calls. They are orthogonal and coexist:

- one `run` typically produces many `request_id`s; the envelope groups them, `request_id`
  never does;
- `attempt` (envelope, issuer's work-retry identity) and `attempt_id` (record,
  gateway's inference-retry identity) are different axes — a work-level attempt may
  issue several inference requests, each with its own `attempt_id`;
- neither field subsumes the other, and the envelope must not be written into
  `request_id` (that would collapse two correlation layers into one and break trace
  cross-referencing).

### 6.2 Relation to `UsageObservationV1`'s cost fields

Unchanged. `cost` / `currency` / `pricing_revision` keep their exact meaning; the
envelope adds no cost, currency or pricing information, and the wrapper does not
require an observation to carry any envelope (or vice versa). A reader that only
understands cost attribution keeps working; a reader that only understands work
attribution keeps working; roll-ups that join both (e.g. "spend per `run`") are
consumer-side arithmetic over two independent keys.

## 7. Version target, shipping plan, and compatibility

### 7.1 Target version (proposal for the "needs spec" item)

The next contracts **minor**: `0.2.0 → 0.3.0`. The change is purely additive (new
schemas, new exports), which is a semver-minor event under the repo's rules
("a schema change is a semver event"). No pre-releases, no backports.

### 7.2 Alone or with the event envelope (#50)?

Recommendation: **ship alone.** The attribution envelope touches only `usage.ts`-adjacent
surface and has no dependency on the event-envelope work (#50); bundling them would
couple two independent maintainer decisions and delay whichever is accepted first.
If #50 is accepted around the same time, both can still land in the same 0.3.0 release
without either being a prerequisite of the other.

### 7.3 Backward compatibility

**Consumers pinned at contracts 0.2.0 keep parsing records unchanged.** The proposal
modifies no existing schema: `UsageRecordV2`, `UsageObservationV1`, `UsageRecord` and
all projection helpers (`projectUsageRecordV2ToV1`) are untouched, and the new symbols
are additive exports. A 0.2.0 consumer reading a sink that contains
`AttributedUsageRecordV1` rows simply does not read those rows (or reads `.usage` with
consumer-side code) — and because the wrapper carries its own `v: z.literal(1)` tag
(§4), a reader can identify and route wrapped rows without inspecting the inner record.
Nothing a 0.2.0 consumer already parses changes behaviour. The `x-attribution`
header is optional at every hop — a service that never reads it is unaffected, per the
parse rules' "worst outcome is treat as absent".

### 7.4 On accept: consumers needing a lockfile refresh

The issue names the consumer adoption work: frozename/penumbra#723,
frozename/llamactl#1670, frozename/sirius-gateway#56, frozename/embersynth#48. On
accept, nova#51 (implementation and release) names the definitive list — every consumer
that wants the new types refreshes its `@novaproto/contracts` pin to the released
version; consumers that ignore the envelope need no action at all. This document
names no version bump, tag or release; release is human-gated (environment approval +
2FA) and out of scope here.

## 8. Where the schema, vectors and tests live (proposal for the "needs spec" item)

Nova has **no `*.vectors.json` convention and no CHANGELOG** — verified on this tree —
so the proposal follows the repo's actual conventions instead of inventing either:

- Schema: `packages/contracts/src/schemas/attribution-envelope.ts`, re-exported from
  `packages/contracts/src/index.ts`, zod-only (the package's sole runtime dependency).
- Tests: `packages/contracts/test/attribution-envelope.test.ts` (Bun tests, matching
  the existing `usage.test.ts` style), run through `scripts/bun-test-gate.ts` — the
  `check.yml` test gate already covers `packages/contracts/test`, so no CI change is
  needed. Proposed test coverage: round-trip of a full envelope; strip of unknown
  fields; rejection of missing/empty/`v≠1` cases; wrapper with and without
  `attribution`; and the §5.2 parse rules expressed against a reference parser
  (over-cap, malformed JSON, schema-invalid, unknown-field cases), all with synthetic
  values and no network calls.
- No `docs/`-external artefacts, no fixtures with real credentials, no paid provider
  calls anywhere.

## 9. Out of scope

- Implementing and releasing the envelope (nova#51).
- Any change in consumers (penumbra#723, llamactl#1670, sirius-gateway#56,
  embersynth#48 track their own adoption).
- Pushing a tag or making a release.
- Envelope authenticity, signatures, or budget/grant semantics (§3.2).

## 10. Rollback

This is a proposal only: nothing is released, and an unmerged draft PR is simply
closed. If a later implementation (nova#51) is rejected, rollback is "do not release /
revert the additive commit"; no consumer is forced to upgrade, because 0.2.0 behaviour
is unchanged (§7.3).

## 11. Open points for the maintainer

1. Accept or refuse (recorded on the issue).
2. If accepted: confirm the 0.3.0 minor target and the alone-vs-#50 shipping choice
   (§7.1–7.2 recommendations: yes / ship alone).
3. Confirm the header encoding and 1024-byte cap (§5.1), or direct an alternative.
4. Confirm §3.1's all-fields-required default, or relax individual work-unit fields to
   optional in #51.
