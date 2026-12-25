import { z } from 'zod';
import { parseVenueV1, type VenueV1 } from './venue.ts';

/**
 * Proposed paginated public community venue projection (issue #4).
 *
 * This is a *proposed* contract, not an existing DevLoot endpoint. It is the
 * read-side companion of `attribution-policy-v1` (issue #3): the policy
 * decides who counts and when a count must be `null`; this contract decides
 * what may cross the public wire and how a large community is paged without
 * counts drifting between pages.
 *
 * Privacy model: allowlist, fail closed. Every object is a strict Zod object,
 * so an unknown key at any depth rejects the whole page instead of being
 * silently stripped or forwarded. On top of that, `parseVenueProjectionPageV1`
 * runs a bounded deep scan that rejects private-field names (wallet, token,
 * email, secret, ...) and prototype-pollution keys before schema parsing, and
 * its errors name the offending *path* only — never the value — so a rejected
 * payload cannot leak through logs or error responses.
 */

export const VENUE_PROJECTION_SCHEMA_VERSION = 1;
export const VENUE_PROJECTION_POLICY_VERSION = 'attribution-policy-v1';
/** DevLoot caps a community at 10 linked repositories (see docs/contracts.md). */
export const MAX_LINKED_REPOSITORIES = 10;
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;
/**
 * Hard cap on cursor length, enforced before any decoding. A legitimate
 * cursor is ~150 characters; anything near this cap is abuse, not pagination.
 */
export const MAX_CURSOR_LENGTH = 512;

const safePositiveInt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const safeNonnegativeInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** Coverage states, identical to attribution-policy-v1 (issue #3). */
export const projectionCoverageStateSchema = z.enum([
  'complete',
  'partial',
  'stale',
  'error',
  'empty',
]);
export type ProjectionCoverageState = z.infer<typeof projectionCoverageStateSchema>;

/**
 * Machine-readable coverage reason, e.g. `repository-not-public:21`,
 * `provider-rate-limited:22`, `stale:21:72h`, `no-linked-repositories`.
 * The charset deliberately excludes whitespace and free text so a reason can
 * never smuggle a handle, email, or provider error message onto the wire.
 */
export const coverageReasonSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)*$/);

/**
 * Excluded-identity accounting from attribution-policy-v1: counts only, never
 * identities. Publishing the counts makes a policy flip (e.g. crediting AI
 * agents later) measurable without exposing who was excluded.
 */
export const excludedCountsSchema = z.strictObject({
  bots: safeNonnegativeInt,
  aiAgents: safeNonnegativeInt,
  unlinked: safeNonnegativeInt,
});
export type ExcludedCounts = z.infer<typeof excludedCountsSchema>;

export const projectionCoverageSchema = z.strictObject({
  state: projectionCoverageStateSchema,
  /** True exactly when `state === 'complete'`; kept for VenueV1 compatibility. */
  complete: z.boolean(),
  /** Oldest last-complete-sync across linked repositories, or null if none. */
  lastSyncedAt: z.iso.datetime().nullable(),
  policyVersion: z.literal(VENUE_PROJECTION_POLICY_VERSION),
  /**
   * Monotonic snapshot generation. A cursor is bound to one generation; when
   * a sync advances it, in-flight pagination fails with 409 instead of
   * stitching counts from two snapshots.
   */
  syncGeneration: safeNonnegativeInt,
  reasons: z.array(coverageReasonSchema).max(64),
  excluded: excludedCountsSchema,
});
export type ProjectionCoverage = z.infer<typeof projectionCoverageSchema>;

/** GitHub login shape; also keeps fictional fixture handles honest. */
export const projectionHandleSchema = z
  .string()
  .min(1)
  .max(39)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/);

export const projectionPersonSchema = z.strictObject({
  githubId: safePositiveInt,
  handle: projectionHandleSchema,
  /**
   * Unique attributed commits in this community, deduplicated upstream by
   * attribution-policy-v1. `null` whenever coverage is not complete — null
   * is "unknown", never zero. Zero only after a complete scan.
   */
  communityCommitCount: safeNonnegativeInt.nullable(),
  /**
   * Retained for VenueV1 compatibility. The public projection only carries
   * eligible people, so this is always true on the wire; ineligible
   * identities are accounted in `coverage.excluded`, not listed.
   */
  eligible: z.literal(true),
});
export type ProjectionPerson = z.infer<typeof projectionPersonSchema>;

/** `owner/name` slug of a linked repository. Fictional in fixtures. */
export const projectionRepositorySlugSchema = z
  .string()
  .min(3)
  .max(140)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/(?!\.+$)[A-Za-z0-9._-]+$/);

export const projectionRepositorySchema = z.strictObject({
  id: safePositiveInt,
  slug: projectionRepositorySlugSchema,
  /** Public-only visibility is part of the wire contract, not a UI filter. */
  visibility: z.literal('public'),
});
export type ProjectionRepository = z.infer<typeof projectionRepositorySchema>;

export const projectionPaginationSchema = z.strictObject({
  /** Page size actually applied (1..200), echoed so clients can verify it. */
  limit: z.number().int().min(1).max(MAX_PAGE_LIMIT),
  /** Eligible people in the whole snapshot; identical on every page. */
  totalPeople: safeNonnegativeInt,
  hasMore: z.boolean(),
  /**
   * Opaque, tamper-evident snapshot cursor (see
   * src/domain/venueProjection.ts). Null exactly when `hasMore` is false.
   */
  nextCursor: z.string().min(1).max(MAX_CURSOR_LENGTH).nullable(),
});
export type ProjectionPagination = z.infer<typeof projectionPaginationSchema>;

export const venueProjectionPageV1Schema = z
  .strictObject({
    schemaVersion: z.literal(VENUE_PROJECTION_SCHEMA_VERSION),
    community: z.strictObject({
      id: safePositiveInt,
      name: z.string().min(1).max(200),
    }),
    coverage: projectionCoverageSchema,
    repositories: z.array(projectionRepositorySchema).max(MAX_LINKED_REPOSITORIES),
    /** Sorted by githubId ascending — the one stable pagination order. */
    people: z.array(projectionPersonSchema).max(MAX_PAGE_LIMIT),
    pagination: projectionPaginationSchema,
  })
  .superRefine((page, ctx) => {
    const fail = (message: string, path: Array<string | number>) =>
      ctx.addIssue({ code: 'custom', message, path });
    const { coverage, pagination } = page;

    if (coverage.complete !== (coverage.state === 'complete')) {
      fail('coverage.complete must be true exactly when state is "complete"', ['coverage']);
    }
    if (coverage.state === 'complete' && coverage.reasons.length > 0) {
      fail('complete coverage carries no degradation reasons', ['coverage', 'reasons']);
    }
    if (coverage.state !== 'complete' && coverage.reasons.length === 0) {
      fail('incomplete coverage must name at least one reason', ['coverage', 'reasons']);
    }
    if (
      (coverage.state === 'complete' || coverage.state === 'stale') &&
      coverage.lastSyncedAt === null
    ) {
      fail(`${coverage.state} coverage requires lastSyncedAt`, ['coverage', 'lastSyncedAt']);
    }
    if (coverage.state === 'empty') {
      if (page.repositories.length > 0) fail('empty state means no linked repositories', ['repositories']);
      if (coverage.lastSyncedAt !== null) fail('empty state has no sync timestamp', ['coverage', 'lastSyncedAt']);
    } else if (page.repositories.length === 0) {
      fail('a non-empty coverage state requires at least one linked repository', ['repositories']);
    }
    // Error and empty make no people claim at all (attribution-policy-v1).
    if (coverage.state === 'error' || coverage.state === 'empty') {
      if (page.people.length > 0) fail(`${coverage.state} coverage must not list people`, ['people']);
      if (pagination.totalPeople !== 0) fail(`${coverage.state} coverage must report totalPeople 0`, ['pagination', 'totalPeople']);
    }
    // Null is not zero: incomplete coverage cannot carry definitive counts.
    if (!coverage.complete && page.people.some((person) => person.communityCommitCount !== null)) {
      fail('incomplete coverage cannot carry definitive commit counts', ['people']);
    }
    if (coverage.complete && page.people.some((person) => person.communityCommitCount === null)) {
      fail('complete coverage must carry a numeric count for every person', ['people']);
    }

    const repositoryIds = new Set<number>();
    for (const [index, repository] of page.repositories.entries()) {
      if (repositoryIds.has(repository.id)) fail('duplicate repository id', ['repositories', index, 'id']);
      repositoryIds.add(repository.id);
      if (index > 0 && repository.id <= page.repositories[index - 1].id) {
        fail('repositories must be sorted by id ascending', ['repositories', index, 'id']);
      }
    }

    for (const [index, person] of page.people.entries()) {
      if (index > 0 && person.githubId <= page.people[index - 1].githubId) {
        fail('people must be unique and sorted by githubId ascending', ['people', index, 'githubId']);
      }
    }

    if (page.people.length > pagination.limit) {
      fail('page carries more people than its limit', ['people']);
    }
    if (pagination.totalPeople < page.people.length) {
      fail('totalPeople is smaller than this page', ['pagination', 'totalPeople']);
    }
    if (pagination.hasMore !== (pagination.nextCursor !== null)) {
      fail('hasMore must be true exactly when nextCursor is non-null', ['pagination']);
    }
    if (pagination.hasMore && page.people.length !== pagination.limit) {
      fail('a page with hasMore must be full', ['people']);
    }
    if (pagination.hasMore && pagination.totalPeople <= page.people.length) {
      fail('hasMore requires people beyond this page', ['pagination', 'totalPeople']);
    }
  });

export type VenueProjectionPageV1 = z.infer<typeof venueProjectionPageV1Schema>;

/** Error codes for the proposed read path. Messages stay generic on purpose. */
export const projectionErrorCodeSchema = z.enum([
  'INVALID_QUERY',
  'INVALID_CURSOR',
  'COMMUNITY_NOT_FOUND',
  'SNAPSHOT_EXPIRED',
  'PROJECTION_UNAVAILABLE',
]);
export type ProjectionErrorCode = z.infer<typeof projectionErrorCodeSchema>;

export const venueProjectionErrorSchema = z.strictObject({
  error: z.strictObject({
    code: projectionErrorCodeSchema,
    message: z.string().min(1).max(200),
    /** True when restarting from the first page (or retrying later) can succeed. */
    retryable: z.boolean(),
  }),
});
export type VenueProjectionError = z.infer<typeof venueProjectionErrorSchema>;

/**
 * Private-field names that must never appear anywhere in a public payload,
 * compared after lowercasing and removing `_`/`-`. Substring rules catch
 * compounds like `creatorWallet`, `access_token`, or `contactEmail` even if a
 * future schema change accidentally widens an object.
 */
const PRIVATE_KEY_SUBSTRINGS = [
  'wallet',
  'token',
  'private',
  'password',
  'secret',
  'credential',
  'mnemonic',
  'seedphrase',
  'email',
  'authorization',
  'cookie',
  'apikey',
  'affiliation',
] as const;

const PRIVATE_KEYS_EXACT = new Set([
  'token',
  'private',
  'isprivate',
  'userid',
  'owneruserid',
  'creatoruserid',
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_SCAN_DEPTH = 12;
const MAX_SCAN_NODES = 10_000;

/**
 * Bounded deep scan for private-field names. Throws with the offending path
 * only (never the value). The node/depth budget runs before schema parsing so
 * a hostile payload cannot turn validation itself into the DoS.
 */
export function assertNoPrivateFields(
  value: unknown,
  options: { maxNodes?: number; maxDepth?: number } = {},
): void {
  const maxNodes = options.maxNodes ?? MAX_SCAN_NODES;
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;
  let nodes = 0;
  const visit = (node: unknown, path: string, depth: number): void => {
    nodes += 1;
    if (nodes > maxNodes) throw new Error('Projection payload exceeds the validation size budget');
    if (depth > maxDepth) throw new Error(`Projection payload is nested too deeply at ${path}`);
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        const normalized = key.toLowerCase().replace(/[_-]/g, '');
        if (
          PRIVATE_KEYS_EXACT.has(key) ||
          PRIVATE_KEYS_EXACT.has(normalized) ||
          PRIVATE_KEY_SUBSTRINGS.some((needle) => normalized.includes(needle))
        ) {
          throw new Error(`Private field is not allowed in a public projection at ${path}.${key}`);
        }
        visit(child, `${path}.${key}`, depth + 1);
      }
    }
  };
  visit(value, '$', 0);
}

/**
 * Re-throw schema failures as path + rule only. A validator error must never
 * echo payload values into logs, whatever the underlying library includes.
 */
export function sanitizedSchemaError(label: string, error: unknown): Error {
  if (error instanceof z.ZodError) {
    const details = error.issues
      .map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`)
      .join('; ');
    return new Error(`${label}: ${details}`);
  }
  return error instanceof Error ? error : new Error(label);
}

/** Parse and fully validate one proposed projection page. Throws on any defect. */
export function parseVenueProjectionPageV1(value: unknown): VenueProjectionPageV1 {
  assertNoPrivateFields(value);
  try {
    return venueProjectionPageV1Schema.parse(value);
  } catch (error) {
    throw sanitizedSchemaError('Invalid venue projection page', error);
  }
}

export function parseVenueProjectionError(value: unknown): VenueProjectionError {
  assertNoPrivateFields(value);
  try {
    return venueProjectionErrorSchema.parse(value);
  } catch (error) {
    throw sanitizedSchemaError('Invalid venue projection error', error);
  }
}

/**
 * Bridge to the existing proposed VenueV1: a single page (or pages assembled
 * by the caller) projects onto `parseVenueV1` unchanged, so adopting the
 * paginated contract does not break the venue contract already in the repo.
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
    people: page.people.map((person) => ({ ...person })),
  });
}
