import {
  parseVenueProjectionPageV1,
  type CoverageState,
  type VenueProjectionPageV1,
} from '../contracts/venueProjection.ts';

export const PROJECTION_POLICY_VERSION = 'attribution-policy-v1';

export interface UpstreamProjectRepository {
  id: number;
  fullName: string;
  visibility: 'public' | 'private' | 'internal';
  syncComplete: boolean;
  lastSyncedAt: string | null;
}

export interface UpstreamCommitRecord {
  repositoryId: number;
  sha: string;
  authorGithubId: number | null;
  authorHandle: string | null;
  isBot?: boolean;
  isMergeCommit?: boolean;
}

export interface ProjectionSnapshot {
  snapshotId: string;
  community: { id: number; name: string };
  repositories: VenueProjectionPageV1['repositories'];
  coverage: VenueProjectionPageV1['coverage'];
  people: VenueProjectionPageV1['people'];
}

export interface BuildProjectionInput {
  community: { id: number; name: string };
  repositories: UpstreamProjectRepository[];
  commits: UpstreamCommitRecord[];
  snapshotId: string;
  nowIso: string;
  staleThresholdMs?: number;
  upstreamUnavailable?: boolean;
}

export function httpStatusForProjectionState(state: CoverageState): 200 | 503 {
  return state === 'unavailable' ? 503 : 200;
}

export function buildCommunityVenueProjection(input: BuildProjectionInput): ProjectionSnapshot {
  const staleThresholdMs = input.staleThresholdMs ?? 24 * 60 * 60 * 1000;

  if (input.upstreamUnavailable) {
    return {
      snapshotId: input.snapshotId,
      community: { id: input.community.id, name: input.community.name },
      repositories: [],
      coverage: {
        state: 'unavailable',
        complete: false,
        lastSyncedAt: null,
        policyVersion: PROJECTION_POLICY_VERSION,
      },
      people: [],
    };
  }

  // Strictly enforce public-only visibility; private/internal repos are never exposed.
  const publicRepos = input.repositories
    .filter((r) => r.visibility === 'public')
    .sort((a, b) => a.id - b.id)
    .map((r) => ({
      id: r.id,
      fullName: r.fullName,
      visibility: 'public' as const,
      syncComplete: r.syncComplete,
      lastSyncedAt: r.lastSyncedAt,
    }));

  const publicRepoIds = new Set(publicRepos.map((r) => r.id));

  const syncedTimestamps = publicRepos
    .map((r) => r.lastSyncedAt)
    .filter((ts): ts is string => ts !== null)
    .sort();
  const oldestSyncedAt = syncedTimestamps.length > 0 ? syncedTimestamps[0] : null;
  const newestSyncedAt =
    syncedTimestamps.length > 0 ? syncedTimestamps[syncedTimestamps.length - 1] : null;

  const allSynced = publicRepos.length > 0 && publicRepos.every((r) => r.syncComplete && r.lastSyncedAt !== null);
  const isStale =
    allSynced &&
    oldestSyncedAt !== null &&
    Date.parse(input.nowIso) - Date.parse(oldestSyncedAt) > staleThresholdMs;

  // Deduplicate commit SHAs across all linked public repos per GitHub user ID.
  const byUser = new Map<number, { handle: string; shas: Set<string> }>();
  for (const commit of input.commits) {
    if (!publicRepoIds.has(commit.repositoryId)) continue;
    if (commit.isBot || commit.isMergeCommit) continue;
    if (commit.authorGithubId === null || !commit.authorHandle) continue;

    let entry = byUser.get(commit.authorGithubId);
    if (!entry) {
      entry = { handle: commit.authorHandle, shas: new Set<string>() };
      byUser.set(commit.authorGithubId, entry);
    }
    entry.shas.add(commit.sha.toLowerCase());
  }

  let state: CoverageState;
  let complete: boolean;
  if (publicRepos.length === 0 || (allSynced && !isStale && byUser.size === 0)) {
    state = 'empty';
    complete = true;
  } else if (!allSynced) {
    state = 'partial';
    complete = false;
  } else if (isStale) {
    state = 'stale';
    complete = false;
  } else {
    state = 'complete';
    complete = true;
  }

  const people = Array.from(byUser.entries())
    .map(([githubId, { handle, shas }]) => ({
      githubId,
      handle,
      communityCommitCount: complete ? shas.size : null,
      eligible: shas.size > 0,
    }))
    .sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      const ca = a.communityCommitCount ?? -1;
      const cb = b.communityCommitCount ?? -1;
      if (ca !== cb) return cb - ca;
      return a.githubId - b.githubId;
    });

  return {
    snapshotId: input.snapshotId,
    community: { id: input.community.id, name: input.community.name },
    repositories: publicRepos,
    coverage: {
      state,
      complete,
      lastSyncedAt: newestSyncedAt,
      policyVersion: PROJECTION_POLICY_VERSION,
    },
    people,
  };
}

export function encodeProjectionCursor(snapshotId: string, offset: number): string {
  return `${snapshotId}:${offset}`;
}

export function decodeProjectionCursor(
  cursor: string,
  expectedSnapshotId: string,
): { offset: number } {
  const idx = cursor.lastIndexOf(':');
  if (idx <= 0) {
    throw new Error('Invalid pagination cursor');
  }
  const snap = cursor.slice(0, idx);
  const offset = Number(cursor.slice(idx + 1));
  if (snap !== expectedSnapshotId) {
    throw new Error('409 Conflict: snapshot cursor does not match current snapshotId');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error('Invalid cursor offset');
  }
  return { offset };
}

export function readVenueProjectionPage(
  snapshot: ProjectionSnapshot,
  options: { pageSize: number; cursor?: string | null },
): VenueProjectionPageV1 {
  const { pageSize, cursor = null } = options;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error('pageSize must be a positive integer');
  }

  const offset = cursor ? decodeProjectionCursor(cursor, snapshot.snapshotId).offset : 0;
  const slice = snapshot.people.slice(offset, offset + pageSize);
  const nextOffset = offset + slice.length;
  const nextCursor =
    nextOffset < snapshot.people.length
      ? encodeProjectionCursor(snapshot.snapshotId, nextOffset)
      : null;

  return parseVenueProjectionPageV1({
    schemaVersion: 1,
    snapshotId: snapshot.snapshotId,
    community: snapshot.community,
    repositories: snapshot.repositories,
    coverage: snapshot.coverage,
    pagination: {
      pageSize,
      cursor,
      nextCursor,
      totalPeople: snapshot.people.length,
    },
    people: slice,
  });
}
