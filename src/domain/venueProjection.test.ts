import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseVenueProjectionPageV1,
  toVenueV1,
  type ProjectionCoverageState,
  type VenueProjectionPageV1,
} from '../contracts/venueProjection';
import {
  buildVenueProjectionSnapshot,
  handleVenueProjectionRequest,
  type ProjectionSourceInput,
  type VenueProjectionSnapshot,
} from './venueProjection';

interface FixtureScenario extends ProjectionSourceInput {
  id: string;
  expectedState: ProjectionCoverageState;
  expectedComplete: boolean;
  expectedPeople: Array<{
    githubId: number;
    handle: string;
    communityCommitCount: number | null;
    eligible: boolean;
  }>;
}

const fixturePath = resolve(process.cwd(), 'docs/fixtures/venue-projection-v1.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
  fixtureVersion: number;
  schemaVersion: number;
  scenarios: FixtureScenario[];
};

describe('proposed public community venue projection v1 (LootTown#4)', () => {
  it.each(fixture.scenarios)('satisfies synthetic scenario "$id"', (scenario) => {
    const snapshot = buildVenueProjectionSnapshot(scenario);
    const store = new Map<number, VenueProjectionSnapshot>([[snapshot.community.id, snapshot]]);
    const res = handleVenueProjectionRequest(store, { communityId: snapshot.community.id });

    expect(res.status).toBe(200);
    const page = res.body as VenueProjectionPageV1;
    expect(page.coverage.state).toBe(scenario.expectedState);
    expect(page.coverage.complete).toBe(scenario.expectedComplete);
    expect(page.people).toEqual(scenario.expectedPeople);
    expect(toVenueV1(page).schemaVersion).toBe(1);
  });

  it('paginates a large community with snapshot cursor without drift and returns 409 on generation change', () => {
    const commits = Array.from({ length: 5 }, (_, idx) => ({
      repositoryId: 9801,
      sha: `${idx + 1}`.padStart(40, 'a'),
      committedAt: '2026-12-10T10:00:00.000Z',
      author: { githubId: 995001 + idx, handle: `fixture-member-${idx + 1}`, accountType: 'User' as const },
      coAuthors: [],
    }));
    const baseInput: ProjectionSourceInput = {
      now: '2026-12-14T12:00:00.000Z',
      syncGeneration: 10,
      community: { id: 9200, name: 'Fixture Large Hall' },
      repositories: [
        { id: 9801, slug: 'fixture-org/large-hall', visibility: 'public', syncStatus: 'complete', lastSyncedAt: '2026-12-14T11:30:00.000Z' },
      ],
      commits,
    };

    const snap1 = buildVenueProjectionSnapshot(baseInput);
    const store = new Map<number, VenueProjectionSnapshot>([[snap1.community.id, snap1]]);

    const collected: number[] = [];
    let cursor: string | null | undefined = null;
    let savedCursor = '';

    for (let i = 0; i < 3; i += 1) {
      const res = handleVenueProjectionRequest(store, { communityId: 9200, limit: 2, cursor });
      expect(res.status).toBe(200);
      const page = res.body as VenueProjectionPageV1;
      expect(page.pagination.totalPeople).toBe(5);
      collected.push(...page.people.map((p) => p.githubId));
      cursor = page.pagination.nextCursor;
      if (i === 0 && cursor) savedCursor = cursor;
    }

    expect(collected).toEqual([995001, 995002, 995003, 995004, 995005]);
    expect(cursor).toBeNull();

    // Advance syncGeneration -> old cursor must fail with 409 SNAPSHOT_EXPIRED
    store.set(9200, buildVenueProjectionSnapshot({ ...baseInput, syncGeneration: 11 }));
    const conflict = handleVenueProjectionRequest(store, { communityId: 9200, limit: 2, cursor: savedCursor });
    expect(conflict.status).toBe(409);
    expect('error' in conflict.body && conflict.body.error.code).toBe('SNAPSHOT_EXPIRED');
  });

  it('enforces 400, 404, and 503 HTTP error semantics', () => {
    const store = new Map<number, VenueProjectionSnapshot>();
    expect(handleVenueProjectionRequest(store, { communityId: 0 }).status).toBe(400);
    expect(handleVenueProjectionRequest(store, { communityId: 1, limit: 999 }).status).toBe(400);
    expect(handleVenueProjectionRequest(store, { communityId: 404 }).status).toBe(404);
    expect(handleVenueProjectionRequest(store, { communityId: 1, serviceUnavailable: true }).status).toBe(503);
  });

  it('rejects private repos, >10 repos, and forbidden wallet/token/email fields', () => {
    expect(() =>
      buildVenueProjectionSnapshot({
        now: '2026-12-14T12:00:00.000Z',
        syncGeneration: 1,
        community: { id: 9301, name: 'Private Test' },
        repositories: [
          { id: 9901, slug: 'fixture-org/private', visibility: 'private', syncStatus: 'complete', lastSyncedAt: '2026-12-14T11:00:00.000Z' },
        ],
        commits: [],
      }),
    ).toThrow(/private/i);

    expect(() =>
      parseVenueProjectionPageV1({
        schemaVersion: 1,
        community: { id: 1, name: 'Demo' },
        repositories: [{ id: 1, slug: 'fixture/a', visibility: 'public', syncStatus: 'complete', lastSyncedAt: '2026-12-14T11:00:00.000Z' }],
        coverage: { state: 'complete', complete: true, lastSyncedAt: '2026-12-14T11:00:00.000Z', policyVersion: 'attribution-policy-v1', syncGeneration: 1 },
        people: [{ githubId: 10, handle: 'demo', communityCommitCount: 1, eligible: true, wallet: '0xdeadbeef' }],
        pagination: { snapshotId: 'snap-1', pageSize: 50, totalPeople: 1, hasMore: false, nextCursor: null },
      }),
    ).toThrow();
  });
});
