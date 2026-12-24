import { describe, expect, it } from 'vitest';
import fixture from '../../docs/fixtures/attribution-v1.json';
import { parseVenueV1 } from '../contracts/venue.ts';
import { ATTRIBUTION_POLICY_VERSION, attributeCommunity, type AttributionInput, type AttributionResult } from './attribution.ts';

const cases = fixture.cases as unknown as { name: string; input: AttributionInput; expected: Omit<AttributionResult, 'policyVersion'> }[];

describe('attribution policy fixture', () => {
  it('names the policy version it illustrates', () => {
    expect(fixture.policyVersion).toBe(ATTRIBUTION_POLICY_VERSION);
  });

  it.each(cases)('$name', ({ input, expected }) => {
    const result = attributeCommunity(input);
    expect(result).toEqual({ policyVersion: ATTRIBUTION_POLICY_VERSION, ...expected });
    // Every outcome also fits the proposed VenueV1 null-count rule.
    expect(() => parseVenueV1({
      schemaVersion: 1,
      community: { id: 1, name: 'Fictional community' },
      coverage: { complete: result.status === 'complete', lastSyncedAt: null, policyVersion: result.policyVersion },
      people: result.people.map(({ githubId, handle, communityCommitCount }) => ({ githubId, handle, communityCommitCount, eligible: true })),
    })).not.toThrow();
  });

  it('rejects an eleventh linked repository', () => {
    const linkedRepositoryIds = Array.from({ length: 11 }, (_, index) => index + 1);
    expect(() => attributeCommunity({ now: '2026-01-02T00:00:00.000Z', linkedRepositoryIds, automationAccountIds: [], repositories: [], earnedTiers: [] })).toThrow('at most 10');
  });
});
