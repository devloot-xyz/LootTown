# Venue projection v1 — proposed paginated public read contract

Status: **proposed, not deployed.** No DevLoot endpoint serves this contract
today, and this document does not invent one. It is the read-side companion of
`attribution-policy-v1` (issue #3): the policy decides who counts and when a
count must be `null`; this contract decides what may cross the public wire and
how a large community is paged without counts drifting between pages. The
implementation that must happen upstream in `devloot-xyz/devloot` (issue #4)
can adopt the reference projector here and diff its behavior against the
conformance tests before any route exists.

Deliverables in this repository:

- `src/contracts/venueProjection.ts` — strict Zod wire contract
  (`VenueProjectionPageV1`), error envelope, private-field scan, and the
  `toVenueV1` bridge onto the existing proposed `VenueV1`.
- `src/domain/venueProjection.ts` — pure, deterministic reference projector:
  immutable snapshot builder, tamper-evident snapshot cursor, page reader, and
  transport-agnostic HTTP semantics (`handleVenueProjectionRequest`).
- `src/domain/venueProjection.test.ts` — adversarial conformance suite:
  cursor forgery/replay/bit-flip/DoS attacks, privacy leak tests, seeded
  pagination property fuzz, and the HTTP status matrix.
- `docs/fixtures/venue-projection-v1.json` — eight strictly fictional
  scenarios (shared repositories, bot/unlinked/AI-agent exclusion, empty,
  complete-zero, partial, stale, error, 10 linked repositories) executed by
  the tests, not just illustrated.

## Wire shape

One page of one community venue. People are eligible-only, unique by stable
GitHub ID, sorted by `githubId` ascending — the one stable pagination order.

```json
{
  "schemaVersion": 1,
  "community": { "id": 9101, "name": "Fixture Harbor" },
  "coverage": {
    "state": "complete",
    "complete": true,
    "lastSyncedAt": "2026-12-20T00:00:00.000Z",
    "policyVersion": "attribution-policy-v1",
    "syncGeneration": 4,
    "reasons": [],
    "excluded": { "bots": 1, "aiAgents": 0, "unlinked": 2 }
  },
  "repositories": [
    { "id": 9201, "slug": "fixture-org/harbor", "visibility": "public" }
  ],
  "people": [
    { "githubId": 930001, "handle": "fixture-ada", "communityCommitCount": 7, "eligible": true }
  ],
  "pagination": { "limit": 50, "totalPeople": 1, "hasMore": false, "nextCursor": null }
}
```

Field rules that are enforced, not just documented:

- `policyVersion` is pinned to `attribution-policy-v1`; a page produced under
  another policy fails parsing instead of being silently reinterpreted.
- `repositories` carries at most 10 entries (the DevLoot community cap), each
  strictly `visibility: "public"`, sorted by id. A private repository in the
  snapshot input throws during building — it is never exposed and never
  silently dropped; upstream must degrade coverage
  (`repository-not-public:<id>`) and exclude it explicitly.
- `communityCommitCount` is the deduplicated community aggregate from the
  attribution policy. This projector never sums per-repository counts.
- `eligible` is retained for `VenueV1` compatibility and is always `true` on
  the wire: ineligible identities are accounted as counts in
  `coverage.excluded`, never listed.
- Every object is strict. An unknown key at any depth rejects the page.

## Coverage states: null is not zero

Identical to attribution-policy-v1. `complete` is true exactly when
`state === "complete"`, and incomplete coverage cannot carry a numeric count
anywhere — the builder nullifies counts even if the caller forgot, and the
wire parser rejects a page that still carries one.

| State | Meaning | People | Counts |
| --- | --- | --- | --- |
| `complete` | every linked repo fully scanned within the stale window | eligible list (may be empty: a real zero) | numbers |
| `partial` | some history missing, rewritten, private, or rate-limited | eligible list | `null` |
| `stale` | last complete scan older than 48 hours | eligible list | `null` |
| `error` | provider error on every linked repository | none — no people claim | — |
| `empty` | no linked repositories | none — no people claim | — |

Non-complete states must name at least one machine-readable reason
(`provider-rate-limited:9201`, `stale:9201:120h`, `no-linked-repositories`).
The reason charset excludes whitespace and free text, so a reason can never
smuggle a handle, email, or provider error message onto the wire. `empty`
(no repositories, no timestamp) and complete-with-zero-people (scanned,
nobody eligible) are deliberately distinguishable: only the second is a zero.

## Snapshot cursor pagination

`limit` defaults to 50, range 1–200. The first page is requested without a
cursor; each response carries `nextCursor` until `hasMore` is false. A walk
is bound to one immutable snapshot, so `totalPeople`, ordering, coverage, and
every person's count are identical on every page. Clients may change `limit`
mid-walk; replaying a page request is idempotent (cursors are not single-use).

Cursor format (opaque to clients; documented for implementers):

```
vp1.<base64url(payload)>.<base64url(HMAC-SHA256(secret, "venue-projection-cursor-v1." + payloadSegment))>
payload = { "v": 1, "c": communityId, "g": syncGeneration, "o": offset, "d": snapshotDigest16 }
```

Binding and failure behavior:

- **Tamper-evident.** Editing the offset, flipping a bit in either segment,
  using padded or non-canonical base64url, or verifying under the wrong
  secret all fail with the same generic `400 INVALID_CURSOR`, so the endpoint
  is not a forgery oracle. Signature comparison is constant-time.
- **Community-bound.** A validly signed cursor replayed against another
  community is `400 INVALID_CURSOR` — cursors are not transferable, and the
  response does not confirm the other community exists.
- **Generation- and content-bound.** If a sync advances `syncGeneration`
  mid-walk, or a generation is reused with different snapshot content
  (digest mismatch), the walk fails with `409 SNAPSHOT_EXPIRED`
  (`retryable: true`): restart from page one instead of stitching counts from
  two snapshots.
- **Abuse-bounded.** Cursors longer than 512 characters are rejected before
  any decoding; a legitimate cursor is ~150 characters. `limit` and
  `communityId` accept only canonical decimal integers — no sign, whitespace,
  exponent, hex, or thousand-digit strings.
- **Rotatable.** The projector takes `{ current, previous }` secrets: new
  cursors are signed with `current`, in-flight walks still verify against
  `previous`, and dropping a secret retires its cursors with `400`.

The secret is server-side configuration (minimum 16 characters, supplied by
upstream through its environment/secret store). It is never sent to clients,
never committed, and a misconfigured secret surfaces as a generic
`503 PROJECTION_UNAVAILABLE`, not a configuration leak. The reference HMAC is
dependency-free so the same code runs in this browser scaffold, in tests, and
in a NestJS upstream; it is verified byte-for-byte against `node:crypto` in
the test suite, and upstream may substitute its platform HMAC — the wire
format above is the contract, not the implementation.

### Why signed, honestly compared

| Approach | Forged offset | Cross-community replay | Generation drift | Cost |
| --- | --- | --- | --- | --- |
| Plain offset/page number | accepted | accepted | silently stitched | none |
| Unsigned base64 cursor `{community, generation, offset}` | accepted — base64 is encoding, not integrity | accepted if the handler trusts the payload; rejected only if it re-checks every field against the request | detected only if generation is re-checked server-side | none |
| `snapshotId:offset` string | accepted — the offset is editable text | accepted for any known/guessable snapshot id | detected if snapshot ids rotate | server must store snapshots |
| **This proposal: HMAC-signed, community+generation+digest-bound** | **rejected 400** | **rejected 400** | **rejected 409, including generation reuse with changed content** | one server secret + rotation discipline |

The honest costs of signing: upstream must provision and rotate a secret, and
a leaked secret lets an attacker mint cursors — which grants only the ability
to page public data at arbitrary offsets, the same data the first page
already exposes. Signing is integrity, not confidentiality: the payload is
readable, so it carries no private data by construction (ids, generation,
offset, digest prefix only). What signing buys is that every pagination
invariant above is enforced by the cursor itself instead of depending on each
handler remembering to re-validate unsigned client input.

## Privacy: allowlist, fail closed

The public response must exclude private affiliations, access tokens, and
wallet-as-identity fields (issue #4 acceptance). Three layers enforce it:

1. **Strict schema.** Every object in the contract — and in the snapshot
   builder's input — is a strict Zod object. If an upstream query ever
   selects a wallet, token, or email column, building the snapshot throws
   instead of leaking it. Benign-but-unlisted fields (e.g. `avatarUrl`) also
   reject: this is an allowlist, not a denylist.
2. **Deep private-field scan.** Before schema parsing, a bounded scan rejects
   private-field names (`wallet`, `access_token`, `email`, `secret`,
   `authorization`, `affiliation`, `__proto__`, ...) at any depth, including
   compounds like `creatorWallet`. Errors name the offending path only, never
   the value, so a rejected payload cannot leak through logs.
3. **Bounded validation.** Depth and node budgets run before parsing, so a
   hostile payload cannot turn validation itself into the denial of service.

The projector also re-parses its own output through the strict contract
before returning a page: the last line of defense is executable, not a
comment.

## HTTP semantics (proposed)

Transport-agnostic reference behavior in `handleVenueProjectionRequest`;
upstream wires its route and rate limiting around it. The endpoint path is
upstream's to name once it exists.

| Status | Code | When | Retryable |
| --- | --- | --- | --- |
| `200` | — | Community exists and a snapshot is readable, including `partial`/`stale`/`error`/`empty` coverage | — |
| `304` | — | `If-None-Match` matches the page ETag (`"vp1-<digest>"`, weak comparison, `*` supported) | — |
| `400` | `INVALID_QUERY` | `communityId` or `limit` missing, non-canonical, or out of range | no |
| `400` | `INVALID_CURSOR` | Cursor malformed, tampered, oversized, wrong-secret, or bound to another community | no — restart without the cursor |
| `404` | `COMMUNITY_NOT_FOUND` | Community does not exist | no |
| `409` | `SNAPSHOT_EXPIRED` | Cursor's generation/digest no longer matches the current snapshot | yes — restart from page one |
| `503` | `PROJECTION_UNAVAILABLE` | Community exists but no snapshot is available yet, lookup failed, or server misconfiguration | yes — retry later |

Successful pages carry `ETag` and `Cache-Control: public, max-age=0,
must-revalidate` (the data is public; revalidation is cheap and generation
changes invalidate immediately). Errors carry `Cache-Control: no-store` and
the envelope `{ "error": { "code", "message", "retryable" } }` with generic
messages. Coverage state `error` is a `200` with an explicit state —
distinguishable from `404` (no such community), `503` (no snapshot yet), and
`empty` (no repositories). No state is ever inferred from an empty page.

## VenueV1 compatibility

`toVenueV1(page)` projects any page onto the existing proposed `VenueV1` and
passes `parseVenueV1` unchanged; assembling all pages of a walk does the
same. Adopting this paginated contract therefore does not break the venue
contract, the large fixture, or the avatar bands. `VenueV1` itself is
untouched.

## Upstream adoption checklist (devloot-xyz/devloot)

1. Source per-SHA attribution from the attribution-policy-v1 evaluator
   semantics; the current contributor index has no per-SHA evidence
   (see `docs/contracts.md`).
2. Assign each snapshot a monotonic `syncGeneration` and retain the current
   snapshot per community; old generations expire cursors with `409`.
3. Select only allowlisted columns into the snapshot builder input — the
   builder throws on anything else, by design.
4. Provision the cursor secret via the existing secret store; rotate with
   `{ current, previous }`, never commit it, never send it to clients.
5. Wire the route, public-read rate limiting, and ETag handling around
   `handleVenueProjectionRequest` semantics; name the path only once it
   exists, then update `docs/contracts.md` from proposed to inspected.

## Limits

- This is a contract + reference projector + conformance suite in LootTown.
  The real query, sync, secret provisioning, and route belong upstream; no
  live endpoint is claimed.
- Cursor integrity assumes the secret stays server-side. It does not make
  the payload confidential and does not replace rate limiting.
- Snapshot retention is one generation deep by design: a client that pages
  slower than the sync cadence restarts with `409`. Retaining older
  generations upstream would soften this without changing the wire format.
- Fixture IDs, handles, and slugs are fictional and must never be resolved
  against GitHub or DevLoot.
