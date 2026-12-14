import { z } from 'zod';
import { parseVenueV1, type VenueV1 } from './venue.ts';

// Proposed versioned public community venue projection contract (LootTown#4).
// Not an existing deployed DevLoot HTTP endpoint.
export const VENUE_PROJECTION_SCHEMA_VERSION = 1;
export const MAX_PROJECTION_REPOSITORIES = 10;
export const DEFAULT_PROJECTION_PAGE_SIZE = 50;
export const MAX_PROJECTION_PAGE_SIZE = 200;

export const projectionCoverageStateSchema = z.enum([
  'complete',
  'partial',
  'stale',
  'error',
  'empty',
]);

export type ProjectionCoverageState = z.infer<typeof projectionCoverageStateSchema>;

export const projectionRepositorySchema = z
  .object({
    id: z.number().int().positive(),
    slug: z.string().min(1),
    visibility: z.literal('public'),
    syncStatus: z.enum(['complete', 'partial', 'error']),
    lastSyncedAt: z.iso.datetime().nullable(),
  })
  .strict();

export const projectionPersonSchema = z
  .object({
    githubId: z.number().int().positive(),
    handle: z.string().min(1),
    communityCommitCount: z.number().int().nonnegative().nullable(),
    eligible: z.boolean(),
  })
  .strict();

export const projectionPaginationSchema = z
  .object({
    snapshotId: z.string().min(1),
    pageSize: z.number().int().min(1).max(MAX_PROJECTION_PAGE_SIZE),
    totalPeople: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).nullable(),
  })
  .strict();

export const venueProjectionPageV1Schema = z
  .object({
    schemaVersion: z.literal(VENUE_PROJECTION_SCHEMA_VERSION),
    community: z
      .object({
        id: z.number().int().positive(),
        name: z.string().min(1),
      })
      .strict(),
    repositories: z.array(projectionRepositorySchema).max(MAX_PROJECTION_REPOSITORIES),
    coverage: z
      .object({
        state: projectionCoverageStateSchema,
        complete: z.boolean(),
        lastSyncedAt: z.iso.datetime().nullable(),
        policyVersion: z.string().min(1),
        syncGeneration: z.number().int().nonnegative(),
      })
      .strict(),
    people: z.array(projectionPersonSchema),
    pagination: projectionPaginationSchema,
  })
  .strict();

export const venueProjectionErrorSchema = z
  .object({
    schemaVersion: z.literal(VENUE_PROJECTION_SCHEMA_VERSION),
    error: z
      .object({
        code: z.enum([
          'INVALID_QUERY',
          'INVALID_CURSOR',
          'COMMUNITY_NOT_FOUND',
          'SNAPSHOT_EXPIRED',
          'PROJECTION_UNAVAILABLE',
        ]),
        message: z.string().min(1),
        retryable: z.boolean(),
      })
      .strict(),
  })
  .strict();

export type ProjectionRepository = z.infer<typeof projectionRepositorySchema>;
export type ProjectionPerson = z.infer<typeof projectionPersonSchema>;
export type VenueProjectionPageV1 = z.infer<typeof venueProjectionPageV1Schema>;
export type VenueProjectionErrorV1 = z.infer<typeof venueProjectionErrorSchema>;

export function parseVenueProjectionPageV1(value: unknown): VenueProjectionPageV1 {
  const page = venueProjectionPageV1Schema.parse(value);

  const seenRepoIds = new Set<number>();
  for (const repo of page.repositories) {
    if (seenRepoIds.has(repo.id)) {
      throw new Error(`Duplicate repository ID ${repo.id} in venue projection`);
    }
    seenRepoIds.add(repo.id);
  }

  const seenGithubIds = new Set<number>();
  for (const person of page.people) {
    if (seenGithubIds.has(person.githubId)) {
      throw new Error(`Duplicate GitHub ID ${person.githubId} in venue projection page`);
    }
    seenGithubIds.add(person.githubId);
  }

  if (page.coverage.complete && page.coverage.state !== 'complete') {
    throw new Error('coverage.complete=true requires coverage.state="complete"');
  }
  if (!page.coverage.complete && page.coverage.state === 'complete') {
    throw new Error('coverage.state="complete" requires coverage.complete=true');
  }
  if (!page.coverage.complete && page.people.some((person) => person.communityCommitCount !== null)) {
    throw new Error('Incomplete coverage cannot carry definitive commit counts');
  }
  if (page.repositories.length === 0 && page.coverage.complete) {
    throw new Error('Empty repository set cannot claim complete coverage');
  }
  if (page.pagination.hasMore && page.pagination.nextCursor === null) {
    throw new Error('pagination.hasMore=true requires a non-null nextCursor');
  }
  if (!page.pagination.hasMore && page.pagination.nextCursor !== null) {
    throw new Error('pagination.hasMore=false must have nextCursor=null');
  }

  return page;
}

/**
 * Converts a full (or single-page) projection into the core `VenueV1` shape
 * validated by `parseVenueV1`.
 */
export function toVenueV1(page: VenueProjectionPageV1): VenueV1 {
  return parseVenueV1({
    schemaVersion: 1,
    community: page.community,
    coverage: {
      complete: page.coverage.complete,
      lastSyncedAt: page.coverage.lastSyncedAt,
      policyVersion: page.coverage.policyVersion,
    },
    people: page.people,
  });
}
