/**
 * attribution-policy-v1 — reference evaluator for LootTown issue #3.
 *
 * Pure and deterministic: no network, no clock reads (callers pass `now`),
 * no GitHub token. It turns per-repository commit evidence into the
 * community-level projection proposed in `src/contracts/venue.ts`, applying
 * the maintainer decisions recorded on PR #35:
 *
 * - Authors AND co-authors resolved to a stable GitHub account ID count.
 * - Unresolved attribution is tracked separately; one unidentified
 *   co-author never hides everyone else's count.
 * - History is the default-branch-reachable set of each linked *public*
 *   repository (community cap: 10 linked repositories).
 * - Each SHA counts once per person per community, across forks/mirrors.
 * - Missing / incomplete / stale history yields `null` counts, never zero.
 *   Zero is emitted only when a complete scan confirms no eligible commits.
 * - Unlinking a repository recalculates totals from the remaining set,
 *   while an earned avatar tier is preserved for people still represented.
 *
 * Failure modes the first validation round left untested are modelled as
 * explicit sync states here: force-push (history rewritten under a stored
 * tip), a repository turning private, provider rate-limiting, and deleted
 * accounts. Each degrades coverage to a named state instead of silently
 * producing a wrong number.
 */

export const ATTRIBUTION_POLICY_VERSION = 'attribution-policy-v1';

/** GitHub's shared deleted-account identity. Never a displayable person. */
export const GHOST_GITHUB_ID = 10137;

/** Community cap enforced upstream when linking repositories. */
export const MAX_LINKED_REPOSITORIES = 10;

/** Maintainer-approved freshness targets (PR #35 review). */
export const REFRESH_TARGET_HOURS = 24;
export const STALE_AFTER_HOURS = 48;

export type RepositorySyncState =
  | 'complete' // full default-branch history scanned
  | 'partial' // scan started but history is incomplete
  | 'missing' // linked but never successfully scanned
  | 'rewritten' // force-push detected: stored tip no longer an ancestor
  | 'private' // repository stopped being public after linking
  | 'rate-limited' // provider refused the refresh; last good data is aging
  | 'error'; // provider error with no usable snapshot

export interface RepositoryEvidence {
  repositoryId: number;
  visibility: 'public' | 'private';
  syncState: RepositorySyncState;
  /** ISO timestamp of the last *complete* scan, or null if none. */
  lastCompleteSyncAt: string | null;
}

export interface CommitEvidence {
  sha: string;
  repositoryId: number;
  /** Resolved stable GitHub ID of the author, or null when unlinked. */
  authorId: number | null;
  authorHandle?: string;
  /** REST account type when known; GraphQL reports bots as `User`. */
  authorType?: 'User' | 'Bot' | 'Organization';
  /** Resolved co-author IDs; null entries are unresolved trailers. */
  coauthorIds?: Array<number | null>;
  /** Merge commits (parentCount > 1) carry no new authorship. */
  parentCount?: number;
  /** When this handle was observed; newest observation wins on rename. */
  observedAt?: string;
}

export type CoverageState = 'complete' | 'partial' | 'stale' | 'error' | 'empty';

export interface AttributionInput {
  communityId: number;
  repositories: RepositoryEvidence[];
  commits: CommitEvidence[];
  /** Caller-supplied clock, ISO timestamp. Keeps evaluation deterministic. */
  now: string;
  /** Reviewed bot account IDs (REST type alone misses some automation). */
  reviewedBotIds?: number[];
  /**
   * Reviewed AI-agent account IDs GitHub types as `User`
   * (e.g. coding assistants). Excluded from avatars by policy decision;
   * removing an ID here is the whole change if maintainers want them shown.
   */
  reviewedAiAgentIds?: number[];
  /** Earned tiers from a previous projection, keyed by GitHub ID. */
  priorTierByGithubId?: Record<number, AvatarTierName>;
}

export type AvatarTierName = 'base' | 'accessory' | 'elaborate' | 'special' | 'veteran' | 'unknown';

const TIER_RANK: Record<AvatarTierName, number> = {
  unknown: 0,
  base: 1,
  accessory: 2,
  elaborate: 3,
  special: 4,
  veteran: 5,
};

export function tierForCount(count: number | null): AvatarTierName {
  if (count === null || count < 1) return 'unknown';
  if (count < 10) return 'base';
  if (count < 50) return 'accessory';
  if (count < 200) return 'elaborate';
  if (count < 1000) return 'special';
  return 'veteran';
}

export interface AttributedPerson {
  githubId: number;
  handle: string;
  /** Unique attributed SHAs, or null when coverage cannot prove a number. */
  communityCommitCount: number | null;
  eligible: boolean;
  /** Earned tier; preserved across unlinking while still represented. */
  tier: AvatarTierName;
}

export interface AttributionResult {
  policyVersion: typeof ATTRIBUTION_POLICY_VERSION;
  communityId: number;
  coverage: {
    state: CoverageState;
    complete: boolean;
    /** Oldest last-complete-sync across linked repos; null if any missing. */
    lastSyncedAt: string | null;
    /** Machine-readable reasons coverage is not complete. */
    reasons: string[];
  };
  people: AttributedPerson[];
  /** Attribution GitHub could not resolve to an account. Never displayed. */
  unresolved: { commits: number; attributions: number };
  /** Resolved but policy-excluded attribution, by reason. Never displayed. */
  excluded: { bots: number; aiAgents: number; ghost: number; merges: number };
}

function isBot(commit: CommitEvidence, reviewedBotIds: Set<number>): boolean {
  if (commit.authorId === null) return false;
  if (commit.authorType === 'Bot') return true;
  if (commit.authorHandle?.endsWith('[bot]')) return true;
  return reviewedBotIds.has(commit.authorId);
}

export function evaluateAttribution(input: AttributionInput): AttributionResult {
  const reasons: string[] = [];
  const repos = input.repositories;
  const repoById = new Map(repos.map((repo) => [repo.repositoryId, repo]));

  if (repos.length > MAX_LINKED_REPOSITORIES) {
    reasons.push(`repository-cap-exceeded:${repos.length}>${MAX_LINKED_REPOSITORIES}`);
  }

  const nowMs = Date.parse(input.now);
  let oldestSync: string | null = null;
  let anyStale = false;
  let anyError = false;
  let anyPartial = false;

  for (const repo of repos) {
    if (repo.visibility !== 'public' || repo.syncState === 'private') {
      reasons.push(`repository-not-public:${repo.repositoryId}`);
      anyPartial = true;
      continue;
    }
    switch (repo.syncState) {
      case 'complete':
        break;
      case 'rewritten':
        // A force-push invalidates incremental state: counts derived from
        // the old tip may include commits no longer reachable.
        reasons.push(`history-rewritten:${repo.repositoryId}`);
        anyPartial = true;
        break;
      case 'rate-limited':
        reasons.push(`provider-rate-limited:${repo.repositoryId}`);
        anyPartial = true;
        break;
      case 'error':
        reasons.push(`provider-error:${repo.repositoryId}`);
        anyError = true;
        break;
      case 'missing':
        reasons.push(`repository-never-synced:${repo.repositoryId}`);
        anyPartial = true;
        break;
      case 'partial':
        reasons.push(`repository-partial:${repo.repositoryId}`);
        anyPartial = true;
        break;
      default:
        break;
    }
    if (repo.lastCompleteSyncAt === null) {
      if (repo.syncState === 'complete') reasons.push(`missing-sync-timestamp:${repo.repositoryId}`);
      anyPartial = true;
    } else {
      if (oldestSync === null || repo.lastCompleteSyncAt < oldestSync) {
        oldestSync = repo.lastCompleteSyncAt;
      }
      const ageHours = (nowMs - Date.parse(repo.lastCompleteSyncAt)) / 3_600_000;
      if (ageHours > STALE_AFTER_HOURS) {
        reasons.push(`stale:${repo.repositoryId}:${Math.floor(ageHours)}h`);
        anyStale = true;
      }
    }
  }

  let state: CoverageState;
  if (repos.length === 0) state = 'empty';
  else if (anyError && repos.every((repo) => repo.syncState === 'error')) state = 'error';
  else if (anyPartial || anyError || repos.length > MAX_LINKED_REPOSITORIES) state = 'partial';
  else if (anyStale) state = 'stale';
  else state = 'complete';

  const complete = state === 'complete';

  const reviewedBotIds = new Set(input.reviewedBotIds ?? []);
  const reviewedAiAgentIds = new Set(input.reviewedAiAgentIds ?? []);

  const shasByPerson = new Map<number, Set<string>>();
  const handleByPerson = new Map<number, { handle: string; observedAt: string }>();
  const unresolvedShas = new Set<string>();
  let unresolvedAttributions = 0;
  const excluded = { bots: 0, aiAgents: 0, ghost: 0, merges: 0 };
  const excludedSeen = new Set<string>();

  const noteHandle = (id: number, handle: string | undefined, observedAt: string | undefined) => {
    if (!handle) return;
    const at = observedAt ?? '';
    const prior = handleByPerson.get(id);
    if (!prior || at >= prior.observedAt) handleByPerson.set(id, { handle, observedAt: at });
  };

  for (const commit of input.commits) {
    const repo = repoById.get(commit.repositoryId);
    // Evidence from unlinked or non-public repositories never counts:
    // unlinking recalculates from the remaining set, and a repository
    // that turned private must stop contributing public attribution.
    if (!repo || repo.visibility !== 'public' || repo.syncState === 'private') continue;

    if ((commit.parentCount ?? 1) > 1) {
      const key = `merge:${commit.sha}`;
      if (!excludedSeen.has(key)) {
        excludedSeen.add(key);
        excluded.merges += 1;
      }
      continue;
    }

    const attributions: Array<number | null> = [commit.authorId, ...(commit.coauthorIds ?? [])];
    // One SHA, one credit per person, however many repos carry it.
    const credited = new Set<number>();

    attributions.forEach((id, index) => {
      if (id === null) {
        unresolvedShas.add(commit.sha);
        unresolvedAttributions += 1;
        return;
      }
      if (credited.has(id)) return;
      credited.add(id);

      if (id === GHOST_GITHUB_ID) {
        const key = `ghost:${commit.sha}`;
        if (!excludedSeen.has(key)) {
          excludedSeen.add(key);
          excluded.ghost += 1;
        }
        return;
      }
      const isAuthor = index === 0;
      if (isAuthor && isBot(commit, reviewedBotIds)) {
        const key = `bot:${id}:${commit.sha}`;
        if (!excludedSeen.has(key)) {
          excludedSeen.add(key);
          excluded.bots += 1;
        }
        return;
      }
      if (reviewedAiAgentIds.has(id)) {
        const key = `ai:${id}:${commit.sha}`;
        if (!excludedSeen.has(key)) {
          excludedSeen.add(key);
          excluded.aiAgents += 1;
        }
        return;
      }
      if (!shasByPerson.has(id)) shasByPerson.set(id, new Set());
      shasByPerson.get(id)!.add(commit.sha);
      if (isAuthor) noteHandle(id, commit.authorHandle, commit.observedAt);
    });
  }

  const people: AttributedPerson[] = [...shasByPerson.entries()]
    .map(([githubId, shas]) => {
      const count = complete ? shas.size : null;
      const earned = tierForCount(count);
      const prior = input.priorTierByGithubId?.[githubId];
      // Tier preservation: unlinking may lower the recalculated count,
      // never the earned visual band of someone still represented.
      const tier =
        prior && TIER_RANK[prior] > TIER_RANK[earned] ? prior : earned;
      return {
        githubId,
        handle: handleByPerson.get(githubId)?.handle ?? `github-${githubId}`,
        communityCommitCount: count,
        eligible: true,
        tier,
      };
    })
    .sort((a, b) => a.githubId - b.githubId);

  return {
    policyVersion: ATTRIBUTION_POLICY_VERSION,
    communityId: input.communityId,
    coverage: {
      state,
      complete,
      lastSyncedAt: repos.length === 0 ? null : oldestSync,
      reasons,
    },
    people,
    unresolved: { commits: unresolvedShas.size, attributions: unresolvedAttributions },
    excluded,
  };
}
