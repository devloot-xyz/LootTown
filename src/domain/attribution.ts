import { avatarTier, type AvatarTier } from './community.ts';

// Reference evaluator for docs/attribution-policy.md. It runs on synthetic fixtures only;
// DevLoot does not serve this input or output today.
export const ATTRIBUTION_POLICY_VERSION = 'attribution-v1';
export const STALE_AFTER_MS = 48 * 60 * 60 * 1000;
export const MAX_REPOSITORIES = 10;

export interface CommitAuthor {
  githubId: number;
  login: string;
  /** `type` from REST `GET /user/{id}`. GraphQL reports bots as `User`. */
  accountType: 'User' | 'Bot';
}

export interface AttributionInput {
  now: string;
  linkedRepositoryIds: number[];
  /** Ordinary accounts known to be automation. Reviewed list, versioned with the policy. */
  automationAccountIds: number[];
  repositories: {
    id: number;
    scan: 'complete' | 'incomplete';
    scannedAt: string | null;
    commits: { sha: string; authors: (CommitAuthor | null)[] }[];
  }[];
  earnedTiers: { githubId: number; tier: AvatarTier }[];
}

export interface AttributionResult {
  policyVersion: string;
  status: 'complete' | 'partial' | 'stale' | 'unavailable';
  people: { githubId: number; handle: string; communityCommitCount: number | null; earnedTier: AvatarTier }[];
  unresolvedAttributions: number;
}

const tierOrder: AvatarTier[] = ['unknown', 'base', 'accessory', 'elaborate', 'special', 'veteran'];
const higherTier = (a: AvatarTier, b: AvatarTier) => (tierOrder.indexOf(a) >= tierOrder.indexOf(b) ? a : b);

// The `[bot]` suffix alone misses Copilot, whose login is plain but whose account type is Bot.
const isBot = (author: CommitAuthor) => author.accountType === 'Bot' || author.login.endsWith('[bot]');

export function attributeCommunity(input: AttributionInput): AttributionResult {
  const linked = new Set(input.linkedRepositoryIds);
  const automation = new Set(input.automationAccountIds);
  if (linked.size > MAX_REPOSITORIES) throw new Error('A community links at most 10 repositories');
  const repositories = input.repositories.filter((repository) => linked.has(repository.id));
  const scanned = repositories.filter((repository) => repository.scannedAt !== null);

  let status: AttributionResult['status'] = 'complete';
  if (scanned.length === 0) status = 'unavailable';
  else if (scanned.length < linked.size || scanned.some((repository) => repository.scan !== 'complete')) status = 'partial';
  else if (scanned.some((repository) => Date.parse(input.now) - Date.parse(repository.scannedAt!) > STALE_AFTER_MS)) status = 'stale';

  const people = new Map<number, { handle: string; observedAt: number; shas: Set<string> }>();
  const unresolved = new Map<string, number>();
  for (const repository of scanned) {
    const observedAt = Date.parse(repository.scannedAt!);
    for (const { sha, authors } of repository.commits) {
      // The same SHA has the same authors everywhere, so an overlap is not a second unresolved entry.
      unresolved.set(sha, authors.filter((author) => author === null).length);
      for (const author of authors) {
        if (author === null || isBot(author) || automation.has(author.githubId)) continue;
        const person = people.get(author.githubId) ?? { handle: author.login, observedAt, shas: new Set<string>() };
        if (observedAt > person.observedAt) Object.assign(person, { handle: author.login, observedAt });
        person.shas.add(sha);
        people.set(author.githubId, person);
      }
    }
  }

  const earned = new Map(input.earnedTiers.map(({ githubId, tier }) => [githubId, tier]));
  return {
    policyVersion: ATTRIBUTION_POLICY_VERSION,
    status,
    people: [...people].sort(([a], [b]) => a - b).map(([githubId, { handle, shas }]) => {
      const communityCommitCount = status === 'complete' ? shas.size : null;
      return { githubId, handle, communityCommitCount, earnedTier: higherTier(earned.get(githubId) ?? 'unknown', avatarTier(communityCommitCount)) };
    }),
    unresolvedAttributions: [...unresolved.values()].reduce((sum, count) => sum + count, 0),
  };
}
