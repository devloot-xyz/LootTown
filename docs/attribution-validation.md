# GitHub validation for `attribution-v1`

Measured on 2026-12-23 with [`scripts/attribution-probe.mjs`](../scripts/attribution-probe.mjs): read-only GraphQL and REST, one signed-in account, one request at a time. It prints totals only. Repeat it with an authenticated `gh`:

```sh
node scripts/attribution-probe.mjs algorandfoundation/algokit-cli devloot-xyz/LootTown
```

## Short answers

- **Fields:** `Commit.authors.nodes.user.databaseId` identifies both authors and co-authors. `user: null` means unresolved.
- **Bots:** GraphQL cannot identify them. Use the account type from REST, plus a short reviewed list of AI agents.
- **Initial scan:** one request per 100 commits per repository. Nine repositories with 13,173 commits took 137 requests, 274 rate-limit points and under 3.5 minutes. Looking up account types took 169 REST requests, once per account.
- **Refresh:** one request, one point, for all nine tips when nothing changed. If any changed, one more request compares all of them, then each changed repository usually needs one or two pages; the worst case replayed needed eight.
- **24 hours / 48 hours:** practical. A full rescan of this set every day would use 274 of the 5,000 points a user token gets each hour.

## Fields

| Need | Use | Avoid |
| --- | --- | --- |
| Author and co-authors | `Commit.authors`, which GitHub builds from the Git author and `Co-authored-by` trailers | REST commit `author`: primary author only |
| Stable ID | `user.databaseId`, the same number as REST `id` | `user.id`, a GraphQL node ID; `login`, which can change |
| Bot | REST `GET /user/{id}`: `type: "Bot"` | `user.__typename`: it returned `User` for `dependabot[bot]` and Copilot. The `[bot]` suffix alone: Copilot does not have it |
| AI agent typed as `User` | A reviewed list of account IDs | Name patterns |
| History size | `history.totalCount`, which matched the number of distinct SHAs in all nine scans | |

The bot rows matter, because each shortcut lets automation in as a person with an avatar:

- **GraphQL type only:** in `algokit-utils-ts`, 164 author entries from five automation accounts would count as people.
- **`[bot]` suffix only:** four accounts in this set would still count, with 16 author entries. Two are Copilot IDs that REST types as `Bot`. The others are `claude` and `cursoragent`, which REST types as `User`. A third Copilot ID (223556219) appears in this repository's open pull requests.

## Initial scan

| Repository | Commits | Requests | Points | Seconds | People | Automation | Unresolved authors | Unresolved co-authors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| algorand/go-algorand | 5,019 | 51 | 102 | 76.2 | 130 | 4 | 1,105 | 32 |
| voinetwork/go-algorand (fork) | 4,358 | 44 | 88 | 70.2 | 102 | 1 | 1,105 | 28 |
| algorandfoundation/puya | 2,189 | 22 | 44 | 28.4 | 15 | 1 | 97 | 0 |
| algorandfoundation/algokit-utils-ts | 777 | 8 | 16 | 10.6 | 19 | 5 | 5 | 0 |
| algorandfoundation/algokit-cli | 725 | 8 | 16 | 10.4 | 25 | 1 | 99 | 1 |
| algorandfoundation/algokit-python-template | 75 | 1 | 2 | 1.3 | 8 | 1 | 1 | 0 |
| xxiled-plastic-cat/agentquest-crafting-directory | 12 | 1 | 2 | 1.0 | 2 | 0 | 0 | 0 |
| qmrkt/contracts | 11 | 1 | 2 | 1.0 | 4 | 0 | 0 | 1 |
| devloot-xyz/LootTown | 7 | 1 | 2 | 1.3 | 2 | 0 | 0 | 0 |

- **Overlap is large.** Adding the per-repository totals gives 11,271 attributions. Counting each SHA once per person gives 7,780, so the sum is 45% too high once a fork is linked.
- **Unresolved authors are common**, about 22% of commits in `go-algorand`. Making the whole community unknown because of them would leave older projects permanently unknown.
- **Long author lists:** six `go-algorand` commits (also in the fork) have more than 10 authors. Request `authors(first: 100)`: it covered every commit here in the same number of requests.
- **Points:** the probe also fetches parent SHAs for the replay below. The same scan without them cost 137 points.

## Incremental refresh

1. In one batched request, fetch every tip and check that the stored tip still exists:

   ```graphql
   defaultBranchRef { target { oid } }
   stored: object(oid: "<stored tip SHA>") { oid }
   ```

2. In a second batched request, compare only the repositories whose tip moved and whose stored tip exists:

   ```graphql
   defaultBranchRef { compare(headRef: "<stored tip SHA>") { aheadBy behindBy } }
   ```

Keep the steps separate. Calling `compare` with a SHA GitHub does not have returned a generic "Something went wrong" error and no data for *any* repository in the batch. `object` returned `null` for the same SHA.

| Result | Action |
| --- | --- |
| Same `oid` | Nothing to fetch |
| `aheadBy: 0` | The stored tip is still in the history. Page from the new tip until `behindBy` unseen SHAs are collected |
| `aheadBy` above 0, or `stored` is `null` | History was rewritten. Set counts to `null` and rescan |

**Do not stop paging when the stored tip appears.** History is not a straight line: merging an older branch can place new commits *after* the stored tip. I replayed that stopping rule from up to 100 earlier tips on each default branch:

| Repository | Tips tried | Refreshes that missed commits | Most missed | Most pages needed |
| --- | ---: | ---: | ---: | ---: |
| algorand/go-algorand | 100 | 74 | 18 | 2 |
| voinetwork/go-algorand | 100 | 27 | 7 | 2 |
| algorandfoundation/algokit-utils-ts | 73 | 7 | 19 | 8 |
| algorandfoundation/algokit-cli | 100 | 3 | 5 | 2 |
| algorandfoundation/algokit-python-template | 60 | 1 | 1 | 1 |
| the other four | 121 | 0 | 0 | 1 |

`behindBy` matched the count computed from the commit graph in all nine repositories, for a stored tip up to 50 entries back. For a commit outside the default branch, `aheadBy` was above 0 as expected: 38 for the `api/oas_3.1` branch of `go-algorand`.

## Limits of this check

- The replay uses today's history to reconstruct past tips. It does not observe real daily refreshes, and it assumes a worker discards everything after the stored tip.
- I did not observe a real force-push. A branch outside the default history and a SHA that does not exist stand in for its two outcomes.
- I did not test a deleted account, a rate-limit response or a repository turning private. Those rules are design, not measurements.
- The automation list covers accounts seen in this check. It is a starting point, not a complete list.
- These repositories are small to medium. At the measured rate, 100,000 commits would take about 1,000 requests and 25 minutes, so large initial scans need a queue.
- Points and timings can change. A worker should read `rateLimit` from each response and pause before the budget runs out.
