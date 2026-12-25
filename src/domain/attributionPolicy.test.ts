import { describe, expect, it } from 'vitest';
import { parseVenueV1 } from '../contracts/venue.ts';
import {
  evaluateAttribution,
  GHOST_GITHUB_ID,
  type AttributionInput,
  type CommitEvidence,
  type RepositoryEvidence,
} from './attributionPolicy.ts';

const NOW = '2026-12-25T12:00:00.000Z';
const FRESH = '2026-12-25T06:00:00.000Z';

const repo = (repositoryId: number, over: Partial<RepositoryEvidence> = {}): RepositoryEvidence => ({
  repositoryId,
  visibility: 'public',
  syncState: 'complete',
  lastCompleteSyncAt: FRESH,
  ...over,
});

const commit = (sha: string, repositoryId: number, over: Partial<CommitEvidence> = {}): CommitEvidence => ({
  sha,
  repositoryId,
  authorId: 1001,
  authorHandle: 'sample-person',
  ...over,
});

const input = (over: Partial<AttributionInput> = {}): AttributionInput => ({
  communityId: 7,
  repositories: [repo(21), repo(22)],
  commits: [],
  now: NOW,
  ...over,
});

/** Every evaluator result must be projectable onto the proposed VenueV1. */
function expectVenueCompatible(result: ReturnType<typeof evaluateAttribution>) {
  const venue = parseVenueV1({
    schemaVersion: 1,
    community: { id: result.communityId, name: 'Sample Collective' },
    coverage: {
      complete: result.coverage.complete,
      lastSyncedAt: result.coverage.lastSyncedAt,
      policyVersion: result.policyVersion,
    },
    people: result.people.map(({ githubId, handle, communityCommitCount, eligible }) => ({
      githubId,
      handle,
      communityCommitCount,
      eligible,
    })),
  });
  expect(venue.people).toHaveLength(result.people.length);
}

describe('attribution-policy-v1 acceptance criteria', () => {
  it('shared contributor + overlapping SHA across two repos = one identity, one counted SHA', () => {
    const result = evaluateAttribution(
      input({
        commits: [
          commit('aaa', 21),
          commit('aaa', 22), // same SHA via linked fork/mirror
          commit('bbb', 22),
        ],
      }),
    );
    expect(result.coverage.state).toBe('complete');
    expect(result.people).toEqual([
      expect.objectContaining({ githubId: 1001, communityCommitCount: 2, eligible: true }),
    ]);
    expectVenueCompatible(result);
  });

  it('counts resolved co-authors, tracks unresolved separately, hides nobody', () => {
    const result = evaluateAttribution(
      input({
        commits: [
          commit('aaa', 21, { coauthorIds: [1002, null] }),
          commit('bbb', 21, { authorId: null, authorHandle: undefined }),
        ],
      }),
    );
    expect(result.people.map((p) => [p.githubId, p.communityCommitCount])).toEqual([
      [1001, 1],
      [1002, 1],
    ]);
    expect(result.unresolved).toEqual({ commits: 2, attributions: 2 });
    expectVenueCompatible(result);
  });

  it('incomplete history returns null, never zero; zero only after a complete empty scan', () => {
    const partial = evaluateAttribution(
      input({ repositories: [repo(21), repo(22, { syncState: 'partial' })], commits: [commit('aaa', 21)] }),
    );
    expect(partial.coverage.state).toBe('partial');
    expect(partial.people[0].communityCommitCount).toBeNull();
    expectVenueCompatible(partial);

    const emptyComplete = evaluateAttribution(input({ commits: [] }));
    expect(emptyComplete.coverage.state).toBe('complete');
    expect(emptyComplete.people).toEqual([]);

    const noRepos = evaluateAttribution(input({ repositories: [], commits: [] }));
    expect(noRepos.coverage.state).toBe('empty');
    expect(noRepos.coverage.complete).toBe(false);
  });

  it('stale beyond 48h degrades to null counts with a named reason', () => {
    const result = evaluateAttribution(
      input({
        repositories: [repo(21, { lastCompleteSyncAt: '2026-12-20T12:00:00.000Z' })],
        commits: [commit('aaa', 21)],
      }),
    );
    expect(result.coverage.state).toBe('stale');
    expect(result.coverage.reasons[0]).toMatch(/^stale:21:\d+h$/);
    expect(result.people[0].communityCommitCount).toBeNull();
    expect(result.people[0].tier).toBe('unknown');
  });
});

describe('failure modes left untested by the first validation round', () => {
  it('force-push (rewritten history) invalidates counts instead of trusting the old tip', () => {
    const result = evaluateAttribution(
      input({
        repositories: [repo(21, { syncState: 'rewritten' }), repo(22)],
        commits: [commit('aaa', 21), commit('bbb', 22)],
      }),
    );
    expect(result.coverage.state).toBe('partial');
    expect(result.coverage.reasons).toContain('history-rewritten:21');
    expect(result.people[0].communityCommitCount).toBeNull();
  });

  it('a repository turning private stops contributing and degrades coverage', () => {
    const result = evaluateAttribution(
      input({
        repositories: [repo(21, { visibility: 'private', syncState: 'private' }), repo(22)],
        commits: [commit('aaa', 21), commit('bbb', 22)],
      }),
    );
    expect(result.coverage.reasons).toContain('repository-not-public:21');
    expect(result.people[0].communityCommitCount).toBeNull();
  });

  it('provider rate-limiting is partial coverage, not a silent zero', () => {
    const result = evaluateAttribution(
      input({
        repositories: [repo(21, { syncState: 'rate-limited' })],
        commits: [commit('aaa', 21)],
      }),
    );
    expect(result.coverage.state).toBe('partial');
    expect(result.coverage.reasons).toContain('provider-rate-limited:21');
    expect(result.people[0].communityCommitCount).toBeNull();
  });

  it('deleted accounts (ghost) and bots/AI agents are excluded but accounted', () => {
    const result = evaluateAttribution(
      input({
        reviewedAiAgentIds: [1003],
        commits: [
          commit('aaa', 21, { authorId: GHOST_GITHUB_ID, authorHandle: 'ghost' }),
          commit('bbb', 21, { authorId: 1002, authorHandle: 'dependabot[bot]', authorType: 'Bot' }),
          commit('ccc', 21, { authorId: 1003, authorHandle: 'sample-agent', authorType: 'User' }),
          commit('ddd', 21),
        ],
      }),
    );
    expect(result.people.map((p) => p.githubId)).toEqual([1001]);
    expect(result.excluded).toEqual({ bots: 1, aiAgents: 1, ghost: 1, merges: 0 });
  });

  it('merge commits carry no new authorship', () => {
    const result = evaluateAttribution(
      input({ commits: [commit('aaa', 21), commit('mmm', 21, { parentCount: 2 })] }),
    );
    expect(result.people[0].communityCommitCount).toBe(1);
    expect(result.excluded.merges).toBe(1);
  });
});

describe('identity and repository-set changes', () => {
  it('renamed handle: newest observation wins, identity stays the numeric ID', () => {
    const result = evaluateAttribution(
      input({
        commits: [
          commit('aaa', 21, { authorHandle: 'old-name', observedAt: '2026-01-01T00:00:00.000Z' }),
          commit('bbb', 22, { authorHandle: 'new-name', observedAt: '2026-12-01T00:00:00.000Z' }),
        ],
      }),
    );
    expect(result.people).toEqual([
      expect.objectContaining({ githubId: 1001, handle: 'new-name', communityCommitCount: 2 }),
    ]);
  });

  it('unlinking recalculates the count but preserves the earned tier', () => {
    const before = evaluateAttribution(
      input({
        commits: Array.from({ length: 12 }, (_, i) => commit(`sha-${i}`, i < 10 ? 21 : 22)),
      }),
    );
    expect(before.people[0]).toMatchObject({ communityCommitCount: 12, tier: 'accessory' });

    // Repository 21 unlinked: only repo 22 evidence remains in scope.
    const after = evaluateAttribution(
      input({
        repositories: [repo(22)],
        commits: Array.from({ length: 12 }, (_, i) => commit(`sha-${i}`, i < 10 ? 21 : 22)),
        priorTierByGithubId: { 1001: before.people[0].tier },
      }),
    );
    expect(after.people[0]).toMatchObject({ communityCommitCount: 2, tier: 'accessory' });
  });

  it('more than 10 linked repositories is a coverage defect, not silent truncation', () => {
    const result = evaluateAttribution(
      input({
        repositories: Array.from({ length: 11 }, (_, i) => repo(100 + i)),
        commits: [commit('aaa', 100)],
      }),
    );
    expect(result.coverage.state).toBe('partial');
    expect(result.coverage.reasons).toContain('repository-cap-exceeded:11>10');
    expect(result.people[0].communityCommitCount).toBeNull();
  });
});

describe('invariants over seeded synthetic histories', () => {
  // Deterministic LCG: same histories every run, no clock, no Math.random.
  const seeded = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };

  it('dedup is idempotent, counts never exceed unique SHAs, null iff incomplete (500 histories)', () => {
    for (let trial = 0; trial < 500; trial += 1) {
      const rand = seeded(1234 + trial);
      const repoCount = 1 + Math.floor(rand() * 4);
      const repositories = Array.from({ length: repoCount }, (_, i) =>
        repo(21 + i, {
          syncState: rand() < 0.75 ? 'complete' : 'partial',
        }),
      );
      const commits: CommitEvidence[] = Array.from({ length: 40 }, (_, i) => ({
        sha: `sha-${Math.floor(rand() * 25)}`,
        repositoryId: 21 + Math.floor(rand() * repoCount),
        authorId: rand() < 0.1 ? null : 1001 + Math.floor(rand() * 5),
        authorHandle: 'sample-person',
        coauthorIds: rand() < 0.3 ? [1001 + Math.floor(rand() * 5)] : [],
        parentCount: rand() < 0.1 ? 2 : 1,
      }));
      const once = evaluateAttribution(input({ repositories, commits }));
      const twice = evaluateAttribution(input({ repositories, commits: [...commits, ...commits] }));
      expect(twice.people).toEqual(once.people);

      const uniqueShas = new Set(commits.map((c) => c.sha)).size;
      for (const person of once.people) {
        if (once.coverage.complete) {
          expect(person.communityCommitCount).not.toBeNull();
          expect(person.communityCommitCount!).toBeLessThanOrEqual(uniqueShas);
          expect(person.communityCommitCount!).toBeGreaterThan(0);
        } else {
          expect(person.communityCommitCount).toBeNull();
        }
      }
      expectVenueCompatible(once);
    }
  });
});
