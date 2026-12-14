import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTION_POLICY_VERSION,
  MAX_REPOSITORIES_PER_COMMUNITY,
  evaluateCommunityAttribution,
  type AttributionInput,
  type CoverageState,
} from './attributionPolicy';
import { avatarTier, uniquePeople } from './community';

interface FixtureScenario extends AttributionInput {
  id: string;
  description: string;
  expected: {
    coverageState: CoverageState;
    complete: boolean;
    people: Array<{
      githubId: number;
      handle: string;
      communityCommitCount: number | null;
      eligible: boolean;
    }>;
    unlinkedCommitCount: number;
    unlinkedCoAuthorCount: number;
    uncertainBotIds: number[];
  };
}

interface AttributionFixtureFile {
  fixtureVersion: number;
  policyVersion: string;
  scenarios: FixtureScenario[];
}

const fixturePath = resolve(process.cwd(), 'docs/fixtures/attribution-policy-v1.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as AttributionFixtureFile;

describe('attribution-policy-v1 synthetic cross-repository fixtures', () => {
  it('declares matching policy version and scenarios', () => {
    expect(fixture.fixtureVersion).toBe(1);
    expect(fixture.policyVersion).toBe(ATTRIBUTION_POLICY_VERSION);
    expect(fixture.scenarios.length).toBeGreaterThanOrEqual(6);
  });

  it.each(fixture.scenarios)('satisfies scenario "$id"', (scenario) => {
    const result = evaluateCommunityAttribution(scenario);

    expect(result.venue.coverage.policyVersion).toBe(ATTRIBUTION_POLICY_VERSION);
    expect(result.venue.coverage.complete).toBe(scenario.expected.complete);
    expect(result.provenance.coverageState).toBe(scenario.expected.coverageState);
    expect(result.venue.people).toEqual(scenario.expected.people);
    expect(result.provenance.unlinkedCommitCount).toBe(scenario.expected.unlinkedCommitCount);
    expect(result.provenance.unlinkedCoAuthorCount).toBe(scenario.expected.unlinkedCoAuthorCount);
    expect(result.provenance.uncertainBotIds).toEqual(scenario.expected.uncertainBotIds);

    if (!result.venue.coverage.complete) {
      for (const person of result.venue.people) {
        expect(person.communityCommitCount).toBeNull();
        expect(avatarTier(person.communityCommitCount)).toBe('unknown');
      }
    }
  });

  it('excludes bots and ghost from uniquePeople while keeping eligible contributors', () => {
    const scenario = fixture.scenarios.find((s) => s.id === 'bots-ghost-unlinked-and-coauthors');
    expect(scenario).toBeDefined();
    const { venue } = evaluateCommunityAttribution(scenario!);
    const eligible = uniquePeople(venue.people);
    expect(eligible.map((p) => p.githubId)).toEqual([990002, 990003, 990004]);
  });

  it('rejects communities linking more than 10 repositories', () => {
    const repositories = Array.from({ length: MAX_REPOSITORIES_PER_COMMUNITY + 1 }, (_, i) => ({
      id: 9700 + i,
      slug: `fixture-org/repo-${i}`,
      visibility: 'public' as const,
      syncStatus: 'complete' as const,
      lastSyncedAt: '2026-12-14T11:00:00.000Z',
    }));

    expect(() =>
      evaluateCommunityAttribution({
        now: '2026-12-14T12:00:00.000Z',
        community: { id: 9099, name: 'Fixture Overflow' },
        repositories,
        commits: [],
      }),
    ).toThrow(/more than 10 repositories/);
  });

  it('rejects private repositories in public projections', () => {
    expect(() =>
      evaluateCommunityAttribution({
        now: '2026-12-14T12:00:00.000Z',
        community: { id: 9098, name: 'Fixture Private' },
        repositories: [
          {
            id: 9801,
            slug: 'fixture-org/secret-repo',
            visibility: 'private',
            syncStatus: 'complete',
            lastSyncedAt: '2026-12-14T11:00:00.000Z',
          },
        ],
        commits: [],
      }),
    ).toThrow(/Private repositories/);
  });
});
