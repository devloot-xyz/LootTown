# Attribution policy v1 — contributor identity, commit attribution, coverage

Status: **proposed decision record for maintainer review** (issue #3). This is
not a live DevLoot endpoint and does not change `VenueV1`. It implements the
review decisions @D2Diego recorded on PR #35 and answers the three open
questions left by the first validation round (PR #45).

Executable companion: `src/domain/attributionPolicy.ts` (pure reference
evaluator) with conformance tests in `src/domain/attributionPolicy.test.ts`
and synthetic scenarios in `docs/fixtures/attribution-policy-v1.json`.
Every evaluator result projects onto `parseVenueV1` unchanged; the tests
assert that for every scenario, including 500 seeded synthetic histories.

## 1. Identity

- A person is a **stable numeric GitHub account ID**. Handles are display
  data only: on rename, the newest observed handle wins and the identity,
  count, and tier do not move.
- No wallet, email, or DevLoot account is an identity key. `isVerified`
  upstream means "signed in to DevLoot", not "verified human", and one
  GitHub account never proves one human.
- Deleted accounts collapse to GitHub's shared `ghost` identity
  (`10137`). It is excluded from display and accounted separately; it must
  never become an avatar or absorb other people's commits.
- Unlinked authors (commit email GitHub cannot resolve) have no ID. Their
  attribution is **unresolved**: counted in an internal bucket, never
  displayed, and never allowed to hide resolved contributors' counts.

## 2. Attribution

- Scope: history reachable from the **default branch** of each linked
  **public** repository. A community links at most **10** repositories;
  an 11th link is a coverage defect, not silent truncation.
- Authors **and co-authors** resolved to a stable account ID are credited.
  A `Co-authored-by:` trailer GitHub cannot resolve is unresolved
  attribution, not a guessed identity.
- Each SHA counts **once per person per community**, across linked forks
  and mirrors. Summing per-repository contribution numbers is forbidden:
  the first validation round measured a 45% overcount with one fork in
  the set.
- Merge commits (`parentCount > 1`) carry no new authorship and are
  excluded, accounted in `excluded.merges`. *Decision point for
  maintainers:* crediting the merger instead is a one-line policy change,
  but it inflates counts for whoever clicks merge.
- Bots are excluded by layered evidence, because no single field is
  reliable: REST account `type: "Bot"`, a `[bot]` login suffix, and a
  short **reviewed ID list**. GraphQL reports bots as `User`, so it must
  not be the only source.
- AI-agent accounts GitHub types as `User` (coding assistants) are
  excluded via the same reviewed-list mechanism (`reviewedAiAgentIds`).
  *Answer to PR #45 question 2:* exclusion is the default because an
  avatar asserts a person; showing them later is removing IDs from the
  list, with counts already accounted in `excluded.aiAgents` so the
  effect is measurable before flipping.

## 3. Coverage: null is not zero

Coverage is a named state with machine-readable reasons, never a bare
boolean that fails silently:

| State | Meaning | Counts |
| --- | --- | --- |
| `complete` | every linked repo fully scanned within the stale window | numbers |
| `partial` | some history missing, rewritten, private, or rate-limited | `null` |
| `stale` | last complete scan older than 48 hours | `null` |
| `error` | provider error on every linked repository | `null`, no people claim |
| `empty` | no linked repositories | `null`, no people claim |

- **Zero is emitted only when a complete scan confirms no eligible
  commits.** Incomplete, unavailable, or stale history is `null`, and the
  avatar tier is `unknown` — never a lower band.
- Freshness targets: refresh every **24 hours**, stale after **48 hours**
  (measured practical in the first validation round: ~137 GraphQL
  requests for a 13,173-commit first scan, one request for a no-change
  refresh across nine repositories).
- Incremental refresh must not stop at the stored tip: merging an older
  branch places new commits after it (the first round replayed this and
  missed commits in 74 of 100 refreshes). Use the provider's compare
  range, and treat a stored tip that is no longer an ancestor as
  `rewritten` coverage until a full rescan completes.

### Failure modes the first round left untested

Each is an explicit sync state in the evaluator with a conformance test,
so the behavior is decided now instead of discovered in production:

- **Force-push / history rewrite** → `partial` + `history-rewritten:<id>`;
  counts become `null` until rescan. Trusting the old tip would keep
  crediting commits that are no longer reachable.
- **Repository turns private** → it stops contributing public attribution
  immediately and coverage degrades (`repository-not-public:<id>`).
  Previously public counts are not republished from private history.
- **Provider rate-limiting** → `partial` + `provider-rate-limited:<id>`;
  the last complete snapshot ages into `stale` on the normal clock.
  Rate-limiting is never rendered as zero activity.
- **Deleted account** → `ghost` exclusion above; the person disappears
  from public display (see §5) instead of freezing as a character.

## 4. Repository-set changes and tier preservation

- Unlinking a repository **recalculates** totals from the remaining set;
  evidence from unlinked repositories never counts.
- An **earned avatar tier is preserved** for contributors still
  represented in the community, even when recalculation lowers their
  count below the band threshold. The count stays honest; the visual
  band does not regress. Inactivity likewise never removes a band.
- Counts are a visual participation signal, not a quality score, and are
  scoped to one community: the same person can hold different counts in
  different venues.

## 5. Privacy, public fields, retention, correction

- Public view is limited to **current handle, count when available, and
  sync status**. No emails, no wallets, no private affiliations, no
  access tokens, and no GitHub permission expansion for LootTown.
- *Answer to PR #45 question 1:* `VenueV1.githubId` stays in the
  **internal** projection because deduplication needs a stable key, but
  the public wire should carry an **opaque per-community person key**
  (stable within the community, unlinkable across communities) instead of
  the raw GitHub ID. That keeps character identity stable for rendering
  without publishing a cross-community tracking identifier. `eligible`
  can be dropped from the public wire entirely: ineligible people are
  simply absent.
- People are removed from public display when their account is deleted
  or they no longer have qualifying public activity.
- Internal data is limited to what deduplication and correction require
  (per-SHA attribution ledger, sync provenance, policy version) and is
  **deleted within 30 days of venue removal**.
- *Answer to PR #45 question 3:* correction/removal requests need a
  named private contact owned by DevLoot, reachable without a GitHub
  account (people who lost account access are exactly who needs it).
  Until DevLoot names it, this policy records the requirement and the
  30-day deletion bound; inventing an address here would be worse than
  the gap.

## 6. Provenance and source mapping

- Every projection carries `policyVersion: "attribution-policy-v1"`,
  coverage state + reasons, and the oldest last-complete-sync timestamp
  across linked repositories, so a stale venue is explainable from the
  payload alone.
- Upstream mapping is the inspection already recorded in
  `docs/contracts.md` (DevLoot source commit
  `8dd22dd89f265024dfff5d76f938a2774cc0f4ec`): the current contributor
  index stores per-repository `contributions` without per-SHA evidence,
  so implementing this policy needs a per-SHA source upstream. That
  implementation is issue #4's endpoint work, not this policy.
- What GitHub cannot prove, stated plainly: one account ≠ one human;
  commit timestamps are author-controlled; a public repository's history
  can be rewritten by its owners; co-author trailers are claims until
  GitHub resolves them to an account.

## 7. Conformance

`src/domain/attributionPolicy.test.ts` pins the acceptance criteria of
issue #3 plus the failure modes above, and fuzz-checks three invariants
over 500 seeded synthetic histories: deduplication is idempotent, a
person's count never exceeds the unique SHA set, and counts are `null`
exactly when coverage is incomplete. All fixture IDs, handles, and SHAs
are fictional and must never be resolved against GitHub or DevLoot.
