# Contributor identity, commit attribution and coverage: `attribution-v1`

**Status:** proposed for issue [#3](https://github.com/devloot-xyz/LootTown/issues/3). It applies the review decisions D2Diego posted on [#35](https://github.com/devloot-xyz/LootTown/pull/35) on 2026-11-20. DevLoot does not implement it yet, and no endpoint is implied.

GitHub behavior and request costs behind these rules were measured on nine public repositories: see [the validation](attribution-validation.md). Synthetic edge cases are in [`fixtures/attribution-v1.json`](fixtures/attribution-v1.json) and run against `src/domain/attribution.ts` in `npm test`.

## Who counts

| Case | Rule |
| --- | --- |
| Identity key | Numeric GitHub account ID (`databaseId` in GraphQL, `id` in REST), scoped to one community. Never a handle, email, wallet or DevLoot account. |
| Same person in several linked repositories | One person. |
| Renamed account | Same person, shown with the handle from the latest scan. |
| Author or co-author GitHub does not resolve | Not a person, and not guessed from a name or email. Counted in a separate unresolved total. Resolved authors of the same commit keep their exact count. |
| Bot | Excluded when REST `GET /user/{id}` returns `type: "Bot"`, or the login ends in `[bot]`. The suffix alone misses Copilot, whose login is plain. |
| AI agent or other automation that GitHub types as `User` | Excluded only if its ID is on the reviewed list below. |
| Any other automation using an ordinary account | Counted. GitHub does not mark it, and a name such as `release-ci` is not proof. |
| Deleted account | Removed from public display. GitHub's shared placeholder `ghost` (ID 10137) is never a person. |

**Automation list for `attribution-v1`:** `claude` (81847), `cursoragent` (199161495), `ghost` (10137). The first two appear as commit authors or co-authors in the measured repositories, and GitHub types both as `User`. Changing the list changes counts, so it needs a new `policyVersion`.

Look up the type once for each new account ID. A scan is not complete until every new ID has been looked up.

A person is eligible with at least one counted commit. Owner, supporter and bounty-winner roles do not add commits.

## What counts

- Commits reachable from the default branch of each linked **public** repository, over its whole history. At most 10 repositories per community.
- Each SHA counts once per person per community, including across linked forks and mirrors.
- Authors and resolved co-authors each get credit for the same SHA. Per-person counts therefore do not sum to a number of commits.
- Rebased, squashed or cherry-picked commits have a new SHA and count as new commits.
- Never sum the existing per-repository `contributions` values: they cannot reveal shared SHAs.

**Linking a repository** makes counts unknown until its first full scan finishes. **Unlinking one** recalculates totals from the remaining repositories. People still represented keep the avatar tier they earned; people with no remaining commit leave the public view. **A repository that turns private or disappears** makes counts unknown until it returns or is unlinked.

## When a count is known

| Status | Condition | Counts |
| --- | --- | --- |
| `complete` | Every linked repository has a full scan no older than 48 hours | Exact |
| `partial` | A linked repository is missing, unscanned, or its scan is incomplete | `null` |
| `stale` | All scans are full, but one is older than 48 hours | `null` |
| `unavailable` | No linked repository has ever been scanned | `null`, no people |

- Zero is known only after a `complete` scan finds nobody. An empty list in any other status means unknown.
- Unresolved attributions do not change the status. History can be complete while some authors stay unidentified, so publish the unresolved total next to it internally.
- A failed refresh keeps the previous scan time. It never marks old data as fresh.
- A `null` count shows as unknown, as the product rules require. The earned tier stays stored and returns with the next complete scan.

Refresh every 24 hours. A 48-hour limit leaves room for one failed daily run.

## Privacy and retention

The public view contains the current GitHub handle, the count when known, and the sync status. It omits emails, commit messages, SHAs, per-person repository lists, wallets, unresolved entries and earlier handles.

`VenueV1` currently also carries `githubId` and `eligible`. That is wider than the review decision, and the client still needs a stable key when a handle changes. For #4, I suggest replacing `githubId` with an opaque key unique to the community and returning eligible people only. This PR leaves the contract unchanged.

Store only what deduplication and corrections need: community ID, repository ID, SHA, resolved GitHub IDs and account types, an unresolved count, the scan time, the policy version and each earned tier. Do not request or store emails; the queries in the validation do not need them.

- Delete a repository's rows when it is unlinked, except SHAs still reachable through another linked repository.
- Delete all of a community's rows within 30 days of venue removal.
- Remove people from public display on the next refresh once their account is deleted or they have no qualifying public commit.

**Corrections and removal.** Open an issue in `devloot-xyz/LootTown` from the GitHub account concerned, naming the community and what is wrong. Posting from that account proves control of it, so no other personal data is needed. Record a removal by GitHub ID so the next scan does not restore the person. Someone who no longer controls the account needs a private contact, which DevLoot still has to name.

## Mapping to DevLoot

Source paths come from the inspection of commit `8dd22dd89f265024dfff5d76f938a2774cc0f4ec` recorded in [contracts.md](contracts.md). The DevLoot repository is not public, so I could not recheck them.

| Existing model | Reuse | Gap |
| --- | --- | --- |
| `Project` ↔ `Repository` (`schema.prisma:42-101`) | Community and repository IDs | Changing the linked set must invalidate counts |
| `AddCommunityRepositoryUseCase` (`:26-36`) | 10-repository cap | None |
| Contributor index and sync metadata (`schema.prisma:992-1017`) | GitHub IDs | Holds totals, not SHAs; needs a per-SHA table and the stored branch tip |
| Participation `freshness.complete` (`prisma-project-participation.ts:11-113`) | None | Reports contributor sync, not full history, and can be true with no repositories |

## What GitHub cannot prove

One account is not proof of one human, and one human can hold several accounts. Anyone can write another person's email into a Git author field or a co-author trailer, so attribution is a participation signal and not proof of authorship. Counts say nothing about quality or value.
