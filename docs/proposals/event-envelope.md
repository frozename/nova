# Proposal: producer-neutral event envelope (`EventEnvelopeV1`)

Issue: frozename/nova#50 (proposal only — no release).
Implementation and release, if accepted: frozename/nova#51.
Related: frozename/nova#49 (attribution envelope).
Platform plan: WP-103, release R1.

Status: **proposal**. The maintainer accepts or refuses; this document is
the contract candidate. Nothing here ships in this change.

## 1. Problem

Services that stream events each use their own shape. `@novaproto/contracts`
0.2.0 has `ExecutionEventV1` (`packages/contracts/src/schemas/execution-event.ts`)
with a per-attempt `sequence` (0 on `accepted`, +1 per event) and the stream
checks in `validateExecutionEventSequence` (`packages/contracts/src/schemas/execution-sequence.ts`,
violation codes including `sequence-gap` and `non-monotonic-sequence`). It has
no producer-level envelope: no producer-monotonic sequence across streams, no
rule for resuming a stream, and no marker for a gap.

## 2. Verified baseline (re-checked on `main`, not assumed)

The plan that spawned this issue was written against an older reading of the
code. On current `main` the facts are:

- `ExecutionEventV1` **exists**: `packages/contracts/src/schemas/execution-event.ts`
  exports `ExecutionEventV1Schema`, a discriminated union on `type`
  (`accepted` / `content` / `terminal`) with a shared envelope of
  `v: 1`, `requestId`, `attemptId`, `sequence` (nonnegative integer).
- Sequence semantics **exist**: `sequence` is 0 on `accepted` and must grow by
  exactly 1; `execution-sequence.ts` implements `stepExecutionSequence`,
  `finishExecutionSequence`, and `validateExecutionEventSequence` with typed
  violations, including `sequence-gap` and `non-monotonic-sequence`.
- What is **absent**: a producer-level `seq`, any resume rule, any gap marker,
  and any producer identity on events.

The proposal below is written against that baseline.

## 3. The envelope

```ts
EventEnvelopeV1 = {
  id: string;          // unique per event within a producer stream; the resume key (§5)
  seq: number;         // producer-monotonic, contiguous within one producer epoch (§4)
  producer: string;    // stable producer id, registered by the emitting service (§4, §6)
  kind: string;        // producer-defined event kind; "gap" is reserved (§7)
  at: string;          // ISO-8601 UTC timestamp with offset (z.iso.datetime)
  attribution?: AttributionV1; // optional; owned by #49, opaque until then (§9)
  payload: unknown;    // producer-owned JSON; the envelope never interprets it (§8)
}
```

Shape rules, stated as the future Zod contract (implementation is #51):

- `id`: nonempty string, unique per `(producer, seq)` and never reused by the
  producer. It is the value a transport echoes for resume (SSE `id:` /
  `Last-Event-ID`), so it must be stable and opaque — no embedded semantics.
- `seq`: `z.number().int().nonnegative()` refined to
  `Number.isSafeInteger`. Width decision (§4): a safe integer, not a bigint
  and not a string.
- `producer`: nonempty string. A producer id is a name the fleet agrees on
  (registry lives outside this repo — the charter forbids consumer-specific
  shapes here, and a producer list in `@novaproto/contracts` would be exactly
  that). The envelope only requires it to be stable per emitting service and
  unique across producers.
- `kind`: nonempty string. Producers own their kind vocabulary. `"gap"` is
  reserved by this contract (§7).
- `at`: `z.iso.datetime({ offset: true })`, the producer's wall-clock time of
  emission. Ordering never depends on `at`; `seq` is the only ordering.
- `attribution`: optional. Until #49 is accepted and shipped, typed as an
  opaque JSON object (`z.record(z.string(), z.json())`); tightened to
  `AttributionV1` only if/when #49 lands, in which case the envelope release
  and the attribution release are ordered, not merged (§9).
- `payload`: `z.unknown()` at the schema level (any JSON value). The envelope
  is producer-neutral: it transports payloads, it does not define them.

## 4. `seq` semantics, width, and the producer restart rule

- **Producer-monotonic and contiguous.** Within one producer id, `seq` starts
  at 0 and increments by exactly 1 per emitted envelope, including gap markers
  (§7). A consumer observing `seq > expected` has a gap; `seq < expected` or a
  repeated `seq` is a protocol violation.
- **Width: safe integer.** `seq` is a nonnegative safe integer
  (`Number.isSafeInteger`), matching the existing `sequence` convention in
  `ExecutionEventV1`. Rationale: JSON-portable (no bigint/string coercion
  bugs), consistent with the repo's existing sequence typing, and 2^53 events
  per producer stream is beyond any realistic stream lifetime. If a producer
  ever needs more, that is a new envelope version, not a silent widening.
- **Resume is per `(producer, seq)`.** `seq` has meaning only inside one
  producer id; two producers' streams never share a sequence space.
- **Restart rule.** A producer restart must not reuse or rewind `seq` under
  the same `producer` id. Two compliant options, in order of preference:
  1. **Persist and continue.** The producer keeps its sequence counter durably
     (file, DB, or equivalent) and resumes counting where it left off.
  2. **Rotate the id.** If the counter cannot be persisted, the producer emits
     under a new `producer` id (convention: `<base-id>@<epoch>`, e.g.
     `gateway-7@3`). Consumers treat a rotated id as a fresh stream and reset
     their resume point; they never compare `seq` across ids.

  A producer that restarts and restarts counting at 0 under the same id is
  non-compliant: consumers detect it as a violation (duplicate `seq` /
  `id`), not as a resume. This is deliberately strict — silent `seq` reuse is
  the failure mode that makes resume untrustworthy.

## 5. Resume rule — decision: `Last-Event-ID`-style cursor

The issue leaves the resume rule open (`Last-Event-ID` vs. a bespoke cursor).
**Decision: one rule, expressed as a `Last-Event-ID`-style cursor**, defined
transport-neutrally:

- Every stream consumer that can resume records the `id` of the last envelope
  it fully processed for a given `producer`.
- On reconnect, the consumer presents that value via the transport's native
  resume channel — SSE `Last-Event-ID` for HTTP/SSE streams; any equivalent
  "resume after X" parameter for other transports. The envelope contract does
  not mandate SSE; it mandates the _value_ and its meaning.
- The producer replays envelopes with `seq` strictly greater than the one the
  cursor names (i.e., after the cursor's `id`), starting with the first
  envelope the producer still holds. If the cursor names an envelope the
  producer has already dropped, the producer emits a gap marker (§7) covering
  everything between the cursor and its oldest retained envelope, then
  continues. The cursor is never answered with a silent full replay and never
  with silence.
- **Dedup.** Because `id` is unique and never reused, a consumer that
  receives an envelope whose `id` it has already seen discards it as a replay.
  Replay-safe consumption therefore needs only `id` dedup plus `seq`
  continuity checking; no per-event ack protocol is required.

Why not a separate bespoke cursor format: `Last-Event-ID` is already the
de-facto resume channel for the SSE streams the fleet runs, so defining the
cursor _as_ the event `id` costs nothing on the wire and keeps one value
instead of two. A structured cursor (`producer:epoch:seq`) was considered and
rejected for the envelope itself: epoch handling is covered by the id-rotation
restart rule (§4), and encoding it in the cursor would duplicate that state on
every frame.

## 6. Producer identity and the charter

The charter forbids consumer-specific shapes in Nova. Accordingly:

- The envelope defines **no** producer registry, no consumer names, and no
  per-producer payload schemas. `producer` is an opaque stable string.
- Payload schemas stay owned by the producer (§8).
- The envelope carries **no payload semantics that grant anything**: an
  envelope's presence, `kind`, or payload content never implies
  authorization, billing, acceptance, or completion. Those are claims a
  producer's own payload vocabulary may make (as `ExecutionEventV1` does for
  execution attempts), but the envelope itself vouches for nothing beyond
  ordering and identity. Consumers must not treat envelope fields as
  authority.

## 7. Gap semantics — the gap marker

A gap is a range of `seq` values the producer emitted (or should have emitted)
but did not deliver. Gaps are marked, never papered over:

```ts
GapPayload = {
  firstMissingSeq: number; // inclusive; > the seq of the envelope before the gap
  lastMissingSeq: number;  // inclusive; >= firstMissingSeq
  reason: "dropped" | "unretained" | "restart" | "overflow";
}
```

- The marker is an envelope with the reserved `kind: "gap"` and this payload.
  It **consumes a `seq` like any other envelope** and carries its own `id`
  and `at`, so sequence continuity and resume work uniformly across gaps.
- `reason` is producer honesty about why the range is missing:
  - `dropped`: the producer knows it lost events (buffer eviction, transport
    error it could not retry);
  - `unretained`: the events existed but are no longer retained for replay
    (answers a stale resume cursor, §5);
  - `restart`: the producer restarted and cannot account for the range;
  - `overflow`: an internal queue/cap forced the producer to discard.
- **Consumer rule:** on a gap marker, a consumer must treat `firstMissingSeq`
  through `lastMissingSeq` as unrecoverable. It must not synthesize, guess,
  or backfill those events, and any consumer-visible accounting (counts,
  totals, "did I see everything") must reflect the gap explicitly. A consumer
  that cannot tolerate gaps for its purpose must fail loudly rather than
  pretend continuity.
- A gap marker does not end a stream and does not interact with any terminal
  semantics a producer's payloads define. Streams end (or not) by payload,
  not by envelope.

## 8. Payload ownership

- `payload` is producer-owned JSON. The envelope schema does not validate,
  interpret, or version payloads; producers version their own payloads inside
  the envelope (the way `ExecutionEventV1` versions itself with `v: 1`).
- This keeps the envelope stable while producer vocabularies evolve
  independently, and keeps producer-specific schemas out of
  `@novaproto/contracts` (charter).
- Consumers that need a typed payload pair the envelope with the producer's
  own schema; the envelope gives them `producer` + `kind` to route on.

## 9. Relation to `ExecutionEventV1`, `sequence`, and `validateExecutionEventSequence`

The plan assumed no sequence semantics existed. They do (§2). The relationship
is therefore specified explicitly:

- **The envelope sits alongside `ExecutionEventV1`; it does not replace or
  modify it.** `ExecutionEventV1`, its per-attempt `sequence`, and
  `validateExecutionEventSequence` are unchanged by this proposal. Their
  invariants remain: `sequence` 0 on `accepted`, +1 per event, terminal rules,
  and the typed violations (`sequence-gap`, `non-monotonic-sequence`, …).
- **Two sequence spaces, deliberately different scopes.** `sequence` orders
  events _within one execution attempt_ (`requestId`/`attemptId`); envelope
  `seq` orders envelopes _within one producer stream_, across any number of
  attempts and non-attempt events. They are not required to be equal, and no
  cross-check between them is defined by the envelope.
- **Composition.** A service that already emits `ExecutionEventV1` streams can
  carry them as envelope payloads: `producer` = the executor/gateway id,
  `kind` = a producer-defined value (e.g. `"execution-event"`), `payload` = a
  parsed `ExecutionEventV1`. Consumers then get two layers of checking with
  unchanged semantics: envelope `seq` continuity for the stream, and
  `validateExecutionEventSequence` for the attempt inside it. A gap marker at
  the envelope layer between two `ExecutionEventV1` frames is reported by the
  envelope layer; the attempt's own `sequence-gap` check still applies to
  events inside the payload and is unaffected.
- **No generalization of `validateExecutionEventSequence`.** Generalizing it
  to envelopes was considered and rejected: that function's contract is
  attempt-scoped and its violation codes are already consumed by tests and
  consumers on 0.2.0. Envelope-level checks are a new, separate validator
  (#51) with its own typed codes — proposed names, reserved but not shipped
  here: `envelope-sequence-gap`, `envelope-non-monotonic-sequence`,
  `envelope-duplicate-id`, `envelope-producer-mismatch`, `envelope-invalid`.
- The `ExecutionEventV1` doc comment in
  `packages/contracts/src/schemas/execution-event.ts` scopes `sequence` to a
  single attempt ("`sequence` is 0 on `accepted` and grows by exactly 1")
  and describes no producer-level ordering. That the envelope is the first
  producer-level sequence concept is this proposal's own observation, not a
  claim made by the schema file; either way #51 keeps it additive and leaves
  that contract untouched.

## 10. Version target and relation to #49 (attribution envelope)

- **Version target: `@novaproto/contracts` 0.3.0.** The envelope is purely
  additive (new schemas + new exports; no existing export changes), which is a
  minor bump under the repo's semver rule that a schema change is a semver
  event. No pre-releases, no backports, no version bump in this proposal —
  release is #51, human-gated, and pushes no tag here.
- **#49 ships independently.** `attribution?` is the only contact point: an
  optional field, opaque until #49 is accepted. If both land, the ordering is
  #49 first (so `attribution` is typed from day one) or envelope first with
  `attribution` as an opaque record — either is backward-compatible, and the
  choice is left to the maintainer. If #49 is refused, `attribution` stays
  out of the envelope entirely rather than shipping an opaque field with no
  contract behind it. This proposal does not block on #49.

## 11. Backward compatibility for consumers on contracts 0.2.0

- Consumers on `@novaproto/contracts` 0.2.0 are unaffected: the envelope is a
  new, additive export. No existing schema, type, function, or violation code
  changes; `ExecutionEventV1` and `validateExecutionEventSequence` keep their
  exact 0.2.0 behavior.
- Consumers who do not adopt the envelope keep consuming exactly what they
  consume today; adoption is opt-in per stream.
- The envelope adds no runtime dependency. The only dependency of the
  contracts package remains `zod`, an existing dependency declared with a
  caret range (`"zod": "^4.3.6"` in `packages/contracts/package.json`),
  and the repo's exact-version pinning rule between `@novaproto/*` packages is
  untouched.
- Exact-version pinning between `@novaproto/*` packages continues to apply:
  a consumer that upgrades to 0.3.0 pins it exactly, like every other
  cross-package dependency.

## 12. Out of scope (unchanged from the issue)

- Implementing and releasing the envelope (#51).
- Producer-specific payload schemas.
- Consumer changes (frozename/penumbra#723, frozename/llamactl#1670,
  frozename/sirius-gateway#56, frozename/embersynth#48 align separately).
- A producer registry, transport bindings, or storage/retention rules — those
  belong to producers and to the fleet, not to the contracts package.

## 13. Rollback

Proposal only. If refused, this document stays as an unmerged draft (or is
closed) and nothing is released. If accepted and later withdrawn before
release, the same applies: no tag, no consumer impact. After a #51 release,
rollback follows the repo's human-gated release process; the envelope is
additive, so withdrawal means deprecating the export, not removing behavior.

## 14. Open points for the maintainer

1. Accept / refuse, and confirm the version target (proposed: 0.3.0).
2. Resume rule: confirm `Last-Event-ID`-style cursor over a bespoke format (§5).
3. Gap-marker `reason` vocabulary (§7) — proposed four values; trim or extend.
4. Ordering relative to #49 (§10) — envelope-first with opaque `attribution`,
   or wait for #49.
5. Producer id registration: this proposal deliberately keeps it out of the
   contracts package; confirm the fleet keeps the registry elsewhere.
