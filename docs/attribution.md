# Proposed decision for #3 ? count the union at a pinned revision

A links commits x and y. B links x and z. All three have the same primary
author. Removing A must take the count from **3 to 2**. Subtracting A's
contribution total gives 1. Keeping a permanent ?seen SHA? set gives 3.
The [offline replay](attribution.test.mjs) exercises both removal orders,
including a late page from the withdrawn repository. Run with Node 24 via
`npm test -- docs/attribution.test.mjs` after `npm ci`.

## Source boundary

This is a proposed DevLoot decision, pending maintainer approval. The
[source survey](contracts.md) at 8dd22dd is the basis for this mapping:

| Existing input | Safe use | Missing evidence |
| --- | --- | --- |
| Prisma Project ? Repository (42?101), AddCommunityRepositoryUseCase (26?36) | enumerate the current 1?10 links | pin provider repository IDs, public visibility and default heads |
| contributor index (992?1017) | reconcile githubId and sync generation | per-head traversal receipt and full commit IDs |
| prisma-project-participation.ts (11?76) | candidate people and display labels | contributions > 0, pagination totals and freshness cannot certify the union |

Two histories with identical per-repo totals can have different intersections.
If existing server permissions cannot supply the missing evidence, keep counts
unknown. No new scopes, browser credentials or wire fields are assumed.

## attribution-policy-v1

* For each community, freeze the link revision and resolve distinct public
  repository IDs. Walk all parents reachable from each captured default HEAD,
  including merges, back to roots. The window is all reachable history at
  capture, independent of author clocks. An explicitly empty repository is
  valid. An unresolved head, missing page or inaccessible link is not empty.
* Union by object format and full lowercase SHA within that community.
  Linked forks and mirrors participate equally. A cherry-pick with a new
  SHA counts separately. Unlinked ancestors' repositories are never crawled.
* Credit only the provider-linked primary author by positive numeric GitHub
  account ID. Ignore committer and coauthor trailers. Resolve one current
  handle per ID after aggregation. A reused handle never joins two IDs.
  Exclude confirmed bots, deleted and unlinked authors without guessing from
  email. A missing lookup is different from a confirmed absence. Unknown
  account type or conflicting attribution for one SHA blocks publication.
  A User account may be automated or shared. Counts measure neither people
  nor merit.
* Publish eligible authors with at least one unique commit. A known public
  candidate with no credited commits after a complete walk has zero and is
  omitted. Never infer zero from a missing row.

## Publication gate

Refresh every six hours and invalidate immediately on link, visibility,
identity removal or history rewrite events. Rebuild from the new pinned set,
including on removal. Reject pages from other generations. Recheck visibility,
revision and heads before atomic promotion. Retry transient failures with
backoff respecting provider limits. Never merge pages between attempts.

| Internal outcome, in precedence order | Trigger |
| --- | --- |
| error | invalid set, failed traversal with no usable evidence, contradictory identity |
| partial | generation changed, missing pages or unresolved classification |
| stale | otherwise complete snapshot at least 24 hours old |
| complete | all receipts match, fresh and exhaustive |

Only complete maps to coverage.complete=true. Otherwise suppress counts
(null for every retained public person), eligibility and definitive scale.
Drop withdrawn identities immediately. lastSyncedAt is the UTC completion
time of the last exhaustive walk for this revision and policy, null if none.
Use a new policyVersion and rebuild on semantic changes. Keep schemaVersion 1.

## Public-data review

Expose only the already public community ID/name, current public githubId
and handle, count, eligibility and coverage fields described in VenueV1.
Even public IDs permit cross-project tracking. Do not publish a reverse
index, historical aliases, excluded identities or contributor activity logs.
Process author linkage transiently without persisting email, messages or
trailers. Discard traversal rows after the run. Keep restricted generation
receipts (revision, repo IDs, heads, policy, page totals, completion time and
failure category) for seven days for reconciliation. Evict projections at
invalidation or expiry. Retention and provider feasibility need upstream
review. The replay checks policy examples against the local parser only.
