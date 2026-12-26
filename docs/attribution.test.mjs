import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseVenueV1 } from '../src/contracts/venue.ts';

// Synthetic symbols stand for full object IDs. Each input is a pinned walk.
const A = [['x', 7], ['y', 7], ['robot', 'bot']];
const B = [['x', 7], ['z', 7], ['orphan', 'unlinked'], ['gone', 'deleted']];
const synced = '2026-01-01T00:00:00Z';

function replay(walks, ageHours = 0) {
  if (walks.length && walks.every(w => !w)) return ['error', []];
  const owners = new Map();
  let state = walks.length && walks.length <= 10 ? 'complete' : 'error';
  for (const walk of walks) {
    if (!walk) {
      if (state !== 'error') state = 'partial';
      continue;
    }
    for (const [sha, id] of walk) {
      if (owners.has(sha) && owners.get(sha) !== id) state = 'error';
      if (id === '?' && state !== 'error') state = 'partial';
      owners.set(sha, id);
    }
  }
  if (state === 'complete' && ageHours >= 24) state = 'stale';
  const complete = state === 'complete';
  const counts = new Map();
  for (const id of owners.values()) {
    if (Number.isSafeInteger(id) && id > 0) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const venue = parseVenueV1({
    schemaVersion: 1, community: { id: 1, name: 'Example' },
    coverage: { complete, policyVersion: 'attribution-policy-v1',
      lastSyncedAt: complete || state === 'stale' ? synced : null },
    people: [...counts].map(([githubId, n]) => ({
      githubId, handle: 'current-' + githubId, eligible: complete,
      communityCommitCount: complete ? n : null,
    })),
  });
  return [state, venue.people.map(p => [p.githubId, p.communityCommitCount])];
}

function collect(revision, pages) {
  return pages.filter(page => page.revision === revision).map(page => page.rows);
}

test('remove either link, reject obsolete pages, then relink', () => {
  for (const [first, second] of [[A, B], [B, A]]) {
    assert.deepEqual(replay([first, second]), ['complete', [[7, 3]]]);
    const pages = [{ revision: 2, rows: second }, { revision: 1, rows: first }];
    assert.deepEqual(replay(collect(2, pages)), ['complete', [[7, 2]]]);
    assert.deepEqual(replay([second, first]), ['complete', [[7, 3]]]);
  }
});

test('equal totals do not determine overlap', () => {
  assert.deepEqual(replay([A, A]), ['complete', [[7, 2]]]);
  assert.deepEqual(replay([A, [['p', 7], ['q', 7]]]), ['complete', [[7, 4]]]);
  assert.deepEqual(replay([A, [['p', 8]]]), ['complete', [[7, 2], [8, 1]]]);
});

test('no default zero, even at the exact expiry boundary', () => {
  assert.deepEqual(replay([[]]), ['complete', []]);
  assert.deepEqual(replay([null]), ['error', []]);
  assert.deepEqual(replay([]), ['error', []]);
  assert.deepEqual(replay(Array(10).fill(A)), ['complete', [[7, 2]]]);
  assert.deepEqual(replay(Array(11).fill(A)), ['error', [[7, null]]]);
  assert.deepEqual(replay([A, null]), ['partial', [[7, null]]]);
  assert.deepEqual(replay([A, [['u', '?']]]), ['partial', [[7, null]]]);
  assert.deepEqual(replay([A, [['x', 'bot']]]), ['error', [[7, null]]]);
  assert.deepEqual(replay([A], 23), ['complete', [[7, 2]]]);
  assert.deepEqual(replay([A], 24), ['stale', [[7, null]]]);
});
