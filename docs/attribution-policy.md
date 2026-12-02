# Contributor Identity, Commit Attribution, and Coverage Policy (`attribution-policy-v1`)

**Status:** Proposed authoritative specification for DevLoot upstream projection (`devloot-xyz/LootTown#3`, `policyVersion: "attribution-policy-v1"`).  
**Scope:** Defines the deterministic identity, deduplication, exclusion, coverage, and privacy semantics for `VenueV1` (`src/contracts/venue.ts`). This document does not claim that a live DevLoot HTTP endpoint currently serves `VenueV1`.

---

## 1. Stable Contributor Identity Across Linked Repositories

- **Primary key:** Every attributed human contributor is keyed strictly by immutable numeric GitHub user ID (`githubId: positive integer`), scoped per community (`community.id`).
- **Repository cap:** A community may link at most **10 public repositories** (`MAX_REPOS_PER_COMMUNITY = 10`, matching DevLoot's `AddCommunityRepositoryUseCase`). Exceeding 10 linked repositories is a policy violation and must fail validation rather than silently truncating.
- **Handle renames:** Because GitHub usernames (`handle`) are mutable, two commits across different repositories or dates with the same `githubId` and different handles resolve to **one** community person entry. The display `handle` is taken from the most recently synced authoritative GitHub profile for that `githubId` (falling back to deterministic lexicographical order if timestamps tie).
- **No wallet or email keying:** Wallet addresses (`GET /api/developer-profile/:wallet`) and raw Git commit emails are **never** used as public identity keys or merged across accounts.

## 2. Exclusions: Bots, Unlinked, Deleted, and Co-Author Accounts

| Account / Commit Class | Rule in `attribution-policy-v1` | Output Behavior |
| --- | --- | --- |
| **Bots** | Excluded if GitHub user `type === "Bot"`, login ends with `[bot]`, or matches known automation accounts (e.g., `dependabot[bot]`, `renovate[bot]`, `github-actions[bot]`). | Omitted from `people[]` and never counted in community totals. |
| **Unlinked Git emails** (`githubId === null`) | Commits whose Git author email is not linked to a GitHub user ID cannot establish stable cross-repo identity. | Excluded from `people[]` (`eligible: false`); never merged into a synthetic "unknown" person. |
| **Deleted / Ghost accounts** (`handle === "ghost"` or `githubId === 10137`) | GitHub reassigns deleted accounts to the shared `ghost` user (`10137`). | Excluded from `people[]` so unrelated deleted authors are never collapsed into one avatar. |
| **Co-authored commits** (`Co-authored-by:` trailers) | Ignored for `v1` commit totals because raw Git trailers can be spoofed with arbitrary emails without cryptographic verification. | Only the GitHub-linked primary commit author (`author.githubId`) receives attribution in `v1`. |
| **Merge commits** (`parentCount > 1`) | Excluded from authored commit counts to prevent merge-heavy maintainers from inflating counts across branches/forks. | Counted as `0` authored commits. |

## 3. Forks, Mirrors, and Duplicate SHA Deduplication

- **Community-wide SHA set:** For each eligible `githubId` within a community, the attributed commit set is the **union of distinct full 40-character lowercase Git commit SHAs** authored by that `githubId` across all linked public repositories (`<= 10`).
- **Overlapping forks and mirrors:** If a shared contributor authors commit `abc123...` and that exact SHA appears in both Repository A and Repository B (e.g., fork, mirror, or cherry-picked shared history), it yields **one** community identity and **one** counted SHA (`communityCommitCount = 1`, never `2`).
- **Repository-set changes:** Adding, removing, or relinking a repository increments the community's `repoSetGeneration`. Until every repository in the new set completes sync under the current generation, coverage MUST transition to `partial` (or `stale`) and all `communityCommitCount` values MUST serialize as `null`.
- **Attribution time window:** Full default-branch history of each linked public repository up to the snapshot watermark `lastSyncedAt` (ISO-8601 UTC). Commits authored after `lastSyncedAt` belong to the next snapshot generation.

## 4. Coverage Semantics & Strict `null` vs. `0` Invariant

Every community projection evaluates a four-state internal coverage status mapped onto `VenueV1.coverage`:

| Internal State | Condition | `coverage.complete` | `communityCommitCount` |
| --- | --- | --- | --- |
| `complete` | All linked public repos (`0..10`) synced cleanly at the same `repoSetGeneration` within freshness SLA (`<= 24h`) with non-truncated history. | `true` | Non-negative integer (`>= 0`). `0` is valid **only** here (e.g., eligible contributor with 0 authored commits such as a bounty-only participant). |
| `partial` | One or more linked repos are still syncing, hit API rate limits, or returned truncated history. | `false` | **`null` for every person** (unknown, never `0`). |
| `stale` | Latest successful full sync is older than freshness SLA (`> 24h`) or `repoSetGeneration` changed since last sync. | `false` | **`null` for every person** (unknown, never `0`). |
| `error` | One or more linked repos failed sync (404, made private, upstream error). | `false` | **`null` for every person** (unknown, never `0`). |

> **Hard Invariant (`parseVenueV1`):** Whenever `coverage.complete === false`, every `person.communityCommitCount` MUST be `null`. Unknown history must never render as `0` commits or trigger a definitive venue size tier.

### Refresh Policy & Provenance
- **Refresh cadence:** Scheduled background sync every 6 hours per community; on-demand recompute queued upon repository link/unlink or merged bounty PR.
- **Provenance:** Every projection records `coverage.policyVersion = "attribution-policy-v1"` and `coverage.lastSyncedAt` (UTC ISO-8601 timestamp of the oldest completed repo watermark in the snapshot, or `null` if no complete sync exists).

## 5. Privacy & Public-Data Review

| Projected Field | Source | Classification | Privacy & Security Review |
| --- | --- | --- | --- |
| `community.id`, `community.name` | Public DevLoot project directory | Public metadata | Non-PII; already publicly listed. |
| `coverage.complete`, `coverage.lastSyncedAt`, `coverage.policyVersion` | DevLoot sync metadata | Public operational metadata | Exposes no tokens, internal stack traces, or private repo names. |
| `people[].githubId` | Public GitHub numeric user ID | Public identifier | Immutable public GitHub ID; avoids exposing emails or wallet addresses. |
| `people[].handle` | Public GitHub login | Public identifier | Public username only; updated on rename without creating duplicate records. |
| `people[].communityCommitCount` | Deduplicated public default-branch commit SHAs | Public aggregate | Derived strictly from **public** linked repos; private repos are rejected and never counted. `null` when incomplete. |
| `people[].eligible` | Policy filter (`!bot && !ghost && githubId > 0`) | Public boolean | No private account flags, KYC status, or wallet linkage exposed. |

**Excluded fields (never projected):** Git author/committer email addresses, EVM/Solana wallet addresses, IP/session metadata, private repository commits, and unverified `Co-authored-by` emails. Requires zero expansion of GitHub OAuth scopes beyond public read-only data.
