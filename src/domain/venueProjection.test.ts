import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assertNoPrivateFields,
  parseVenueProjectionError,
  parseVenueProjectionPageV1,
  toVenueV1,
  type VenueProjectionPageV1,
} from '../contracts/venueProjection.ts';
import { parseVenueV1 } from '../contracts/venue.ts';
import {
  buildVenueProjectionSnapshot,
  handleVenueProjectionRequest,
  readVenueProjectionPage,
  VenueProjectionRequestError,
  type VenueProjectionSnapshot,
  type VenueProjectionSnapshotInput,
} from './venueProjection.ts';
import fixture from '../../docs/fixtures/venue-projection-v1.json';

// Fictional test-only secret; production upstream supplies its own via env.
const SECRET = 'fixture-cursor-secret-0123456789';
const ROTATED_SECRET = 'fixture-rotated-secret-9876543210';

function people(count: number, startId = 940000): VenueProjectionSnapshotInput['people'] {
  return Array.from({ length: count }, (_, index) => ({
    githubId: startId + index,
    handle: `fixture-person-${index}`,
    communityCommitCount: index * 3,
    eligible: true,
  }));
}

function snapshotInput(
  overrides: Partial<VenueProjectionSnapshotInput> = {},
): VenueProjectionSnapshotInput {
  return {
    community: { id: 9101, name: 'Fixture Harbor' },
    repositories: [{ id: 9201, slug: 'fixture-org/harbor', visibility: 'public' }],
    people: people(10),
    coverage: {
      state: 'complete',
      lastSyncedAt: '2026-12-20T00:00:00.000Z',
      syncGeneration: 4,
      reasons: [],
      excluded: { bots: 1, aiAgents: 0, unlinked: 2 },
    },
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<VenueProjectionSnapshotInput> = {}): VenueProjectionSnapshot {
  return buildVenueProjectionSnapshot(snapshotInput(overrides));
}

function firstCursor(snapshot: VenueProjectionSnapshot, limit = 3): string {
  const page = readVenueProjectionPage(snapshot, { limit, secret: SECRET });
  if (!page.pagination.nextCursor) throw new Error('expected a next cursor');
  return page.pagination.nextCursor;
}

function decodePayload(cursor: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(cursor.split('.')[1], 'base64url').toString('utf8'));
}

/** Craft a correctly signed cursor, as only the secret holder could. */
function craftSignedCursor(payload: Record<string, unknown>, secret = SECRET): string {
  const segment = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(`venue-projection-cursor-v1.${segment}`)
    .digest('base64url');
  return `vp1.${segment}.${signature}`;
}

function expectRequestError(run: () => unknown, status: number, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(VenueProjectionRequestError);
    const requestError = error as VenueProjectionRequestError;
    expect(requestError.status).toBe(status);
    expect(requestError.code).toBe(code);
    return;
  }
  throw new Error(`expected ${status} ${code}, but the call succeeded`);
}

/** Deterministic PRNG so property failures reproduce from the seed alone. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('fixture scenarios (docs/fixtures/venue-projection-v1.json)', () => {
  it('has the acceptance scenarios and every one projects onto VenueV1', () => {
    expect(fixture.policyVersion).toBe('attribution-policy-v1');
    expect(fixture.scenarios.map((scenario) => scenario.name)).toEqual([
      'shared-repository-overlap-deduplicated',
      'bot-unlinked-and-ai-agent-excluded',
      'empty-community-no-repositories',
      'complete-scan-zero-people-is-a-real-zero',
      'partial-sync-null-not-zero',
      'stale-sync-null-counts',
      'provider-error-no-people-claim',
      'ten-linked-repositories-at-the-cap',
    ]);
    for (const scenario of fixture.scenarios) {
      const snapshot = buildVenueProjectionSnapshot(
        scenario.input as VenueProjectionSnapshotInput,
      );
      const page = readVenueProjectionPage(snapshot, { limit: 200, secret: SECRET });
      expect(page.coverage.state, scenario.name).toBe(scenario.expected.state);
      expect(page.coverage.policyVersion).toBe('attribution-policy-v1');
      expect(page.pagination.totalPeople, scenario.name).toBe(scenario.expected.totalPeople);
      expect(page.people.map((person) => person.githubId), scenario.name).toEqual(
        scenario.expected.peopleIds,
      );
      if (scenario.expected.counts === 'numbers') {
        expect(page.people.every((person) => typeof person.communityCommitCount === 'number')).toBe(true);
      }
      if (scenario.expected.counts === 'null') {
        expect(page.people.every((person) => person.communityCommitCount === null)).toBe(true);
      }
      expect(parseVenueProjectionPageV1(page)).toEqual(page);
      expect(toVenueV1(page).people.map((person) => person.githubId)).toEqual(
        scenario.expected.peopleIds,
      );
    }
  });
});

describe('snapshot builder invariants', () => {
  it('sorts people and repositories, collapses identical duplicates, drops ineligible rows', () => {
    const rows = people(5).reverse();
    const snapshot = makeSnapshot({
      repositories: [
        { id: 9202, slug: 'fixture-org/b', visibility: 'public' },
        { id: 9201, slug: 'fixture-org/a', visibility: 'public' },
      ],
      people: [...rows, { ...rows[0] }, { githubId: 949999, handle: 'fixture-bot', communityCommitCount: 5, eligible: false }],
    });
    expect(snapshot.people.map((person) => person.githubId)).toEqual(
      [...snapshot.people.map((person) => person.githubId)].sort((a, b) => a - b),
    );
    expect(snapshot.repositories.map((repository) => repository.id)).toEqual([9201, 9202]);
    expect(snapshot.totalPeople).toBe(5);
    expect(snapshot.people.every((person) => person.eligible)).toBe(true);
  });

  it('rejects conflicting duplicate aggregates instead of summing overlaps', () => {
    const rows = people(2);
    expect(() => makeSnapshot({ people: [...rows, { ...rows[0], communityCommitCount: 99 }] })).toThrow(
      /Conflicting community aggregate/,
    );
  });

  it('fails closed on a private repository and on more than 10 repositories', () => {
    expect(() =>
      makeSnapshot({ repositories: [{ id: 9201, slug: 'fixture-org/secret', visibility: 'private' }] }),
    ).toThrow(/not public/);
    const eleven = Array.from({ length: 11 }, (_, index) => ({
      id: 9201 + index,
      slug: `fixture-org/repo-${index}`,
      visibility: 'public' as const,
    }));
    expect(() => makeSnapshot({ repositories: eleven })).toThrow();
  });

  it('rejects inconsistent coverage claims', () => {
    expect(() =>
      makeSnapshot({ repositories: [], coverage: { state: 'complete', lastSyncedAt: '2026-12-20T00:00:00.000Z', syncGeneration: 1, reasons: [] } }),
    ).toThrow(/at least one linked repository/);
    expect(() =>
      makeSnapshot({ coverage: { state: 'partial', lastSyncedAt: null, syncGeneration: 1, reasons: [] } }),
    ).toThrow(/name at least one reason/);
    expect(() =>
      makeSnapshot({ coverage: { state: 'stale', lastSyncedAt: null, syncGeneration: 1, reasons: ['stale:9201:72h'] } }),
    ).toThrow(/requires lastSyncedAt/);
  });

  it('nullifies counts under incomplete coverage even if the caller forgot', () => {
    const snapshot = makeSnapshot({
      coverage: { state: 'partial', lastSyncedAt: null, syncGeneration: 5, reasons: ['provider-rate-limited:9201'] },
    });
    expect(snapshot.people.every((person) => person.communityCommitCount === null)).toBe(true);
    expect(snapshot.coverage.complete).toBe(false);
  });

  it('builds and pages a large community beyond the wire validation budget', () => {
    const snapshot = makeSnapshot({ people: people(5000) });
    expect(snapshot.totalPeople).toBe(5000);
    const first = readVenueProjectionPage(snapshot, { limit: 200, secret: SECRET });
    const second = readVenueProjectionPage(snapshot, {
      limit: 200,
      cursor: first.pagination.nextCursor,
      secret: SECRET,
    });
    expect(second.people[0].githubId).toBe(snapshot.people[200].githubId);
  });

  it('rejects a null count under complete coverage in builder and wire contract', () => {
    const rows = people(2);
    rows[0] = { ...rows[0], communityCommitCount: null };
    expect(() => makeSnapshot({ people: rows })).toThrow(/numeric count/);
    const page = readVenueProjectionPage(makeSnapshot(), { limit: 3, secret: SECRET });
    const mutated = JSON.parse(JSON.stringify(page)) as Record<string, never>;
    (mutated.people as Record<string, unknown>[])[0].communityCommitCount = null;
    expect(() => parseVenueProjectionPageV1(mutated)).toThrow(/numeric count/);
  });

  it('is immutable and isolated from later input mutation', () => {
    const input = snapshotInput();
    const snapshot = buildVenueProjectionSnapshot(input);
    input.people[0].communityCommitCount = 999999;
    input.community.name = 'Mutated';
    expect(snapshot.people[0].communityCommitCount).toBe(0);
    expect(snapshot.community.name).toBe('Fixture Harbor');
    expect(() => (snapshot.people as unknown[]).push({})).toThrow(TypeError);
  });
});

describe('privacy allowlist: private fields cannot cross the wire', () => {
  const page = (): VenueProjectionPageV1 =>
    readVenueProjectionPage(makeSnapshot(), { limit: 3, secret: SECRET });
  const clone = (value: unknown) => JSON.parse(JSON.stringify(value)) as Record<string, never>;

  it.each([
    ['top-level wallet', (p: Record<string, never>) => ({ ...p, creatorWallet: '0xfixture' })],
    ['nested person wallet', (p: Record<string, never>) => ({ ...p, people: [{ ...(p.people as object[])[0], profile: { walletAddress: '0xfixture' } }] })],
    ['coverage access token', (p: Record<string, never>) => ({ ...p, coverage: { ...(p.coverage as object), debug: { access_token: 'fixture-token' } } })],
    ['repository owner email', (p: Record<string, never>) => ({ ...p, repositories: [{ ...(p.repositories as object[])[0], ownerEmail: 'fixture@example.invalid' }] })],
    ['pagination session token', (p: Record<string, never>) => ({ ...p, pagination: { ...(p.pagination as object), sessionToken: 'fixture' } })],
    ['private affiliation', (p: Record<string, never>) => ({ ...p, people: [{ ...(p.people as object[])[0], privateAffiliations: ['fixture'] }] })],
    ['prototype pollution key', (p: Record<string, never>) => ({ ...p, ...JSON.parse('{"__proto__":{"polluted":true}}') })],
  ])('rejects %s without echoing the value', (_name, mutate) => {
    const payload = mutate(clone(page()));
    let message = '';
    try {
      parseVenueProjectionPageV1(payload);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/Private field/);
    expect(message).not.toContain('0xfixture');
    expect(message).not.toContain('fixture-token');
    expect(message).not.toContain('fixture@example.invalid');
  });

  it('rejects benign-but-unlisted fields too (allowlist, not denylist)', () => {
    const payload = clone(page());
    (payload.people as Record<string, unknown>[])[0].avatarUrl = 'https://example.invalid/a.png';
    expect(() => parseVenueProjectionPageV1(payload)).toThrow();
  });

  it('never echoes payload values in schema errors', () => {
    const page = readVenueProjectionPage(makeSnapshot(), { limit: 3, secret: SECRET });
    const mutated = JSON.parse(JSON.stringify(page)) as Record<string, never>;
    (mutated.people as Record<string, unknown>[])[0].handle = 'leak-me@example.invalid';
    (mutated.coverage as Record<string, unknown>).policyVersion = 'leak-me-value';
    let message = '';
    try {
      parseVenueProjectionPageV1(mutated);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Invalid venue projection page');
    expect(message).not.toContain('leak-me@example.invalid');
    expect(message).not.toContain('leak-me-value');
  });

  it('rejects private fields in snapshot input before building', () => {
    const input = { ...snapshotInput(), people: [{ ...people(1)[0], wallet: '0xfixture' }] };
    expect(() => buildVenueProjectionSnapshot(input as never)).toThrow(/Private field/);
  });

  it('bounds validation work against hostile payloads', () => {
    let deep: unknown = { leaf: true };
    for (let i = 0; i < 20; i += 1) deep = { nested: deep };
    expect(() => assertNoPrivateFields(deep)).toThrow(/nested too deeply/);
    expect(() => assertNoPrivateFields(Array.from({ length: 20_000 }, () => 1))).toThrow(
      /size budget/,
    );
  });

  it('rejects wire pages that break coverage, ordering, or pagination invariants', () => {
    const valid = page();
    const partialWithCounts = clone(valid);
    (partialWithCounts.coverage as Record<string, unknown>).state = 'partial';
    (partialWithCounts.coverage as Record<string, unknown>).complete = false;
    (partialWithCounts.coverage as Record<string, unknown>).reasons = ['provider-rate-limited:9201'];
    expect(() => parseVenueProjectionPageV1(partialWithCounts)).toThrow(/definitive commit counts/);

    const unsorted = clone(valid);
    (unsorted.people as unknown[]).reverse();
    expect(() => parseVenueProjectionPageV1(unsorted)).toThrow(/sorted by githubId/);

    const lyingPagination = clone(valid);
    (lyingPagination.pagination as Record<string, unknown>).hasMore = false;
    expect(() => parseVenueProjectionPageV1(lyingPagination)).toThrow(/hasMore/);

    const wrongPolicy = clone(valid);
    (wrongPolicy.coverage as Record<string, unknown>).policyVersion = 'attribution-policy-v0';
    expect(() => parseVenueProjectionPageV1(wrongPolicy)).toThrow();

    const privateRepo = clone(valid);
    (privateRepo.repositories as Record<string, unknown>[])[0].visibility = 'private';
    expect(() => parseVenueProjectionPageV1(privateRepo)).toThrow();
  });
});

describe('cursor integrity: adversarial conformance', () => {
  it('issues a deterministic cursor whose signature is standard HMAC-SHA256', () => {
    const snapshot = makeSnapshot();
    const cursor = firstCursor(snapshot);
    expect(firstCursor(snapshot)).toBe(cursor);
    expect(cursor.length).toBeLessThanOrEqual(512);
    const [prefix, payloadSegment, signatureSegment] = cursor.split('.');
    expect(prefix).toBe('vp1');
    expect(decodePayload(cursor)).toMatchObject({ v: 1, c: 9101, g: 4, o: 3 });
    const expected = createHmac('sha256', SECRET)
      .update(`venue-projection-cursor-v1.${payloadSegment}`)
      .digest('base64url');
    expect(signatureSegment).toBe(expected);
  });

  it('matches node:crypto HMAC across secret lengths, including padding boundaries', () => {
    const snapshot = makeSnapshot();
    for (const length of [16, 32, 55, 56, 63, 64, 65, 100, 128, 256]) {
      const secret = 's'.repeat(length);
      const page = readVenueProjectionPage(snapshot, { limit: 3, secret });
      const cursor = page.pagination.nextCursor as string;
      const [, payloadSegment, signatureSegment] = cursor.split('.');
      expect(signatureSegment, `secret length ${length}`).toBe(
        createHmac('sha256', secret)
          .update(`venue-projection-cursor-v1.${payloadSegment}`)
          .digest('base64url'),
      );
      // And the issued cursor verifies on the next page.
      expect(readVenueProjectionPage(snapshot, { limit: 3, cursor, secret }).people).toHaveLength(3);
    }
  });

  it('rejects a forged offset (payload edited, signature kept)', () => {
    const snapshot = makeSnapshot();
    const cursor = firstCursor(snapshot);
    const [, , signature] = cursor.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...decodePayload(cursor), o: 9 }),
      'utf8',
    ).toString('base64url');
    expectRequestError(
      () => readVenueProjectionPage(snapshot, { cursor: `vp1.${forgedPayload}.${signature}`, secret: SECRET }),
      400,
      'INVALID_CURSOR',
    );
  });

  it('rejects bit-flips in payload and signature', () => {
    const snapshot = makeSnapshot();
    const cursor = firstCursor(snapshot);
    const flip = (segment: string) =>
      (segment[0] === 'A' ? 'B' : 'A') + segment.slice(1);
    const [prefix, payload, signature] = cursor.split('.');
    expectRequestError(
      () => readVenueProjectionPage(snapshot, { cursor: `${prefix}.${flip(payload)}.${signature}`, secret: SECRET }),
      400,
      'INVALID_CURSOR',
    );
    expectRequestError(
      () => readVenueProjectionPage(snapshot, { cursor: `${prefix}.${payload}.${flip(signature)}`, secret: SECRET }),
      400,
      'INVALID_CURSOR',
    );
  });

  it('rejects cross-community replay of a validly signed cursor', () => {
    const cursor = firstCursor(makeSnapshot());
    const otherCommunity = makeSnapshot({ community: { id: 9102, name: 'Fixture Other' } });
    expectRequestError(
      () => readVenueProjectionPage(otherCommunity, { cursor, secret: SECRET }),
      400,
      'INVALID_CURSOR',
    );
  });

  it('rejects verification under the wrong secret and supports rotation', () => {
    const snapshot = makeSnapshot();
    const cursor = firstCursor(snapshot);
    expectRequestError(
      () => readVenueProjectionPage(snapshot, { cursor, secret: ROTATED_SECRET }),
      400,
      'INVALID_CURSOR',
    );
    // During rotation the previous secret still verifies in-flight walks...
    const page = readVenueProjectionPage(snapshot, {
      limit: 3,
      cursor,
      secret: { current: ROTATED_SECRET, previous: [SECRET] },
    });
    expect(page.people).toHaveLength(3);
    // ...while new cursors are signed with the current secret only.
    const next = page.pagination.nextCursor as string;
    const [, payloadSegment, signatureSegment] = next.split('.');
    expect(signatureSegment).toBe(
      createHmac('sha256', ROTATED_SECRET)
        .update(`venue-projection-cursor-v1.${payloadSegment}`)
        .digest('base64url'),
    );
  });

  it('expires cursors with 409 when the generation advances mid-walk', () => {
    const cursor = firstCursor(makeSnapshot());
    const advanced = makeSnapshot({
      coverage: { state: 'complete', lastSyncedAt: '2026-12-21T00:00:00.000Z', syncGeneration: 5, reasons: [] },
    });
    expectRequestError(
      () => readVenueProjectionPage(advanced, { cursor, secret: SECRET }),
      409,
      'SNAPSHOT_EXPIRED',
    );
  });

  it('expires cursors with 409 when a generation is reused with different content', () => {
    const cursor = firstCursor(makeSnapshot());
    const changed = people(10);
    changed[0] = { ...changed[0], communityCommitCount: 12345 };
    expectRequestError(
      () => readVenueProjectionPage(makeSnapshot({ people: changed }), { cursor, secret: SECRET }),
      409,
      'SNAPSHOT_EXPIRED',
    );
  });

  it('rejects giant and malformed cursors before decoding', () => {
    const snapshot = makeSnapshot();
    const malformed = [
      '',
      'vp1',
      'vp1..',
      'vp2.abc.def',
      'A'.repeat(100_000),
      `vp1.${'A'.repeat(600)}.abc`,
      `${firstCursor(snapshot)}.extra`,
      `${firstCursor(snapshot)}=`,
      'vp1.AB.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', // non-canonical base64url
      'vp1.!!!.abc',
    ];
    for (const cursor of malformed) {
      expectRequestError(
        () => readVenueProjectionPage(snapshot, { cursor, secret: SECRET }),
        400,
        'INVALID_CURSOR',
      );
    }
  });

  it('rejects correctly signed but semantically impossible payloads', () => {
    const snapshot = makeSnapshot();
    const valid = decodePayload(firstCursor(snapshot));
    const impossible = [
      { ...valid, extra: 1 },
      { ...valid, o: -1 },
      { ...valid, o: 2.5 },
      { ...valid, o: 10 }, // at the end: issuer never emits this
      { ...valid, o: 11 }, // past the end
      { ...valid, c: 9102 }, // signed for another community
      { ...valid, v: 2 },
      { ...valid, d: 'not-hex' },
    ];
    for (const payload of impossible) {
      expectRequestError(
        () => readVenueProjectionPage(snapshot, { cursor: craftSignedCursor(payload), secret: SECRET }),
        400,
        'INVALID_CURSOR',
      );
    }
    // A signed cursor bound to a different snapshot digest is a 409 restart.
    expectRequestError(
      () =>
        readVenueProjectionPage(snapshot, {
          cursor: craftSignedCursor({ ...valid, d: '0'.repeat(32) }),
          secret: SECRET,
        }),
      409,
      'SNAPSHOT_EXPIRED',
    );
  });

  it('expires cursors when any snapshot content changes under a reused generation', () => {
    const partial = {
      state: 'partial' as const,
      lastSyncedAt: null,
      syncGeneration: 4,
      reasons: ['provider-rate-limited:9201'],
    };
    const cursor = firstCursor(makeSnapshot({ coverage: partial }));
    const changedReason = makeSnapshot({
      coverage: { ...partial, reasons: ['repository-not-public:9201'] },
    });
    expectRequestError(
      () => readVenueProjectionPage(changedReason, { cursor, secret: SECRET }),
      409,
      'SNAPSHOT_EXPIRED',
    );
  });

  it('allows changing limit mid-walk and replaying a page idempotently', () => {
    const snapshot = makeSnapshot({ people: people(10) });
    const seen: number[] = [];
    let cursor: string | null = null;
    for (const limit of [3, 4, 2, 50]) {
      const page = readVenueProjectionPage(snapshot, { limit, cursor, secret: SECRET });
      seen.push(...page.people.map((person) => person.githubId));
      cursor = page.pagination.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual(snapshot.people.map((person) => person.githubId));
    const replayA = readVenueProjectionPage(snapshot, { limit: 3, secret: SECRET });
    const replayB = readVenueProjectionPage(snapshot, { limit: 3, secret: SECRET });
    expect(replayB).toEqual(replayA);
  });
});

describe('pagination property fuzz (seeded, deterministic)', () => {
  it('union of pages equals the snapshot exactly once, counts never drift (300 snapshots)', () => {
    const random = mulberry32(0x10077);
    let pagesWalked = 0;
    for (let iteration = 0; iteration < 300; iteration += 1) {
      const total = Math.floor(random() * 261);
      const partial = random() < 0.3;
      const rows = people(total, 950000 + iteration * 1000).map((person) => ({
        ...person,
        communityCommitCount: Math.floor(random() * 2000),
        eligible: random() > 0.1,
      }));
      // Shuffle input order; the snapshot must still sort deterministically.
      for (let i = rows.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [rows[i], rows[j]] = [rows[j], rows[i]];
      }
      const snapshot = makeSnapshot({
        people: rows,
        coverage: partial
          ? { state: 'partial', lastSyncedAt: null, syncGeneration: iteration, reasons: ['provider-rate-limited:9201'] }
          : { state: 'complete', lastSyncedAt: '2026-12-20T00:00:00.000Z', syncGeneration: iteration, reasons: [] },
      });

      const seen: VenueProjectionPageV1['people'] = [];
      let cursor: string | null = null;
      let guard = 0;
      do {
        const limit = 1 + Math.floor(random() * 200);
        const page = readVenueProjectionPage(snapshot, { limit, cursor, secret: SECRET });
        pagesWalked += 1;
        guard += 1;
        expect(guard).toBeLessThan(1000);
        expect(page.pagination.totalPeople).toBe(snapshot.totalPeople);
        expect(page.coverage).toEqual(snapshot.coverage);
        expect(page.people.length).toBeLessThanOrEqual(limit);
        if (page.pagination.hasMore) expect(page.people.length).toBe(limit);
        seen.push(...page.people);
        cursor = page.pagination.nextCursor;
      } while (cursor !== null);

      expect(seen.map((person) => person.githubId)).toEqual(
        snapshot.people.map((person) => person.githubId),
      );
      expect(new Set(seen.map((person) => person.githubId)).size).toBe(seen.length);
      expect(seen.map((person) => person.communityCommitCount)).toEqual(
        snapshot.people.map((person) => person.communityCommitCount),
      );
      for (let i = 1; i < seen.length; i += 1) {
        expect(seen[i].githubId).toBeGreaterThan(seen[i - 1].githubId);
      }
    }
    expect(pagesWalked).toBeGreaterThan(300);
  });

  it('assembled pages bridge onto parseVenueV1 unchanged', () => {
    const snapshot = makeSnapshot({ people: people(25) });
    const assembled: VenueProjectionPageV1['people'] = [];
    let cursor: string | null = null;
    let firstPage: VenueProjectionPageV1 | null = null;
    do {
      const page = readVenueProjectionPage(snapshot, { limit: 10, cursor, secret: SECRET });
      firstPage ??= page;
      assembled.push(...page.people);
      cursor = page.pagination.nextCursor;
    } while (cursor !== null);
    const venue = parseVenueV1({
      schemaVersion: 1,
      community: firstPage.community,
      coverage: {
        complete: firstPage.coverage.complete,
        lastSyncedAt: firstPage.coverage.lastSyncedAt,
        policyVersion: firstPage.coverage.policyVersion,
      },
      people: assembled,
    });
    expect(venue.people).toHaveLength(25);
    expect(venue.coverage.policyVersion).toBe('attribution-policy-v1');
  });
});

describe('HTTP semantics of the proposed read path', () => {
  const snapshot = makeSnapshot();
  const lookup = (id: number) => (id === 9101 ? snapshot : id === 9102 ? null : undefined);
  const handle = (request: Parameters<typeof handleVenueProjectionRequest>[1]) =>
    handleVenueProjectionRequest(lookup, request, { secret: SECRET });

  it('returns 200 with ETag/cache headers and 304 on If-None-Match', () => {
    const response = handle({ communityId: 9101, limit: 3 });
    expect(response.status).toBe(200);
    if (response.status !== 200) throw new Error('unreachable');
    expect(response.headers['cache-control']).toContain('must-revalidate');
    const etag = response.headers.etag;
    expect(etag).toMatch(/^"vp1-[0-9a-f]{32}"$/);
    expect(handle({ communityId: '9101', limit: '3', ifNoneMatch: etag }).status).toBe(304);
    expect(handle({ communityId: 9101, limit: 3, ifNoneMatch: `W/${etag}` }).status).toBe(304);
    expect(handle({ communityId: 9101, limit: 3, ifNoneMatch: '*' }).status).toBe(304);
    expect(handle({ communityId: 9101, limit: 3, ifNoneMatch: '"vp1-other"' }).status).toBe(200);
    expect(handle({ communityId: 9101, limit: 4 }).headers.etag).not.toBe(etag);
  });

  it('distinguishes 404 unknown, 503 unavailable, and 200 coverage-error', () => {
    const notFound = handle({ communityId: 9999 });
    expect(notFound.status).toBe(404);
    if (notFound.status === 404) {
      expect(parseVenueProjectionError(notFound.body).error).toMatchObject({
        code: 'COMMUNITY_NOT_FOUND',
        retryable: false,
      });
      expect(notFound.headers['cache-control']).toBe('no-store');
    }
    const unavailable = handle({ communityId: 9102 });
    expect(unavailable.status).toBe(503);
    if (unavailable.status === 503) {
      expect(unavailable.body.error).toMatchObject({ code: 'PROJECTION_UNAVAILABLE', retryable: true });
    }
    const errorSnapshot = makeSnapshot({
      coverage: { state: 'error', lastSyncedAt: null, syncGeneration: 9, reasons: ['provider-error:9201'] },
    });
    const errorState = handleVenueProjectionRequest(() => errorSnapshot, { communityId: 9101 }, { secret: SECRET });
    expect(errorState.status).toBe(200);
    if (errorState.status === 200) {
      expect(errorState.body.coverage.state).toBe('error');
      expect(errorState.body.people).toEqual([]);
    }
  });

  it('maps cursor failures to 400/409 with retryable semantics', () => {
    const cursor = firstCursor(snapshot);
    const tampered = handle({ communityId: 9101, cursor: `${cursor}x` });
    expect(tampered.status).toBe(400);
    if (tampered.status === 400) {
      expect(tampered.body.error).toMatchObject({ code: 'INVALID_CURSOR', retryable: false });
    }
    const advanced = makeSnapshot({
      coverage: { state: 'complete', lastSyncedAt: '2026-12-21T00:00:00.000Z', syncGeneration: 5, reasons: [] },
    });
    const expired = handleVenueProjectionRequest(() => advanced, { communityId: 9101, cursor }, { secret: SECRET });
    expect(expired.status).toBe(409);
    if (expired.status === 409) {
      expect(expired.body.error).toMatchObject({ code: 'SNAPSHOT_EXPIRED', retryable: true });
    }
  });

  it.each([0, -1, 201, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0', '201', ' 10', '10 ', '+10', '1e2', '0x10', '010', '9'.repeat(100), true, {}, []])(
    'rejects limit abuse %j with 400',
    (limit) => {
      const response = handle({ communityId: 9101, limit });
      expect(response.status).toBe(400);
      if (response.status === 400) expect(response.body.error.code).toBe('INVALID_QUERY');
    },
  );

  it.each([1, 200, '1', '200', undefined])('accepts limit %j', (limit) => {
    expect(handle({ communityId: 9101, limit }).status).toBe(200);
  });

  it.each([0, -1, 1.5, 'abc', '01', '', null, 2 ** 60, {}, []])(
    'rejects communityId abuse %j with 400',
    (communityId) => {
      expect(handle({ communityId }).status).toBe(400);
    },
  );

  it('rejects a non-string cursor and masks lookup/secret failures as generic 503', () => {
    expect(handle({ communityId: 9101, cursor: 42 }).status).toBe(400);
    const lookupThrows = handleVenueProjectionRequest(
      () => {
        throw new Error('database password is hunter2');
      },
      { communityId: 9101 },
      { secret: SECRET },
    );
    expect(lookupThrows.status).toBe(503);
    if (lookupThrows.status === 503) {
      expect(lookupThrows.body.error.message).not.toContain('hunter2');
    }
    const badSecret = handleVenueProjectionRequest(lookup, { communityId: 9101 }, { secret: 'short' });
    expect(badSecret.status).toBe(503);
  });
});
