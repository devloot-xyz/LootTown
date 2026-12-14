import { z } from 'zod';
import {
  DEFAULT_PROJECTION_PAGE_SIZE,
  MAX_PROJECTION_PAGE_SIZE,
  MAX_PROJECTION_REPOSITORIES,
  VENUE_PROJECTION_SCHEMA_VERSION,
  parseVenueProjectionPageV1,
  type ProjectionCoverageState,
  type ProjectionPerson,
  type ProjectionRepository,
  type VenueProjectionErrorV1,
  type VenueProjectionPageV1,
} from '../contracts/venueProjection.ts';

export const PROJECTION_POLICY_VERSION = 'attribution-policy-v1';
export const GITHUB_GHOST_ID = 10137;
export const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

const gitShaSchema = z.string().regex(/^[0-9a-fA-F]{40}$/);

const actorInputSchema = z.object({
  githubId: z.number().int().positive().nullable(),
  handle: z.string().min(1).nullable(),
  accountType: z.enum(['User', 'Bot', 'Organization', 'Unknown']).default('User'),
});

const commitInputSchema = z.object({
  repositoryId: z.number().int().positive(),
  sha: gitShaSchema,
  committedAt: z.iso.datetime(),
  author: actorInputSchema,
  coAuthors: z.array(actorInputSchema).default([]),
});

const repoInputSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  visibility: z.enum(['public', 'private']),
  syncStatus: z.enum(['complete', 'partial', 'error']),
  lastSyncedAt: z.iso.datetime().nullable(),
});

export const projectionSourceInputSchema = z.object({
  now: z.iso.datetime(),
  syncGeneration: z.number().int().nonnegative(),
  community: z.object({
    id: z.number().int().positive(),
    name: z.string().min(1),
  }),
  repositories: z.array(repoInputSchema),
  commits: z.array(commitInputSchema),
  staleAfterMs: z.number().int().positive().optional(),
});

export type ProjectionSourceInput = z.infer<typeof projectionSourceInputSchema>;

const cursorPayloadSchema = z
  .object({
    v: z.literal(1),
    s: z.string().min(1),
    c: z.number().int().positive(),
    g: z.number().int().nonnegative(),
    afterGithubId: z.number().int().positive(),
  })
  .strict();

export interface VenueProjectionSnapshot {
  snapshotId: string;
  community: { id: number; name: string };
  repositories: ProjectionRepository[];
  coverage: {
    state: ProjectionCoverageState;
    complete: boolean;
    lastSyncedAt: string | null;
    policyVersion: string;
    syncGeneration: number;
  };
  people: ProjectionPerson[];
  unlinkedCommitCount: number;
}

export interface VenueProjectionHttpResponse {
  status: 200 | 400 | 404 | 409 | 503;
  body: VenueProjectionPageV1 | VenueProjectionErrorV1;
}

function isBotOrGhost(actor: z.infer<typeof actorInputSchema>): boolean {
  if (actor.githubId === null) return false;
  if (actor.githubId === GITHUB_GHOST_ID) return true;
  if (actor.accountType === 'Bot') return true;
  return (actor.handle?.toLowerCase() ?? '').endsWith('[bot]');
}

function encodeCursor(payload: z.infer<typeof cursorPayloadSchema>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(token: string): z.infer<typeof cursorPayloadSchema> | null {
  try {
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    return cursorPayloadSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Builds an immutable, deduplicated community venue projection snapshot.
 * Enforces public-only visibility, <= 10 linked repositories, cross-repo SHA
 * deduplication, and nullable counts whenever coverage is incomplete.
 */
export function buildVenueProjectionSnapshot(rawInput: ProjectionSourceInput): VenueProjectionSnapshot {
  const input = projectionSourceInputSchema.parse(rawInput);
  const staleAfterMs = input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;

  if (input.repositories.length > MAX_PROJECTION_REPOSITORIES) {
    throw new Error(`Community exceeds ${MAX_PROJECTION_REPOSITORIES} linked repositories`);
  }

  const publicRepos: ProjectionRepository[] = [];
  for (const repo of input.repositories) {
    if (repo.visibility !== 'public') {
      throw new Error(`Repository ${repo.id} is private and excluded from public projections`);
    }
    publicRepos.push({
      id: repo.id,
      slug: repo.slug,
      visibility: 'public',
      syncStatus: repo.syncStatus,
      lastSyncedAt: repo.lastSyncedAt,
    });
  }
  publicRepos.sort((a, b) => a.id - b.id);

  let state: ProjectionCoverageState;
  let complete = false;
  let lastSyncedAt: string | null = null;

  if (publicRepos.length === 0) {
    state = 'empty';
  } else {
    const timestamps = publicRepos
      .map((r) => r.lastSyncedAt)
      .filter((t): t is string => t !== null)
      .sort();
    const oldest = timestamps.length === publicRepos.length ? timestamps[0] : null;
    const newest = timestamps.length > 0 ? timestamps[timestamps.length - 1] : null;

    if (publicRepos.some((r) => r.syncStatus === 'error')) {
      state = 'error';
      lastSyncedAt = newest;
    } else if (publicRepos.some((r) => r.syncStatus === 'partial' || r.lastSyncedAt === null)) {
      state = 'partial';
      lastSyncedAt = newest;
    } else if (oldest === null || Date.parse(input.now) - Date.parse(oldest) > staleAfterMs) {
      state = 'stale';
      lastSyncedAt = oldest;
    } else {
      state = 'complete';
      complete = true;
      lastSyncedAt = oldest;
    }
  }

  const linkedIds = new Set(publicRepos.map((r) => r.id));
  const shasByPerson = new Map<number, Set<string>>();
  const handleByPerson = new Map<number, { handle: string; committedAt: string; repoId: number }>();
  const eligibleByPerson = new Map<number, boolean>();
  let unlinkedCommitCount = 0;

  const record = (actor: z.infer<typeof actorInputSchema>, sha: string, committedAt: string, repoId: number) => {
    if (actor.githubId === null) return false;
    const id = actor.githubId;
    let shas = shasByPerson.get(id);
    if (!shas) {
      shas = new Set<string>();
      shasByPerson.set(id, shas);
    }
    shas.add(sha);

    const handle = actor.handle ?? `github-user-${id}`;
    const prior = handleByPerson.get(id);
    if (!prior || committedAt > prior.committedAt || (committedAt === prior.committedAt && repoId > prior.repoId)) {
      handleByPerson.set(id, { handle, committedAt, repoId });
    }

    const excluded = isBotOrGhost(actor);
    const priorEligible = eligibleByPerson.get(id);
    eligibleByPerson.set(id, priorEligible === undefined ? !excluded : priorEligible && !excluded);
    return true;
  };

  for (const commit of input.commits) {
    if (!linkedIds.has(commit.repositoryId)) continue;
    const sha = commit.sha.toLowerCase();
    if (!record(commit.author, sha, commit.committedAt, commit.repositoryId)) {
      unlinkedCommitCount += 1;
    }
    for (const coAuthor of commit.coAuthors) {
      record(coAuthor, sha, commit.committedAt, commit.repositoryId);
    }
  }

  const people: ProjectionPerson[] = [...shasByPerson.entries()]
    .sort(([a], [b]) => a - b)
    .map(([githubId, shas]) => ({
      githubId,
      handle: handleByPerson.get(githubId)?.handle ?? `github-user-${githubId}`,
      communityCommitCount: complete ? shas.size : null,
      eligible: eligibleByPerson.get(githubId) ?? true,
    }));

  const snapshotId = `snap-c${input.community.id}-g${input.syncGeneration}`;

  return {
    snapshotId,
    community: { id: input.community.id, name: input.community.name },
    repositories: publicRepos,
    coverage: {
      state,
      complete,
      lastSyncedAt,
      policyVersion: PROJECTION_POLICY_VERSION,
      syncGeneration: input.syncGeneration,
    },
    people,
    unlinkedCommitCount,
  };
}

function errorResponse(
  status: 400 | 404 | 409 | 503,
  code: VenueProjectionErrorV1['error']['code'],
  message: string,
  retryable: boolean,
): VenueProjectionHttpResponse {
  return {
    status,
    body: {
      schemaVersion: VENUE_PROJECTION_SCHEMA_VERSION,
      error: { code, message, retryable },
    },
  };
}

/**
 * Reads a deterministic snapshot-isolated page from a community venue projection.
 * Counts and ordering stay invariant across pages; generation drift returns 409.
 */
export function handleVenueProjectionRequest(
  snapshots: ReadonlyMap<number, VenueProjectionSnapshot>,
  request: {
    communityId: number;
    limit?: number;
    cursor?: string | null;
    serviceUnavailable?: boolean;
  },
): VenueProjectionHttpResponse {
  if (request.serviceUnavailable) {
    return errorResponse(503, 'PROJECTION_UNAVAILABLE', 'Projection read store temporarily unavailable', true);
  }
  if (!Number.isSafeInteger(request.communityId) || request.communityId <= 0) {
    return errorResponse(400, 'INVALID_QUERY', 'communityId must be a positive integer', false);
  }

  const pageSize = request.limit ?? DEFAULT_PROJECTION_PAGE_SIZE;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PROJECTION_PAGE_SIZE) {
    return errorResponse(
      400,
      'INVALID_QUERY',
      `limit must be an integer between 1 and ${MAX_PROJECTION_PAGE_SIZE}`,
      false,
    );
  }

  const snapshot = snapshots.get(request.communityId);
  if (!snapshot) {
    return errorResponse(404, 'COMMUNITY_NOT_FOUND', `Community ${request.communityId} was not found`, false);
  }

  let afterGithubId = 0;
  if (request.cursor !== undefined && request.cursor !== null) {
    const decoded = decodeCursor(request.cursor);
    if (!decoded || decoded.c !== snapshot.community.id) {
      return errorResponse(400, 'INVALID_CURSOR', 'Cursor is malformed or belongs to another community', false);
    }
    if (decoded.s !== snapshot.snapshotId || decoded.g !== snapshot.coverage.syncGeneration) {
      return errorResponse(
        409,
        'SNAPSHOT_EXPIRED',
        'Snapshot generation changed; restart pagination from the first page',
        true,
      );
    }
    afterGithubId = decoded.afterGithubId;
  }

  const remaining = snapshot.people.filter((person) => person.githubId > afterGithubId);
  const pagePeople = remaining.slice(0, pageSize);
  const hasMore = remaining.length > pageSize;
  const lastPerson = pagePeople[pagePeople.length - 1];
  const nextCursor =
    hasMore && lastPerson
      ? encodeCursor({
          v: 1,
          s: snapshot.snapshotId,
          c: snapshot.community.id,
          g: snapshot.coverage.syncGeneration,
          afterGithubId: lastPerson.githubId,
        })
      : null;

  const body = parseVenueProjectionPageV1({
    schemaVersion: VENUE_PROJECTION_SCHEMA_VERSION,
    community: snapshot.community,
    repositories: snapshot.repositories,
    coverage: snapshot.coverage,
    people: pagePeople,
    pagination: {
      snapshotId: snapshot.snapshotId,
      pageSize,
      totalPeople: snapshot.people.length,
      hasMore,
      nextCursor,
    },
  });

  return { status: 200, body };
}
