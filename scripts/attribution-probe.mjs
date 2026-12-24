// Read-only feasibility probe for docs/attribution-validation.md.
// Usage: node scripts/attribution-probe.mjs owner/repo [owner/repo ...]   (max 10, needs an authenticated `gh`)
// Prints aggregates only: no emails, names or handles.
// REST lookups add one request per distinct account, so a first run over large repositories takes a few minutes.
import { execFileSync } from 'node:child_process';

const repos = process.argv.slice(2);
if (repos.length < 1 || repos.length > 10) throw new Error('Pass 1 to 10 owner/repo arguments');

const usage = { requests: 0, points: 0 };
function graphql(query) {
  const out = execFileSync('gh', ['api', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query }), maxBuffer: 1 << 28, timeout: 60_000,
  });
  const { data } = JSON.parse(out);
  usage.requests += 1;
  usage.points += data.rateLimit.cost;
  return data;
}
const target = (repo) => {
  const [owner, name] = repo.split('/');
  return `repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)})`;
};
const hasBotSuffix = (user) => user.login.endsWith('[bot]');
// Agent accounts GitHub types as User: claude, cursoragent. Also the shared placeholder `ghost`.
const automationIds = new Set([81847, 199161495, 10137]);

// GraphQL reports bots as `User`, so the account type has to come from REST. Look each ID up once.
const accountTypes = new Map();
let restRequests = 0;
let accountsNotFound = 0;
function accountType(id) {
  if (!accountTypes.has(id)) {
    restRequests += 1;
    let type = 'Unknown';
    try {
      type = execFileSync('gh', ['api', `user/${id}`, '--jq', '.type'], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch (error) {
      if (!String(error.stderr).includes('HTTP 404')) throw error;
      accountsNotFound += 1;
    }
    accountTypes.set(id, type);
  }
  return accountTypes.get(id);
}
const isBot = (user) => hasBotSuffix(user) || accountType(user.databaseId) === 'Bot' || automationIds.has(user.databaseId);

function scan(repo) {
  const before = { ...usage };
  const started = Date.now();
  const commits = [];
  let after = null;
  let total;
  do {
    const data = graphql(`{rateLimit{cost} ${target(repo)}{isPrivate defaultBranchRef{target{... on Commit{
      history(first:100${after ? `,after:${JSON.stringify(after)}` : ''}){totalCount pageInfo{hasNextPage endCursor}
      nodes{oid parents(first:10){nodes{oid}} authors(first:100){totalCount nodes{user{databaseId login}}}}}}}}}}`);
    if (data.repository.isPrivate) throw new Error(`${repo} is not public`);
    const { history } = data.repository.defaultBranchRef.target;
    total = history.totalCount;
    commits.push(...history.nodes);
    after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
  } while (after);
  if (new Set(commits.map((c) => c.oid)).size !== total) throw new Error(`${repo}: scan does not reconcile with totalCount`);
  return { repo, commits, requests: usage.requests - before.requests, points: usage.points - before.points, seconds: (Date.now() - started) / 1000 };
}

function ancestors(byOid, tip) {
  const seen = new Set();
  const stack = [tip];
  while (stack.length) {
    const oid = stack.pop();
    if (seen.has(oid) || !byOid.has(oid)) continue;
    seen.add(oid);
    stack.push(...byOid.get(oid).parents.nodes.map((p) => p.oid));
  }
  return seen;
}

// Replays "page back from the new tip until the stored tip appears" for the last 100 first-parent tips.
function replayStopAtStoredTip(commits) {
  const byOid = new Map(commits.map((c) => [c.oid, c]));
  const position = new Map(commits.map((c, i) => [c.oid, i]));
  let tip = commits[0].oid;
  let tried = 0;
  let wrong = 0;
  let worst = 0;
  let maxPages = 0;
  for (let step = 0; step < 100; step += 1) {
    tip = byOid.get(tip)?.parents.nodes[0]?.oid;
    if (!tip || !byOid.has(tip)) break;
    const known = ancestors(byOid, tip);
    const atTip = ancestors(byOid, commits[0].oid);
    const fresh = commits.flatMap((c, i) => (atTip.has(c.oid) && !known.has(c.oid) ? [i] : []));
    const missed = fresh.filter((i) => i > position.get(tip)).length;
    maxPages = Math.max(maxPages, Math.floor(fresh.at(-1) / 100) + 1);
    tried += 1;
    if (missed > 0) wrong += 1;
    worst = Math.max(worst, missed);
  }
  return { tried, wrong, worst, maxPages };
}

const scans = repos.map(scan);
for (const s of scans) {
  const authors = s.commits.flatMap((c) => c.authors.nodes.map((a, i) => ({ ...a, co: i > 0 })));
  const unresolved = authors.filter((a) => !a.user);
  const missedBySuffix = authors.filter((a) => a.user && !hasBotSuffix(a.user) && isBot(a.user));
  const row = {
    repo: s.repo, commits: s.commits.length, requests: s.requests, points: s.points, seconds: Number(s.seconds.toFixed(1)),
    resolvedPeople: new Set(authors.filter((a) => a.user && !isBot(a.user)).map((a) => a.user.databaseId)).size,
    resolvedBots: new Set(authors.filter((a) => a.user && isBot(a.user)).map((a) => a.user.databaseId)).size,
    botAuthorEntries: authors.filter((a) => a.user && isBot(a.user)).length,
    botsWithoutSuffix: new Set(missedBySuffix.map((a) => a.user.databaseId)).size,
    coauthorEntries: authors.filter((a) => a.co).length,
    unresolvedAuthors: unresolved.filter((a) => !a.co).length,
    unresolvedCoauthors: unresolved.filter((a) => a.co).length,
    truncatedAuthorLists: s.commits.filter((c) => c.authors.totalCount > c.authors.nodes.length).length,
    stopAtStoredTip: replayStopAtStoredTip(s.commits),
  };
  console.log(JSON.stringify(row));
}

const perPerson = new Map();
let naive = 0;
for (const s of scans) for (const c of s.commits) {
  for (const id of new Set(c.authors.nodes.flatMap((a) => (a.user && !isBot(a.user) ? [a.user.databaseId] : [])))) {
    if (!perPerson.has(id)) perPerson.set(id, new Set());
    perPerson.get(id).add(c.oid);
    naive += 1;
  }
}
const deduplicated = [...perPerson.values()].reduce((sum, set) => sum + set.size, 0);
console.log(JSON.stringify({ people: perPerson.size, attributionsSummedPerRepo: naive, attributionsDeduplicated: deduplicated, ...usage, restRequests, accountsNotFound }));

// Incremental refresh, step 1: one batched request returns every tip and whether the stored tip still exists.
// `compare` must wait for step 2: a SHA GitHub no longer has fails the whole request, not just its own field.
const step = (label, fields) => {
  const before = { ...usage };
  const data = graphql(`{rateLimit{cost} ${scans.map((s, i) => `r${i}:${target(s.repo)}{${fields(s)}}`).join(' ')}}`);
  console.log(JSON.stringify({ [label]: { requests: usage.requests - before.requests, points: usage.points - before.points } }));
  return data;
};
const storedTip = (s) => s.commits[Math.min(50, s.commits.length - 1)].oid;
const tips = step('tipCheck', (s) => `isPrivate defaultBranchRef{target{oid}} stored:object(oid:"${storedTip(s)}"){oid} missing:object(oid:"${'1'.repeat(40)}"){oid}`);
// Step 2: compare only repositories whose tip moved and whose stored tip exists. Here that is all of them.
const compared = step('compareChanged', (s) => `defaultBranchRef{compare(headRef:"${storedTip(s)}"){aheadBy behindBy}}`);
scans.forEach((s, i) => {
  const { compare } = compared[`r${i}`].defaultBranchRef;
  const byOid = new Map(s.commits.map((c) => [c.oid, c]));
  console.log(JSON.stringify({
    repo: s.repo, storedTipFound: tips[`r${i}`].stored !== null, unknownShaIsNull: tips[`r${i}`].missing === null,
    storedTipIsAncestor: compare.aheadBy === 0, newCommitsReported: compare.behindBy,
    newCommitsActual: s.commits.length - ancestors(byOid, storedTip(s)).size,
  }));
});
