import { z } from 'zod';
import { uniquePeople } from '../domain/community.ts';
import { parseVenueV1, type VenueV1 } from './venue.ts';

export const coverageStateSchema = z.enum([
  'complete',
  'partial',
  'stale',
  'empty',
  'unavailable',
]);

export type CoverageState = z.infer<typeof coverageStateSchema>;

export const projectedRepositoryV1 = z
  .object({
    id: z.number().int().positive(),
    fullName: z.string().min(1),
    visibility: z.literal('public'),
    syncComplete: z.boolean(),
    lastSyncedAt: z.iso.datetime().nullable(),
  })
  .strict();

export const projectedPersonV1 = z
  .object({
    githubId: z.number().int().positive(),
    handle: z.string().min(1),
    communityCommitCount: z.number().int().nonnegative().nullable(),
    eligible: z.boolean(),
  })
  .strict();

export const venueProjectionPageV1 = z
  .object({
    schemaVersion: z.literal(1),
    snapshotId: z.string().min(1),
    community: z
      .object({
        id: z.number().int().positive(),
        name: z.string().min(1),
      })
      .strict(),
    repositories: z.array(projectedRepositoryV1),
    coverage: z
      .object({
        state: coverageStateSchema,
        complete: z.boolean(),
        lastSyncedAt: z.iso.datetime().nullable(),
        policyVersion: z.string().min(1),
      })
      .strict(),
    pagination: z
      .object({
        pageSize: z.number().int().positive(),
        cursor: z.string().nullable(),
        nextCursor: z.string().nullable(),
        totalPeople: z.number().int().nonnegative(),
      })
      .strict(),
    people: z.array(projectedPersonV1),
  })
  .strict();

export type VenueProjectionPageV1 = z.infer<typeof venueProjectionPageV1>;

export function parseVenueProjectionPageV1(value: unknown): VenueProjectionPageV1 {
  const page = venueProjectionPageV1.parse(value);
  uniquePeople(page.people);

  if (!page.coverage.complete && page.people.some((p) => p.communityCommitCount !== null)) {
    throw new Error('Incomplete or stale projection cannot carry definitive commit counts');
  }
  if (page.coverage.state === 'complete' && !page.coverage.complete) {
    throw new Error('coverage.state=complete requires coverage.complete=true');
  }
  if (
    (page.coverage.state === 'partial' ||
      page.coverage.state === 'stale' ||
      page.coverage.state === 'unavailable') &&
    page.coverage.complete
  ) {
    throw new Error(`coverage.state=${page.coverage.state} requires coverage.complete=false`);
  }
  return page;
}

export function projectionPageToVenueV1(page: VenueProjectionPageV1): VenueV1 {
  return parseVenueV1({
    schemaVersion: page.schemaVersion,
    community: page.community,
    coverage: {
      complete: page.coverage.complete,
      lastSyncedAt: page.coverage.lastSyncedAt,
      policyVersion: page.coverage.policyVersion,
    },
    people: page.people,
  });
}
