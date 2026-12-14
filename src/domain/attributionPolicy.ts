import { z } from 'zod';
import { parseVenueV1, type VenueV1 } from '../contracts/venue.ts';

export const ATTRIBUTION_POLICY_VERSION = 'attribution-policy-v1';
export const MAX_REPOSITORIES_PER_COMMUNITY = 10;
export const GITHUB_GHOST_ID = 10137;
export const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export type CoverageState = 'complete' | 'partial' | 'stale' | 'error';

const gitShaSchema = z.string().regex(/^[0-9a-fA-F]{40}$/, 'Commit SHA must be 40 hex characters');

export const attributionActorSchema = z.object({
  githubId: z.number().int().positive().nullable(),
  handle: z.string().min(1).nullable(),
  accountType: z.enum(['User', 'Bot', 'Organization', 'Unknown']).default('User'),
});

export const attributionCommitSchema = z.object({
  repositoryId: z.number().int().positive(),
  sha: gitShaSchema,
  committedAt: z.iso.datetime(),
  author: attributionActorSchema,
  coAuthors: z.array(attributionActorSchema).default([]),
});

export const repositorySyncRecordSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  visibility: z.enum(['public', 'private']),
  syncStatus: z.enum(['complete', 'partial', 'error']),
  lastSyncedAt: z.iso.datetime().nullable(),
});

export const attributionInputSchema = z.object({
  now: z.iso.datetime(),
  community: z.object({
    id: z.number().int().positive(),
    name: z.string().min(1),
  }),
  repositories: z.array(repositorySyncRecordSchema),
  commits: z.array(attributionCommitSchema),
  botDenyList: z.array(z.number().int().positive()).optional(),
  staleAfterMs: z.number().int().positive().optional(),
});

export type AttributionActor = z.infer<typeof attributionActorSchema>;
export type AttributionCommit = z.infer<typeof attributionCommitSchema>;
export type RepositorySyncRecord = z.infer<typeof repositorySyncRecordSchema>;
export type AttributionInput = z.infer<typeof attributionInputSchema>;

export interface AttributionEvaluation {
  venue: VenueV1;
  provenance: {
    policyVersion: string;
    coverageState: CoverageState;
    window: 'all-time';
    branchScope: 'default-branch';
    unlinkedCommitCount: number;
    unlinkedCoAuthorCount: number;
    uncertainBotIds: number[];
  };
}

function isConfirmedBotOrGhost(actor: AttributionActor, denySet: ReadonlySet<number>): boolean {
  if (actor.githubId === null) return false;
  if (actor.githubId === GITHUB_GHOST_ID) return true;
  if (denySet.has(actor.githubId)) return true;
  if (actor.accountType === 'Bot') return true;
  const handle = actor.handle?.toLowerCase() ?? '';
  return handle.endsWith('[bot]');
}

function isHeuristicallyUncertainBot(actor: AttributionActor, denySet: ReadonlySet<number>): boolean {
  if (actor.githubId === null || isConfirmedBotOrGhost(actor, denySet)) return false;
  const handle = actor.handle?.toLowerCase() ?? '';
  return /(?:^|[-_])(bot|ci|automation)$/.test(handle);
}

function resolveCoverage(
  repositories: RepositorySyncRecord[],
  nowMs: number,
  staleAfterMs: number,
): { state: CoverageState; complete: boolean; lastSyncedAt: string | null } {
  if (repositories.length > MAX_REPOSITORIES_PER_COMMUNITY) {
    throw new Error(
      `Community cannot link more than ${MAX_REPOSITORIES_PER_COMMUNITY} repositories (got ${repositories.length})`,
    );
  }
  if (repositories.length === 0) {
    return { state: 'partial', complete: false, lastSyncedAt: null };
  }
  if (repositories.some((repo) => repo.visibility !== 'public')) {
    throw new Error('Private repositories are not eligible for public community projections');
  }

  const syncedTimestamps = repositories
    .map((repo) => repo.lastSyncedAt)
    .filter((value): value is string => value !== null)
    .sort();
  const oldestSyncedAt = syncedTimestamps.length === repositories.length ? syncedTimestamps[0] : null;
  const newestSyncedAt = syncedTimestamps.length > 0 ? syncedTimestamps[syncedTimestamps.length - 1] : null;

  if (repositories.some((repo) => repo.syncStatus === 'error')) {
    return { state: 'error', complete: false, lastSyncedAt: newestSyncedAt };
  }
  if (repositories.some((repo) => repo.syncStatus === 'partial' || repo.lastSyncedAt === null)) {
    return { state: 'partial', complete: false, lastSyncedAt: newestSyncedAt };
  }
  if (oldestSyncedAt === null || nowMs - Date.parse(oldestSyncedAt) > staleAfterMs) {
    return { state: 'stale', complete: false, lastSyncedAt: oldestSyncedAt };
  }
  return { state: 'complete', complete: true, lastSyncedAt: oldestSyncedAt };
}

/**
 * Reference evaluator for `attribution-policy-v1` (LootTown#3).
 * Deduplicates commits across linked public repositories by `(githubId, sha)`
 * and enforces nullable counts whenever coverage is not complete.
 */
export function evaluateCommunityAttribution(rawInput: AttributionInput): AttributionEvaluation {
  const input = attributionInputSchema.parse(rawInput);
  const staleAfterMs = input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const denySet = new Set(input.botDenyList ?? []);
  const linkedRepoIds = new Set(input.repositories.map((repo) => repo.id));
  const coverage = resolveCoverage(input.repositories, Date.parse(input.now), staleAfterMs);

  const shasByPerson = new Map<number, Set<string>>();
  const latestHandleByPerson = new Map<number, { handle: string; committedAt: string; repositoryId: number }>();
  const eligibilityByPerson = new Map<number, boolean>();
  const uncertainBotIds = new Set<number>();

  let unlinkedCommitCount = 0;
  let unlinkedCoAuthorCount = 0;

  const recordActor = (actor: AttributionActor, sha: string, committedAt: string, repositoryId: number) => {
    if (actor.githubId === null) return false;
    const id = actor.githubId;
    let shas = shasByPerson.get(id);
    if (!shas) {
      shas = new Set<string>();
      shasByPerson.set(id, shas);
    }
    shas.add(sha);

    const candidateHandle = actor.handle ?? `github-user-${id}`;
    const prior = latestHandleByPerson.get(id);
    if (
      !prior ||
      committedAt > prior.committedAt ||
      (committedAt === prior.committedAt && repositoryId > prior.repositoryId)
    ) {
      latestHandleByPerson.set(id, { handle: candidateHandle, committedAt, repositoryId });
    }

    const excluded = isConfirmedBotOrGhost(actor, denySet);
    const priorEligible = eligibilityByPerson.get(id);
    eligibilityByPerson.set(id, priorEligible === undefined ? !excluded : priorEligible && !excluded);

    if (isHeuristicallyUncertainBot(actor, denySet)) {
      uncertainBotIds.add(id);
    }
    return true;
  };

  for (const commit of input.commits) {
    if (!linkedRepoIds.has(commit.repositoryId)) continue;
    const normalizedSha = commit.sha.toLowerCase();

    if (!recordActor(commit.author, normalizedSha, commit.committedAt, commit.repositoryId)) {
      unlinkedCommitCount += 1;
    }
    for (const coAuthor of commit.coAuthors) {
      if (!recordActor(coAuthor, normalizedSha, commit.committedAt, commit.repositoryId)) {
        unlinkedCoAuthorCount += 1;
      }
    }
  }

  const people = [...shasByPerson.entries()]
    .sort(([a], [b]) => a - b)
    .map(([githubId, shas]) => ({
      githubId,
      handle: latestHandleByPerson.get(githubId)?.handle ?? `github-user-${githubId}`,
      communityCommitCount: coverage.complete ? shas.size : null,
      eligible: eligibilityByPerson.get(githubId) ?? true,
    }));

  const venue = parseVenueV1({
    schemaVersion: 1,
    community: input.community,
    coverage: {
      complete: coverage.complete,
      lastSyncedAt: coverage.lastSyncedAt,
      policyVersion: ATTRIBUTION_POLICY_VERSION,
    },
    people,
  });

  return {
    venue,
    provenance: {
      policyVersion: ATTRIBUTION_POLICY_VERSION,
      coverageState: coverage.state,
      window: 'all-time',
      branchScope: 'default-branch',
      unlinkedCommitCount,
      unlinkedCoAuthorCount,
      uncertainBotIds: [...uncertainBotIds].sort((a, b) => a - b),
    },
  };
}
