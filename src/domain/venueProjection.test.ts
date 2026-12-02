import { describe, expect, it } from 'vitest';
import {
  parseVenueProjectionPageV1,
  projectionPageToVenueV1,
} from '../contracts/venueProjection.ts';
import {
  buildCommunityVenueProjection,
  httpStatusForProjectionState,
  readVenueProjectionPage,
  type UpstreamCommitRecord,
  type UpstreamProjectRepository,
} from './venueProjection.ts';

const NOW = '2026-12-02T12:00:00Z';
const FRESH_SYNC = '2026-12-02T11:30:00Z';
const STALE_SYNC = '2026-11-28T00:00:00Z';

describe('venueProjection v1', () => {
  it('deduplicates shared commits across repos, excludes bots/unlinked/private repos, converts to VenueV1', () => {
    const repos: UpstreamProjectRepository[] = [
      { id: 10, fullName: 'org/core', visibility: 'public', syncComplete: true, lastSyncedAt: FRESH_SYNC },
      { id: 11, fullName: 'org/sdk', visibility: 'public', syncComplete: true, lastSyncedAt: FRESH_SYNC },
      { id: 12, fullName: 'org/secret', visibility: 'private', syncComplete: true, lastSyncedAt: FRESH_SYNC },
    ];
    const commits: UpstreamCommitRecord[] = [
      { repositoryId: 10, sha: 'AAA111', authorGithubId: 1, authorHandle: 'alice' },
      { repositoryId: 11, sha: 'aaa111', authorGithubId: 1, authorHandle: 'alice' },
      { repositoryId: 11, sha: 'bbb222', authorGithubId: 1, authorHandle: 'alice' },
      { repositoryId: 12, sha: 'ccc333', authorGithubId: 1, authorHandle: 'alice' },
      { repositoryId: 10, sha: 'ddd444', authorGithubId: 99, authorHandle: 'dependabot[bot]', isBot: true },
      { repositoryId: 10, sha: 'eee555', authorGithubId: null, authorHandle: null },
      { repositoryId: 10, sha: 'fff666', authorGithubId: 2, authorHandle: 'bob' },
    ];

    const snap = buildCommunityVenueProjection({
      community: { id: 7, name: 'DevLoot' },
      repositories: repos,
      commits,
      snapshotId: 'snap-1',
      nowIso: NOW,
    });

    const page = readVenueProjectionPage(snap, { pageSize: 10 });
    expect(httpStatusForProjectionState(page.coverage.state)).toBe(200);
    expect(page.coverage.state).toBe('complete');
    expect(page.coverage.complete).toBe(true);
    expect(page.repositories).toHaveLength(2);
    expect(page.people.map((p) => [p.githubId, p.handle, p.communityCommitCount])).toEqual([
      [1, 'alice', 2],
      [2, 'bob', 1],
    ]);

    const venue = projectionPageToVenueV1(page);
    expect(venue.people).toHaveLength(2);
  });

  it('distinguishes empty, partial, stale, and unavailable states with nullable counts', () => {
    const emptySnap = buildCommunityVenueProjection({
      community: { id: 8, name: 'EmptyTown' },
      repositories: [],
      commits: [],
      snapshotId: 'snap-empty',
      nowIso: NOW,
    });
    expect(emptySnap.coverage.state).toBe('empty');
    expect(httpStatusForProjectionState(emptySnap.coverage.state)).toBe(200);
    expect(emptySnap.people).toHaveLength(0);

    const partialSnap = buildCommunityVenueProjection({
      community: { id: 9, name: 'PartialTown' },
      repositories: [
        { id: 1, fullName: 'org/a', visibility: 'public', syncComplete: true, lastSyncedAt: FRESH_SYNC },
        { id: 2, fullName: 'org/b', visibility: 'public', syncComplete: false, lastSyncedAt: null },
      ],
      commits: [{ repositoryId: 1, sha: 'abc', authorGithubId: 1, authorHandle: 'alice' }],
      snapshotId: 'snap-partial',
      nowIso: NOW,
    });
    expect(partialSnap.coverage.state).toBe('partial');
    expect(partialSnap.coverage.complete).toBe(false);
    expect(partialSnap.people[0].communityCommitCount).toBeNull();

    const staleSnap = buildCommunityVenueProjection({
      community: { id: 10, name: 'StaleTown' },
      repositories: [
        { id: 1, fullName: 'org/a', visibility: 'public', syncComplete: true, lastSyncedAt: STALE_SYNC },
      ],
      commits: [{ repositoryId: 1, sha: 'abc', authorGithubId: 1, authorHandle: 'alice' }],
      snapshotId: 'snap-stale',
      nowIso: NOW,
    });
    expect(staleSnap.coverage.state).toBe('stale');
    expect(staleSnap.coverage.complete).toBe(false);
    expect(staleSnap.people[0].communityCommitCount).toBeNull();

    const unavailableSnap = buildCommunityVenueProjection({
      community: { id: 11, name: 'DownTown' },
      repositories: [],
      commits: [],
      snapshotId: 'snap-down',
      nowIso: NOW,
      upstreamUnavailable: true,
    });
    expect(unavailableSnap.coverage.state).toBe('unavailable');
    expect(httpStatusForProjectionState(unavailableSnap.coverage.state)).toBe(503);
  });

  it('10 linked public repositories with snapshot cursor pagination prevents count drift', () => {
    const repos: UpstreamProjectRepository[] = Array.from({ length: 10 }, (_, i) => ({
      id: 100 + i,
      fullName: `org/repo-${i}`,
      visibility: 'public',
      syncComplete: true,
      lastSyncedAt: FRESH_SYNC,
    }));

    const commits: UpstreamCommitRecord[] = [];
    for (let user = 1; user <= 7; user++) {
      for (let r = 0; r < 10; r++) {
        commits.push({
          repositoryId: 100 + r,
          sha: r < 2 ? `shared-${user}` : `u${user}-r${r}`,
          authorGithubId: user,
          authorHandle: `dev${user}`,
        });
      }
    }

    const snap = buildCommunityVenueProjection({
      community: { id: 42, name: 'TenRepoOrg' },
      repositories: repos,
      commits,
      snapshotId: 'snap-10repos',
      nowIso: NOW,
    });

    const collected: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = readVenueProjectionPage(snap, { pageSize: 3, cursor });
      expect(page.repositories).toHaveLength(10);
      expect(page.pagination.totalPeople).toBe(7);
      for (const p of page.people) {
        expect(p.communityCommitCount).toBe(9);
        collected.push(p.githubId);
      }
      cursor = page.pagination.nextCursor;
      pages += 1;
    } while (cursor !== null);

    expect(pages).toBe(3);
    expect(collected).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(() => readVenueProjectionPage(snap, { pageSize: 3, cursor: 'snap-other:3' })).toThrow(
      /409 Conflict/,
    );
  });

  it('strict schema rejects private fields, access tokens, and wallet-as-identity fields', () => {
    expect(() =>
      parseVenueProjectionPageV1({
        schemaVersion: 1,
        snapshotId: 'snap-x',
        community: { id: 1, name: 'X' },
        repositories: [],
        coverage: { state: 'empty', complete: true, lastSyncedAt: null, policyVersion: 'attribution-policy-v1' },
        pagination: { pageSize: 10, cursor: null, nextCursor: null, totalPeople: 1 },
        people: [
          {
            githubId: 1,
            handle: 'alice',
            communityCommitCount: 1,
            eligible: true,
            walletAddress: '0x1234',
          },
        ],
      }),
    ).toThrow();
  });
});
