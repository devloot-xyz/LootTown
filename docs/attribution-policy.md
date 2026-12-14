# Contributor Identity, Commit Attribution, and Coverage Policy (`attribution-policy-v1`)

**Status:** Proposed decision record for DevLoot upstream (`devloot-xyz/devloot`), tracked in [LootTown#3](https://github.com/devloot-xyz/LootTown/issues/3).  
**Policy version identifier:** `attribution-policy-v1`  
**Inspection basis:** DevLoot commit `8dd22dd89f265024dfff5d76f938a2774cc0f4ec` (see [`docs/contracts.md`](contracts.md)). Nothing in this document claims that DevLoot currently serves a deduplicated community commit endpoint.

---

## 1. Identity and Eligibility Rules

### 1.1 Stable community identity key
- Every contributor inside a community (`Project`) is keyed by **stable numeric GitHub user ID (`githubId`)**, never by username (`handle`), email address, or wallet address.
- A community may link **1 to 10 public repositories** (`AddCommunityRepositoryUseCase`, `server/src/modules/community/application/add-community-repository.usecase.ts:26-36`). Any input declaring more than 10 linked repositories is rejected as a policy violation.
- A contributor appearing in multiple linked repositories within the same community resolves to **exactly one** `VenueV1.people[]` entry per community.
- Character identity is community-scoped: the same `githubId` may belong to multiple communities with independent `communityCommitCount` values.

### 1.2 Renamed, deleted, and unlinked accounts
| Case | Policy rule | Projected effect |
| --- | --- | --- |
| **Renamed account** | Same numeric `githubId` with multiple historical handles | Merged into one person; `handle` uses the latest observed non-empty login (ordered by commit timestamp, then repository ID). |
| **Deleted account (`ghost`)** | GitHub maps deleted users to `githubId = 10137` (`ghost`). Multiple deleted humans collapse onto one sentinel ID. | Marked `eligible: false`, excluded from `uniquePeople`, and never merged as an active community member. |
| **Unlinked git author** | Commit carries only a git name/email with `githubId = null` (not linked to any GitHub account). | Never given a fabricated `githubId` and never counted as `0`. Recorded in provenance (`unlinkedCommitCount`) so identity uncertainty stays explicit. |

### 1.3 Bot exclusions and uncertainty
An account is marked `eligible: false` (excluded as a bot) when **any** of the following holds:
1. GitHub account metadata reports `accountType === "Bot"`.
2. Normalized login ends with `[bot]` (e.g., `dependabot[bot]`, `renovate[bot]`).
3. Author email matches a known GitHub bot noreply domain (`*+*[bot]@users.noreply.github.com`).
4. `githubId` appears on the community/platform explicit bot deny-list.

**Explicit bot uncertainty:** User-type accounts (`accountType === "User"`) can still be operated by automation (release scripts, CI tokens). Because GitHub does not prove whether a `User` account is automated, accounts that do not trigger rules 1–4 remain `eligible: true` and are **not** claimed to be verified humans; heuristic signals (e.g., login ending in `-bot` or `ci-`) are surfaced only in provenance/audit review (`uncertainBotIds`) rather than silently dropping real contributors.

---

## 2. Commit Attribution and Deduplication

### 2.1 Attribution window and branch scope
- **Time window:** `all-time` default-branch history of each linked public repository (no arbitrary rolling cutoff in `v1`; future policy revisions introducing a window must bump `policyVersion`).
- **Branch scope:** each repository's default branch only (`defaultBranch`), avoiding unmerged feature branches and force-pushed PR refs.
- **Visibility:** public repositories only. Private or inaccessible repositories are never read or partially projected.

### 2.2 Deduplication across forks, mirrors, and shared repositories
- Every commit is normalized to its **40-character lowercase hexadecimal Git SHA**.
- Attribution is deduplicated by the tuple **`(communityId, githubId, sha)`** across all linked repositories of the community.
- **Forks and mirrors:** If two linked repositories share commit history (fork, mirror, vendored subtree with preserved SHAs), identical SHAs collapse to **1 counted commit** for that contributor in that community.
- **Rebased / cherry-picked / squashed commits:** Commits rewritten with new SHAs have distinct Git SHAs and are **not** collapsed by patch-id in `attribution-policy-v1`. This limitation is disclosed explicitly in Section 6.

### 2.3 Co-authors (`Co-authored-by:`)
- When a commit carries resolved co-author `githubId` entries (e.g., parsed from `Co-authored-by:` trailers and resolved via GitHub API / verified GitHub noreply mapping), each resolved eligible co-author receives attribution for that `sha`.
- Deduplication still applies per `(communityId, githubId, sha)`: if a contributor is both primary author and listed as a co-author on the same commit, the commit counts **once**.
- Unresolved co-author emails (`githubId = null`) are counted in `unlinkedCoAuthorCount` provenance and never fabricate a `githubId`.

### 2.4 Repository-set changes
- Linking or unlinking a repository increments the community's `syncGeneration` and invalidates the previous `complete` projection.
- Until **every** repository in the new linked set completes a sync for the active `syncGeneration`, coverage transitions to `partial` (`coverage.complete = false`) and all `communityCommitCount` values must be `null`.
- When a repository is unlinked or becomes private, its commits are excluded from the next generation and are not retained in the public projection.

---

## 3. Coverage Semantics, Freshness, and `null` vs `0`

### 3.1 Coverage states
`VenueV1.coverage` exposes `{ complete, lastSyncedAt, policyVersion }`. Internally and in provenance metadata, the upstream projection tracks four states:

| State | Condition | `coverage.complete` | `communityCommitCount` |
| --- | --- | --- | --- |
| **`complete`** | `1..10` linked public repos; all repos synced for current `syncGeneration` without truncation or error; `age <= staleAfterMs` (default `24h`). | `true` | Deduplicated integer `>= 1` (or `null` if contributor has no synced git history, e.g., bounty-only record). |
| **`partial`** | At least one linked repo is pending, syncing, truncated by API pagination/rate limits, newly added, **or** the community has `0` linked repos. | `false` | **Must be `null`** for every person. |
| **`stale`** | Last full sync succeeded for current repo set, but `staleAfterMs < age <= maxStaleMs` (`24h`–`7d`). Beyond `maxStaleMs` (`7d`), hard-expire to incomplete. | `false` (strict v1 default to prevent displaying outdated definitive counts) | **Must be `null`** when `coverage.complete === false`. |
| **`error`** | Provider unreachable, rate-limit exhausted, repo deleted/made private, or inconsistent generation state. | `false` | **Must be `null`** for every person. |

### 3.2 When a value MUST be `null` rather than `0`
- **Never emit `0` as a fallback for missing, partial, stale, errored, or empty-repo-set data.**
- Specifically, `communityCommitCount` MUST be `null` when:
  1. `coverage.complete === false` (enforced by `parseVenueV1` in `src/contracts/venue.ts`).
  2. The community has `0` linked repositories (an empty repo set is unknown coverage, not proof of zero participation).
  3. Any linked repository failed sync, returned HTTP 403/404/429/5xx, or hit history truncation.
  4. A contributor appears only through non-commit evidence (such as a completed bounty) while commit history is unavailable.
- In `src/domain/community.ts`, `avatarTier(null)` and `avatarTier(0)` both resolve to `'unknown'`, ensuring unknown attribution is never rendered as a lower earned band.

### 3.3 Refresh policy and provenance
- **Default refresh cadence:** periodic background sync every `6h`, `staleAfterMs = 24h`, hard expiry `maxStaleMs = 7d`, plus event-driven invalidation on repository link/unlink.
- **Retry/backoff:** exponential backoff on GitHub 403/429 rate limits respecting `Retry-After` / `X-RateLimit-Reset`; never overwrite a valid prior snapshot with empty rows on transient failure.
- **Provenance fields** (upstream metadata alongside `VenueV1`): `policyVersion`, `syncGeneration`, `coverageState` (`complete | partial | stale | error`), `window: "all-time"`, `branchScope: "default-branch"`, `repoStatuses[]`, `unlinkedCommitCount`, `unlinkedCoAuthorCount`, `uncertainBotIds[]`.

---

## 4. Privacy, Public-Data Review, and Retention

| Projected field (`VenueV1`) | Source | Sensitivity / Visibility | Review decision |
| --- | --- | --- | --- |
| `community.id`, `community.name` | DevLoot `Project` | Public directory data | Allowed in public projection. |
| `coverage.complete`, `lastSyncedAt`, `policyVersion` | DevLoot sync metadata | Public operational metadata | Allowed; contains no user PII or credentials. |
| `people[].githubId` | Public GitHub user ID | Public stable identifier | Allowed; required for cross-repo deduplication. |
| `people[].handle` | Public GitHub login | Public display identifier | Allowed; refreshed on sync so renames propagate. |
| `people[].communityCommitCount` | Deduplicated public default-branch SHAs | Public aggregate (`int \| null`) | Allowed; never derived from private repos. |
| `people[].eligible` | Policy evaluation | Public boolean | Allowed; excludes bots and `ghost`. |

**Explicitly excluded from public projection (must NEVER be emitted):**
- Raw git author/committer/co-author email addresses (`git log` emails may contain personal emails).
- Wallet addresses (`GET /api/developer-profile/:wallet` is not a character identity key).
- Private repository names, IDs, or commit counts.
- DevLoot `isVerified` login flags (to prevent misrepresenting DevLoot sign-in as human verification).
- Raw commit messages, diffs, or per-repo commit lists in `VenueV1`.

**Retention and removal:**
- Upstream stores only `(repositoryId, sha, githubId, committedAt)` for public linked repositories to support cross-repo SHA deduplication across generations.
- When a repository is unlinked from all communities or becomes private/404, its derived SHA rows are purged on the next sync sweep (target `<= 24h`).
- No personal email addresses are persisted after GitHub ID resolution.

---

## 5. Reviewed Source Mapping to DevLoot Models

Based on DevLoot commit `8dd22dd89f265024dfff5d76f938a2774cc0f4ec` (`docs/contracts.md`):

| Current DevLoot model / endpoint | Inspected source | Gap vs `attribution-policy-v1` | Upstream work required in `devloot-xyz/devloot` |
| --- | --- | --- | --- |
| `Project` ↔ `Repository` (many-to-many) | `server/prisma/schema.prisma:42-101` | Supports linking repos, but no `syncGeneration` invalidation on link/unlink. | Bump community `syncGeneration` when `ProjectRepository` links change. |
| 10-repo community cap | `server/src/modules/community/application/add-community-repository.usecase.ts:26-36` | Cap matches policy (`<= 10`). | Enforce same cap in projection reader and reject overflow. |
| `ContributorIndex` (`githubId`, `contributions`, generation, sync metadata) | `server/prisma/schema.prisma:992-1017` | Stores per-repo integer `contributions`, not deduplicated SHAs; summing across repos overcounts forks/mirrors. | Add public default-branch `(repositoryId, sha, githubId, role)` table or materialized community SHA deduplication projection. |
| `GET /api/projects/:projectId/people` | `server/src/modules/projects/infrastructure/prisma-project-participation.ts:11-113` | `freshness.complete` can be vacuously `true` with 0 scoped repos and reflects contributor-list sync, not full git history. `isVerified` means DevLoot sign-in. | Introduce dedicated versioned read endpoint (issue #4) returning `VenueV1` with strict `complete/partial/stale/error` semantics and nullable `communityCommitCount`. |

---

## 6. What GitHub Cannot Prove and Known Limitations

1. **One GitHub account ≠ one human:** A single person may own multiple GitHub accounts, or multiple people may share a machine/team account. `githubId` proves account stability, not unique human identity.
2. **Commit count ≠ quality or human value:** `communityCommitCount` drives approved visual avatar bands (`docs/product.md`) only; it does not measure code quality, impact, or non-code contributions (reviews, design, triage, documentation outside git).
3. **Bot detection is imperfect:** Automated commits pushed under a `User`-type account cannot be distinguished reliably from human commits without an explicit allow/deny override.
4. **Rewritten history changes SHAs:** Rebased, squashed, or cherry-picked commits produce new SHAs and will not deduplicate against original SHAs under SHA-exact matching in `v1`.
5. **Unlinked git emails remain unattributed:** Commits authored with an email not associated with a GitHub account cannot be safely attributed without risking false identity merges.
6. **Provider limits:** GitHub API rate limits or huge histories can delay full sync; the policy intentionally degrades to `coverage.complete = false` and `communityCommitCount = null` rather than fabricating partial counts.

---

## 7. Synthetic Cross-Repository Fixtures

Machine-validated synthetic scenarios live in [`docs/fixtures/attribution-policy-v1.json`](fixtures/attribution-policy-v1.json) and are executed by `src/domain/attributionPolicy.test.ts` via `evaluateCommunityAttribution` (`src/domain/attributionPolicy.ts`) and `parseVenueV1` (`src/contracts/venue.ts`). All IDs, handles, repositories, and SHAs are strictly fictional.
