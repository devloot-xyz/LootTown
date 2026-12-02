import { parseVenueV1, type VenueV1 } from '../contracts/venue.ts';

export const ATTRIBUTION_POLICY_VERSION = 'attribution-policy-v1';
export const MAX_REPOS_PER_COMMUNITY = 10;
export const GITHUB_GHOST_ID = 10137;

export type RepoSyncStatus = 'complete' | 'partial' | 'stale' | 'error';

export interface LinkedRepoSnapshot {
  repositoryId: number;
  slug: string;
  isPublic: boolean;
  syncStatus: RepoSyncStatus;
  syncedAt: string | null;
}

export interface RawCommitRecord {
  sha: string;
  repositoryId: number;
  authorGithubId: number | null;
  authorHandle: string | null;
  authorType?: 'User' | 'Bot' | 'Organization';
  parentCount?: number;
  committedAt: string;
}

export interface AttributionInput {
  community: { id: number; name: string };
  repositories: LinkedRepoSnapshot[];
  commits: RawCommitRecord[];
  /** Optional eligible non-commit participants (e.g. completed bounty contributors). */
  knownEligibleParticipants?: Array<{ githubId: number; handle: string }>;
}

export interface AttributionEvaluation {
  coverageState: RepoSyncStatus;
  venue: VenueV1;
}

export function isExcludedAuthor(
  githubId: number | null,
  handle: string | null,
  authorType?: 'User' | 'Bot' | 'Organization',
): boolean {
  if (githubId === null || !Number.isInteger(githubId) || githubId <= 0) return true;
  if (githubId === GITHUB_GHOST_ID) return true;
  if (authorType === 'Bot' || authorType === 'Organization') return true;
  const clean = (handle ?? '').trim().toLowerCase();
  if (!clean || clean === 'ghost' || clean.endsWith('[bot]')) return true;
  return false;
}

function resolveCoverageState(repositories: LinkedRepoSnapshot[]): RepoSyncStatus {
  if (repositories.some((r) => !r.isPublic || r.syncStatus === 'error')) return 'error';
  if (repositories.some((r) => r.syncStatus === 'partial')) return 'partial';
  if (repositories.some((r) => r.syncStatus === 'stale')) return 'stale';
  return 'complete';
}

/**
 * Deterministic reference reducer implementing docs/attribution-policy.md (attribution-policy-v1).
 * Produces a validated VenueV1 object without fabricating counts when coverage is incomplete.
 */
export function evaluateCommunityAttribution(input: AttributionInput): AttributionEvaluation {
  if (input.repositories.length > MAX_REPOS_PER_COMMUNITY) {
    throw new Error(`Community ${input.community.id} exceeds max ${MAX_REPOS_PER_COMMUNITY} linked repositories`);
  }

  const coverageState = resolveCoverageState(input.repositories);
  const complete = coverageState === 'complete';
  const linkedPublicIds = new Set(
    input.repositories.filter((r) => r.isPublic).map((r) => r.repositoryId),
  );

  // Compute snapshot watermark as the earliest syncedAt among completed repos (or null if none)
  const syncTimestamps = input.repositories
    .map((r) => r.syncedAt)
    .filter((ts): ts is string => typeof ts === 'string' && ts.length > 0)
    .sort();
  const lastSyncedAt = complete && syncTimestamps.length === input.repositories.length && syncTimestamps.length > 0
    ? syncTimestamps[0]
    : null;

  const peopleMap = new Map<number, { handle: string; latestCommitAt: string; shas: Set<string> }>();

  for (const p of input.knownEligibleParticipants ?? []) {
    if (isExcludedAuthor(p.githubId, p.handle, 'User')) continue;
    if (!peopleMap.has(p.githubId)) {
      peopleMap.set(p.githubId, { handle: p.handle, latestCommitAt: '', shas: new Set() });
    }
  }

  for (const c of input.commits) {
    if (!linkedPublicIds.has(c.repositoryId)) continue;
    if ((c.parentCount ?? 1) > 1) continue; // exclude merge commits
    if (isExcludedAuthor(c.authorGithubId, c.authorHandle, c.authorType)) continue;
    const gid = c.authorGithubId!;
    const handle = c.authorHandle!.trim();
    const shaNorm = c.sha.trim().toLowerCase();
    if (!shaNorm) continue;

    const existing = peopleMap.get(gid);
    if (!existing) {
      peopleMap.set(gid, { handle, latestCommitAt: c.committedAt, shas: new Set([shaNorm]) });
    } else {
      existing.shas.add(shaNorm);
      if (c.committedAt > existing.latestCommitAt || (c.committedAt === existing.latestCommitAt && handle < existing.handle)) {
        existing.handle = handle;
        existing.latestCommitAt = c.committedAt;
      }
    }
  }

  const people = [...peopleMap.entries()]
    .sort(([a], [b]) => a - b)
    .map(([githubId, info]) => ({
      githubId,
      handle: info.handle,
      communityCommitCount: complete ? info.shas.size : null,
      eligible: true,
    }));

  const venue = parseVenueV1({
    schemaVersion: 1,
    community: input.community,
    coverage: {
      complete,
      lastSyncedAt,
      policyVersion: ATTRIBUTION_POLICY_VERSION,
    },
    people,
  });

  return { coverageState, venue };
}
