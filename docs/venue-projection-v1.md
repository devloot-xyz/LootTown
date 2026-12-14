# Proposed Public Community Venue Projection (`schemaVersion: 1`)

**Status:** Proposed read contract and reference projector for DevLoot upstream (`devloot-xyz/devloot`), tracked in [LootTown#4](https://github.com/devloot-xyz/LootTown/issues/4).  
**Important:** This projection is **not yet deployed** on the live DevLoot API. No live endpoint path is claimed until the upstream PR in `devloot-xyz/devloot` merges and deploys.

---

## 1. Contract Shape (`VenueProjectionPageV1`)

Validated strictly in [`src/contracts/venueProjection.ts`](../src/contracts/venueProjection.ts) with `.strict()` Zod schemas (rejecting any undeclared private, token, email, or wallet fields) and convertible to core `VenueV1` via `toVenueV1()`:

```json
{
  "schemaVersion": 1,
  "community": { "id": 9101, "name": "Fixture Harbor Collective" },
  "repositories": [
    {
      "id": 9501,
      "slug": "fixture-org/harbor-core",
      "visibility": "public",
      "syncStatus": "complete",
      "lastSyncedAt": "2026-12-14T11:00:00.000Z"
    }
  ],
  "coverage": {
    "state": "complete",
    "complete": true,
    "lastSyncedAt": "2026-12-14T11:00:00.000Z",
    "policyVersion": "attribution-policy-v1",
    "syncGeneration": 4
  },
  "people": [
    {
      "githubId": 991001,
      "handle": "fixture-ada",
      "communityCommitCount": 3,
      "eligible": true
    }
  ],
  "pagination": {
    "snapshotId": "snap-c9101-g4",
    "pageSize": 50,
    "totalPeople": 1,
    "hasMore": false,
    "nextCursor": null
  }
}
```

### Invariants
1. **Unique stable identity:** `people[]` is sorted ascending by `githubId`; duplicate `githubId` values are rejected.
2. **Traceable public-only repositories:** `repositories[]` carries at most `10` entries (`AddCommunityRepositoryUseCase` cap), each strictly `visibility: "public"`. Private repositories fail snapshot generation and are never exposed.
3. **Distinguishable coverage states:** `coverage.state` explicitly distinguishes `complete`, `partial`, `stale`, `error`, and `empty` (0 linked repos). Whenever `coverage.complete === false`, every `communityCommitCount` **must** be `null` (never `0`).
4. **No PII / auth / wallet leakage:** `.strict()` schemas forbid emails, private affiliations, access tokens, `isVerified`, or wallet-as-identity fields.

---

## 2. Snapshot Cursor Pagination

Large communities are paginated using an opaque base64url cursor encoding `{ v: 1, s: snapshotId, c: communityId, g: syncGeneration, afterGithubId }`:
- Pages are read from an immutable snapshot keyed by `(communityId, syncGeneration)` so counts and `totalPeople` never drift mid-walk.
- If a background sync advances `syncGeneration` while a client is paging, the server returns **`409 Conflict`** (`code: "SNAPSHOT_EXPIRED"`, `retryable: true`) so the client restarts cleanly instead of stitching inconsistent counts across generations.

---

## 3. Documented HTTP Status and Error Semantics

| HTTP Status | `error.code` | When returned | Retryable |
| --- | --- | --- | --- |
| `200 OK` | *(none — `VenueProjectionPageV1`)* | Community exists and snapshot is readable (including `partial`, `stale`, `error`, or `empty` coverage states with `communityCommitCount: null`). | — |
| `400 Bad Request` | `INVALID_QUERY` / `INVALID_CURSOR` | Invalid `communityId`, `limit` outside `1..200`, malformed cursor, or cursor for a different community. | `false` |
| `404 Not Found` | `COMMUNITY_NOT_FOUND` | Unknown community ID. | `false` |
| `409 Conflict` | `SNAPSHOT_EXPIRED` | Cursor references an older `syncGeneration` / `snapshotId`. | `true` (restart from page 1) |
| `503 Service Unavailable` | `PROJECTION_UNAVAILABLE` | Upstream projection store or database is temporarily unreachable. | `true` |

---

## 4. Synthetic Fixtures and Verification

[`docs/fixtures/venue-projection-v1.json`](fixtures/venue-projection-v1.json) contains 7 strictly fictional scenarios (shared repositories + overlap, bot/ghost/unlinked authors, empty community, partial sync, stale sync, provider error, and 10 linked repositories) verified by `src/domain/venueProjection.test.ts`.
