import { z } from 'zod';
import {
  assertNoPrivateFields,
  coverageReasonSchema,
  DEFAULT_PAGE_LIMIT,
  excludedCountsSchema,
  MAX_CURSOR_LENGTH,
  MAX_LINKED_REPOSITORIES,
  MAX_PAGE_LIMIT,
  parseVenueProjectionPageV1,
  projectionCoverageStateSchema,
  projectionHandleSchema,
  projectionRepositorySlugSchema,
  sanitizedSchemaError,
  VENUE_PROJECTION_POLICY_VERSION,
  type ExcludedCounts,
  type ProjectionCoverage,
  type ProjectionErrorCode,
  type ProjectionPerson,
  type ProjectionRepository,
  type VenueProjectionError,
  type VenueProjectionPageV1,
} from '../contracts/venueProjection.ts';

/**
 * Reference projector for the proposed venue projection (issue #4).
 *
 * Pure and deterministic: no network, no clock, no randomness. The upstream
 * DevLoot service owns the database query, the sync generation, and the
 * cursor secret; this module owns the rules that must hold no matter who
 * implements the endpoint:
 *
 * 1. Snapshot pagination. A page walk is bound to one immutable snapshot
 *    (community + sync generation + content digest), so counts, ordering,
 *    and `totalPeople` cannot drift between pages. A generation advance
 *    mid-walk is an explicit 409, never a silently stitched result.
 * 2. Tamper-evident cursors. The cursor is HMAC-SHA256 signed with a
 *    server-side secret. Forging an offset, flipping a bit, or replaying a
 *    cursor against another community fails closed with 400. An unsigned
 *    base64/offset cursor (the obvious implementation) accepts all three.
 * 3. Privacy allowlist. Snapshot input is strict-parsed and deep-scanned for
 *    private-field names; if an upstream query ever selects a wallet, token,
 *    or email column, building the snapshot throws instead of leaking it.
 * 4. Null is not zero. Incomplete coverage nullifies every count here, at
 *    the last line of defense, even if the caller forgot.
 *
 * The HMAC/SHA-256 below is a small dependency-free implementation so the
 * same code runs in the browser scaffold, in tests, and in a NestJS upstream
 * without a Node-only import. It is verified byte-for-byte against
 * `node:crypto` in the test suite, including SHA-256 padding boundaries.
 * Upstream may substitute its platform HMAC; the wire format is the contract.
 */

export const CURSOR_PREFIX = 'vp1';
const CURSOR_SIGNING_CONTEXT = 'venue-projection-cursor-v1';
const MIN_SECRET_LENGTH = 16;
const MAX_SECRET_LENGTH = 256;
const MAX_PREVIOUS_SECRETS = 3;
/** Snapshot size ceiling: far above any venue, still bounded against abuse. */
const MAX_SNAPSHOT_PEOPLE = 250_000;

/** Secret for cursor signing; `previous` keeps in-flight walks alive across rotation. */
export type CursorSecret = string | { current: string; previous?: string[] };

export class VenueProjectionRequestError extends Error {
  readonly status: 400 | 404 | 409 | 503;
  readonly code: ProjectionErrorCode;
  readonly retryable: boolean;

  constructor(status: 400 | 404 | 409 | 503, code: ProjectionErrorCode, message: string, retryable: boolean) {
    super(message);
    this.name = 'VenueProjectionRequestError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const invalidCursor = () =>
  new VenueProjectionRequestError(
    400,
    'INVALID_CURSOR',
    'Cursor is invalid; restart pagination from the first page',
    false,
  );

// ---------------------------------------------------------------------------
// Snapshot input (server-internal, still strict: fail closed on private data)
// ---------------------------------------------------------------------------

const snapshotInputSchema = z.strictObject({
  community: z.strictObject({
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    name: z.string().min(1).max(200),
  }),
  repositories: z
    .array(
      z.strictObject({
        id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        slug: projectionRepositorySlugSchema,
        visibility: z.enum(['public', 'private']),
      }),
    )
    .max(MAX_LINKED_REPOSITORIES),
  people: z
    .array(
      z.strictObject({
        githubId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        handle: projectionHandleSchema,
        communityCommitCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
        eligible: z.boolean(),
      }),
    )
    .max(MAX_SNAPSHOT_PEOPLE),
  coverage: z.strictObject({
    state: projectionCoverageStateSchema,
    lastSyncedAt: z.iso.datetime().nullable(),
    syncGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    reasons: z.array(coverageReasonSchema).max(64),
    excluded: excludedCountsSchema.optional(),
  }),
});

export type VenueProjectionSnapshotInput = z.infer<typeof snapshotInputSchema>;

export interface VenueProjectionSnapshot {
  readonly community: Readonly<{ id: number; name: string }>;
  readonly coverage: Readonly<ProjectionCoverage>;
  readonly repositories: readonly Readonly<ProjectionRepository>[];
  /** Eligible people only, unique by githubId, sorted ascending. */
  readonly people: readonly Readonly<ProjectionPerson>[];
  readonly totalPeople: number;
  /**
   * Internal content digest (hex). Bound into every cursor so a reused
   * generation with different content still expires old cursors. Never sent
   * on the wire as-is.
   */
  readonly digest: string;
}

/**
 * Build one immutable snapshot from post-attribution aggregates.
 *
 * `people[].communityCommitCount` must already be the deduplicated community
 * aggregate from attribution-policy-v1 — this projector never sums per-repo
 * counts (overlapping forks/mirrors would double-count).
 */
export function buildVenueProjectionSnapshot(input: VenueProjectionSnapshotInput): VenueProjectionSnapshot {
  // The builder input is server-internal and may hold a whole large
  // community, so its scan budget scales with the snapshot ceiling; the
  // public wire page keeps the tight default budget.
  assertNoPrivateFields(input, { maxNodes: MAX_SNAPSHOT_PEOPLE * 6 });
  let parsed: VenueProjectionSnapshotInput;
  try {
    parsed = snapshotInputSchema.parse(input);
  } catch (error) {
    throw sanitizedSchemaError('Invalid venue projection snapshot input', error);
  }
  const { state } = parsed.coverage;

  if (state === 'empty' && parsed.repositories.length > 0) {
    throw new Error('empty coverage means no linked repositories');
  }
  if (state !== 'empty' && parsed.repositories.length === 0) {
    throw new Error('a non-empty coverage state requires at least one linked repository');
  }
  if (state === 'complete' && parsed.coverage.reasons.length > 0) {
    throw new Error('complete coverage carries no degradation reasons');
  }
  if (state !== 'complete' && parsed.coverage.reasons.length === 0) {
    throw new Error('incomplete coverage must name at least one reason');
  }
  if ((state === 'complete' || state === 'stale') && parsed.coverage.lastSyncedAt === null) {
    throw new Error(`${state} coverage requires lastSyncedAt`);
  }
  if (state === 'empty' && parsed.coverage.lastSyncedAt !== null) {
    throw new Error('empty coverage has no sync timestamp');
  }

  const repositories: ProjectionRepository[] = [];
  const repositoryIds = new Set<number>();
  for (const repository of parsed.repositories) {
    // A private repository in the input is an upstream query bug. Throwing
    // here means it can never be exposed, and never silently dropped either:
    // the caller must degrade coverage (repository-not-public:<id>) and
    // exclude it explicitly.
    if (repository.visibility !== 'public') {
      throw new Error(`Repository ${repository.id} is not public and cannot enter a public projection`);
    }
    if (repositoryIds.has(repository.id)) throw new Error(`Duplicate repository id ${repository.id}`);
    repositoryIds.add(repository.id);
    repositories.push({ id: repository.id, slug: repository.slug, visibility: 'public' });
  }
  repositories.sort((a, b) => a.id - b.id);

  // Collapse identical duplicate rows; conflicting aggregates are an upstream
  // bug and throw, mirroring uniquePeople in src/domain/community.ts.
  const byGithubId = new Map<number, (typeof parsed.people)[number]>();
  for (const person of parsed.people) {
    const prior = byGithubId.get(person.githubId);
    if (
      prior &&
      (prior.handle !== person.handle ||
        prior.communityCommitCount !== person.communityCommitCount ||
        prior.eligible !== person.eligible)
    ) {
      throw new Error(`Conflicting community aggregate for GitHub ID ${person.githubId}`);
    }
    if (!prior) byGithubId.set(person.githubId, person);
  }

  const complete = state === 'complete';
  if (
    complete &&
    [...byGithubId.values()].some((person) => person.eligible && person.communityCommitCount === null)
  ) {
    throw new Error('complete coverage must carry a numeric count for every eligible person');
  }
  // Error/empty make no people claim. Incomplete coverage nullifies counts.
  const people: ProjectionPerson[] =
    state === 'error' || state === 'empty'
      ? []
      : [...byGithubId.values()]
          .filter((person) => person.eligible)
          .sort((a, b) => a.githubId - b.githubId)
          .map((person) => ({
            githubId: person.githubId,
            handle: person.handle,
            communityCommitCount: complete ? person.communityCommitCount : null,
            eligible: true as const,
          }));

  const excluded: ExcludedCounts = parsed.coverage.excluded ?? { bots: 0, aiAgents: 0, unlinked: 0 };
  const coverage: ProjectionCoverage = {
    state,
    complete,
    lastSyncedAt: parsed.coverage.lastSyncedAt,
    policyVersion: VENUE_PROJECTION_POLICY_VERSION,
    syncGeneration: parsed.coverage.syncGeneration,
    reasons: [...parsed.coverage.reasons],
    excluded: { ...excluded },
  };

  // Bind the cursor to the full snapshot content, not just its identity:
  // any mid-walk change under a reused generation expires old cursors.
  const digest = sha256Hex(
    JSON.stringify({ community: parsed.community, coverage, repositories, people }),
  );

  return Object.freeze({
    community: Object.freeze({ ...parsed.community }),
    coverage: Object.freeze({ ...coverage, reasons: Object.freeze([...coverage.reasons]) as string[], excluded: Object.freeze({ ...excluded }) }),
    repositories: Object.freeze(repositories.map((repository) => Object.freeze(repository))),
    people: Object.freeze(people.map((person) => Object.freeze(person))),
    totalPeople: people.length,
    digest,
  });
}

// ---------------------------------------------------------------------------
// Cursor codec: vp1.<base64url(payload)>.<base64url(HMAC-SHA256)>
// payload = { v:1, c:communityId, g:syncGeneration, o:offset, d:digest16 }
// ---------------------------------------------------------------------------

interface CursorPayload {
  v: 1;
  c: number;
  g: number;
  o: number;
  d: string;
}

function normalizeSecrets(secret: CursorSecret): { current: string; all: string[] } {
  const current = typeof secret === 'string' ? secret : secret?.current;
  const previous = typeof secret === 'string' ? [] : (secret?.previous ?? []);
  if (!Array.isArray(previous) || previous.length > MAX_PREVIOUS_SECRETS) {
    throw new TypeError('Cursor secret configuration is invalid');
  }
  const all = [current, ...previous];
  for (const candidate of all) {
    if (
      typeof candidate !== 'string' ||
      candidate.length < MIN_SECRET_LENGTH ||
      candidate.length > MAX_SECRET_LENGTH
    ) {
      // Server misconfiguration, not a client error. The message deliberately
      // contains no secret material or length oracle beyond the documented rule.
      throw new TypeError('Cursor secret configuration is invalid');
    }
  }
  return { current: current as string, all: [...new Set(all as string[])] };
}

function encodeCursor(payload: CursorPayload, secret: string): string {
  const payloadSegment = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signature = hmacSha256(secret, `${CURSOR_SIGNING_CONTEXT}.${payloadSegment}`);
  return `${CURSOR_PREFIX}.${payloadSegment}.${base64UrlEncode(signature)}`;
}

function decodeAndVerifyCursor(cursor: unknown, secrets: string[]): CursorPayload {
  // Length cap first: reject abuse before allocating or decoding anything.
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) {
    throw invalidCursor();
  }
  const segments = cursor.split('.');
  if (segments.length !== 3 || segments[0] !== CURSOR_PREFIX) throw invalidCursor();
  const [, payloadSegment, signatureSegment] = segments;

  const payloadBytes = base64UrlDecodeStrict(payloadSegment);
  const signatureBytes = base64UrlDecodeStrict(signatureSegment);
  if (!payloadBytes || !signatureBytes || signatureBytes.length !== 32) throw invalidCursor();

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes));
  } catch {
    throw invalidCursor();
  }
  if (!isCursorPayload(payload)) throw invalidCursor();

  // Verify before trusting any field. Every failure above and below returns
  // the same generic 400 so the endpoint is not a forgery oracle.
  const signed = `${CURSOR_SIGNING_CONTEXT}.${payloadSegment}`;
  const verified = secrets.some((secret) => constantTimeEqual(hmacSha256(secret, signed), signatureBytes));
  if (!verified) throw invalidCursor();
  return payload;
}

function isCursorPayload(value: unknown): value is CursorPayload {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'c,d,g,o,v') return false;
  const payload = value as Record<string, unknown>;
  return (
    payload.v === 1 &&
    Number.isSafeInteger(payload.c) &&
    (payload.c as number) > 0 &&
    Number.isSafeInteger(payload.g) &&
    (payload.g as number) >= 0 &&
    Number.isSafeInteger(payload.o) &&
    (payload.o as number) >= 0 &&
    typeof payload.d === 'string' &&
    /^[0-9a-f]{32}$/.test(payload.d)
  );
}

// ---------------------------------------------------------------------------
// Page read + HTTP-shaped handler (transport-agnostic reference semantics)
// ---------------------------------------------------------------------------

export interface ReadVenueProjectionPageOptions {
  limit?: number;
  cursor?: string | null;
  secret: CursorSecret;
}

export function readVenueProjectionPage(
  snapshot: VenueProjectionSnapshot,
  options: ReadVenueProjectionPageOptions,
): VenueProjectionPageV1 {
  const secrets = normalizeSecrets(options.secret);
  const limit = options.limit ?? DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new VenueProjectionRequestError(
      400,
      'INVALID_QUERY',
      `limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`,
      false,
    );
  }

  let offset = 0;
  if (options.cursor !== undefined && options.cursor !== null) {
    const payload = decodeAndVerifyCursor(options.cursor, secrets.all);
    // A validly signed cursor for another community is still a 400 here:
    // cursors are not transferable, and the response must not confirm that
    // the other community exists.
    if (payload.c !== snapshot.community.id) throw invalidCursor();
    if (payload.g !== snapshot.coverage.syncGeneration || payload.d !== snapshot.digest.slice(0, 32)) {
      throw new VenueProjectionRequestError(
        409,
        'SNAPSHOT_EXPIRED',
        'Snapshot changed during pagination; restart from the first page',
        true,
      );
    }
    // Our issuer never emits an offset at/past the end; a signed one means
    // the snapshot shrank under the same generation, which is a defect the
    // client cannot fix by retrying the same cursor.
    if (payload.o > snapshot.totalPeople || (payload.o === snapshot.totalPeople && snapshot.totalPeople > 0)) {
      throw invalidCursor();
    }
    offset = payload.o;
  }

  const people = snapshot.people.slice(offset, offset + limit).map((person) => ({ ...person }));
  const hasMore = offset + people.length < snapshot.totalPeople;
  const page: VenueProjectionPageV1 = {
    schemaVersion: 1,
    community: { ...snapshot.community },
    coverage: {
      ...snapshot.coverage,
      reasons: [...snapshot.coverage.reasons],
      excluded: { ...snapshot.coverage.excluded },
    },
    repositories: snapshot.repositories.map((repository) => ({ ...repository })),
    people,
    pagination: {
      limit,
      totalPeople: snapshot.totalPeople,
      hasMore,
      nextCursor: hasMore
        ? encodeCursor(
            {
              v: 1,
              c: snapshot.community.id,
              g: snapshot.coverage.syncGeneration,
              o: offset + people.length,
              d: snapshot.digest.slice(0, 32),
            },
            secrets.current,
          )
        : null,
    },
  };
  // Last line of defense: the projector's own output must pass the strict
  // public contract (including the private-field scan) before it can leave.
  return parseVenueProjectionPageV1(page);
}

/** Strong ETag for one page; changes exactly when the page content changes. */
export function venueProjectionETag(page: VenueProjectionPageV1): string {
  const { limit, totalPeople, hasMore } = page.pagination;
  const canonical = { ...page, pagination: { limit, totalPeople, hasMore } };
  return `"vp1-${sha256Hex(JSON.stringify(canonical)).slice(0, 32)}"`;
}

export type VenueProjectionResponse =
  | { status: 200; headers: Record<string, string>; body: VenueProjectionPageV1 }
  | { status: 304; headers: Record<string, string>; body: null }
  | { status: 400 | 404 | 409 | 503; headers: Record<string, string>; body: VenueProjectionError };

/**
 * Snapshot lookup supplied by upstream: a snapshot, `undefined` when the
 * community does not exist (404), or `null` when it exists but no projection
 * snapshot is available yet (503, retryable). Coverage state `error` is a
 * snapshot and returns 200 — distinguishable from both.
 */
export type VenueProjectionSnapshotLookup = (
  communityId: number,
) => VenueProjectionSnapshot | null | undefined;

export interface VenueProjectionRequest {
  communityId: unknown;
  limit?: unknown;
  cursor?: unknown;
  ifNoneMatch?: unknown;
}

function parseCommunityId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function parseLimit(value: unknown): number | null {
  if (value === undefined) return DEFAULT_PAGE_LIMIT;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 && value <= MAX_PAGE_LIMIT ? value : null;
  }
  // Query strings arrive as text. Accept only canonical decimal: no sign, no
  // whitespace, no exponent, no leading zeros, no thousand-digit DoS strings.
  if (typeof value === 'string' && /^(?:[1-9]\d{0,2})$/.test(value)) {
    const parsed = Number(value);
    return parsed <= MAX_PAGE_LIMIT ? parsed : null;
  }
  return null;
}

function errorResponse(error: VenueProjectionRequestError): VenueProjectionResponse {
  return {
    status: error.status,
    headers: { 'cache-control': 'no-store' },
    body: { error: { code: error.code, message: error.message, retryable: error.retryable } },
  };
}

/**
 * Reference HTTP semantics for the proposed read path. Transport-agnostic:
 * upstream wires its route, auth-free public read, and rate limiting around
 * this; status/code/retryable behavior is pinned here and in the tests.
 */
export function handleVenueProjectionRequest(
  lookup: VenueProjectionSnapshotLookup,
  request: VenueProjectionRequest,
  options: { secret: CursorSecret },
): VenueProjectionResponse {
  try {
    normalizeSecrets(options.secret);
  } catch {
    return errorResponse(
      new VenueProjectionRequestError(503, 'PROJECTION_UNAVAILABLE', 'Projection is temporarily unavailable', true),
    );
  }

  const communityId = parseCommunityId(request.communityId);
  if (communityId === null) {
    return errorResponse(
      new VenueProjectionRequestError(400, 'INVALID_QUERY', 'communityId must be a positive integer', false),
    );
  }
  const limit = parseLimit(request.limit);
  if (limit === null) {
    return errorResponse(
      new VenueProjectionRequestError(
        400,
        'INVALID_QUERY',
        `limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`,
        false,
      ),
    );
  }
  if (request.cursor !== undefined && request.cursor !== null && typeof request.cursor !== 'string') {
    return errorResponse(invalidCursor());
  }

  let snapshot: VenueProjectionSnapshot | null | undefined;
  try {
    snapshot = lookup(communityId);
  } catch {
    return errorResponse(
      new VenueProjectionRequestError(503, 'PROJECTION_UNAVAILABLE', 'Projection is temporarily unavailable', true),
    );
  }
  if (snapshot === undefined) {
    return errorResponse(
      new VenueProjectionRequestError(404, 'COMMUNITY_NOT_FOUND', 'Community not found', false),
    );
  }
  if (snapshot === null) {
    return errorResponse(
      new VenueProjectionRequestError(503, 'PROJECTION_UNAVAILABLE', 'Projection is temporarily unavailable', true),
    );
  }

  try {
    const page = readVenueProjectionPage(snapshot, {
      limit,
      cursor: (request.cursor as string | null | undefined) ?? null,
      secret: options.secret,
    });
    const etag = venueProjectionETag(page);
    const headers = { etag, 'cache-control': 'public, max-age=0, must-revalidate' };
    if (typeof request.ifNoneMatch === 'string' && ifNoneMatchMatches(request.ifNoneMatch, etag)) {
      return { status: 304, headers, body: null };
    }
    return { status: 200, headers, body: page };
  } catch (error) {
    if (error instanceof VenueProjectionRequestError) return errorResponse(error);
    // Internal defects surface as a generic retryable 503, never as a stack
    // trace or a half-built page.
    return errorResponse(
      new VenueProjectionRequestError(503, 'PROJECTION_UNAVAILABLE', 'Projection is temporarily unavailable', true),
    );
  }
}

function ifNoneMatchMatches(header: string, etag: string): boolean {
  return header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === '*' || candidate === etag);
}

// ---------------------------------------------------------------------------
// Dependency-free SHA-256 / HMAC-SHA256 / base64url (verified vs node:crypto)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(bytes: Uint8Array): Uint8Array {
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6) >>> 0;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 2 ** 32));

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;
  for (let block = 0; block < paddedLength; block += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  const digestView = new DataView(digest.buffer);
  state.forEach((word, index) => digestView.setUint32(index * 4, word));
  return digest;
}

function sha256Hex(text: string): string {
  return [...sha256(new TextEncoder().encode(text))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function hmacSha256(secret: string, message: string): Uint8Array {
  const encoder = new TextEncoder();
  let key: Uint8Array = encoder.encode(secret);
  if (key.length > 64) key = sha256(key);
  const inner = new Uint8Array(64 + encoder.encode(message).length);
  const outerPad = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    const byte = i < key.length ? key[i] : 0;
    inner[i] = byte ^ 0x36;
    outerPad[i] = byte ^ 0x5c;
  }
  inner.set(encoder.encode(message), 64);
  const innerHash = sha256(inner);
  const outer = new Uint8Array(64 + innerHash.length);
  outer.set(outerPad);
  outer.set(innerHash, 64);
  return sha256(outer);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64UrlEncode(bytes: Uint8Array): string {
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const chunk = bytes.subarray(i, i + 3);
    const value = (chunk[0] << 16) | ((chunk[1] ?? 0) << 8) | (chunk[2] ?? 0);
    output += BASE64URL_ALPHABET[(value >> 18) & 63];
    output += BASE64URL_ALPHABET[(value >> 12) & 63];
    if (chunk.length > 1) output += BASE64URL_ALPHABET[(value >> 6) & 63];
    if (chunk.length > 2) output += BASE64URL_ALPHABET[value & 63];
  }
  return output;
}

/**
 * Strict base64url: unpadded, canonical alphabet, and re-encoding the decoded
 * bytes must reproduce the segment exactly (rejects alternate encodings of
 * the same bytes, e.g. non-zero trailing bits).
 */
function base64UrlDecodeStrict(segment: string): Uint8Array | null {
  if (segment.length === 0 || segment.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const character of segment) {
    accumulator = (accumulator << 6) | BASE64URL_ALPHABET.indexOf(character);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
    }
  }
  const decoded = new Uint8Array(bytes);
  return base64UrlEncode(decoded) === segment ? decoded : null;
}
