import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { collectSources, dependentRepositories, httpStatus, mergeHistory, parseArgs, runCollection, defaultOutput } from '../scripts/collect-repo-analytics.mjs';

const options = { repo: 'owner/repo', package: '@owner/pkg' };
const dependentsUrl = 'https://github.com/owner/repo/network/dependents';
const dependentsPage = (total, repo = 'owner/repo', name = '@owner/pkg') => `<title>Network Dependents · ${repo} · ${name} repositories · GitHub</title>
<a class="btn-link selected" href="/${repo}/network/dependents?dependent_type=REPOSITORY">
  <svg height="16" width="16"><path d="M5.97 5.72a.75.75 0 1 1"></path></svg>
  ${total}
  Repositories
</a>
<a class="btn-link" href="/${repo}/network/dependents?dependent_type=PACKAGE">9 Packages</a>`;

function dependencies(overrides = {}) {
  return {
    now: new Date('2026-09-15T12:00:00Z'),
    gh: async (endpoint, paginate) => {
      if (endpoint.endsWith('/traffic/views')) return { count: 8, uniques: 3, views: [{ timestamp: '2026-09-14T00:00:00Z', count: 8, uniques: 3 }] };
      if (endpoint.endsWith('/traffic/clones')) return { count: 4, uniques: 2, clones: [{ timestamp: '2026-09-14T00:00:00Z', count: 4, uniques: 2 }] };
      if (endpoint.includes('/releases?')) {
        assert.equal(paginate, true);
        return [[{ id: 1, tag_name: 'v1', assets: [{ id: 2, name: 'package.zip', download_count: 5 }] }], [{ id: 3, draft: true, assets: [] }]];
      }
      return { stargazers_count: 10, forks_count: 4, subscribers_count: 1, description: 'not persisted' };
    },
    fetcher: async (url) => {
      if (url === 'https://registry.npmjs.org/%40owner%2Fpkg/latest') return { ok: true, json: async () => ({ name: '@owner/pkg', version: '2.7.5', license: 'MIT', private: 'not persisted' }) };
      if (url === dependentsUrl) return { ok: true, text: async () => dependentsPage('0') };
      assert.equal(url, 'https://api.npmjs.org/downloads/range/last-month/%40owner%2Fpkg');
      return { ok: true, json: async () => ({ package: '@owner/pkg', start: '2026-08-15', end: '2026-09-14', downloads: [{ day: '2026-09-14', downloads: 20 }] }) };
    },
    render: history => `<html>${history.repo}</html>`,
    ...overrides,
  };
}

test('a rejected traffic credential leaves repository and release collection available', async () => {
  const deps = dependencies();
  const snapshot = await collectSources(options, {
    ...deps, trafficToken: 'traffic-only',
    gh: async (endpoint, paginate, token) => {
      if (endpoint.includes('/traffic/')) {
        assert.equal(token, 'traffic-only');
        throw new Error('Bad credentials (HTTP 401)');
      }
      assert.equal(token, undefined);
      return deps.gh(endpoint, paginate);
    },
  });
  assert.deepEqual(snapshot.errors.map(({ source, status }) => [source, status]), [['clones', 401], ['views', 401]]);
  assert.equal(snapshot.repository.stars, 10);
  assert.equal(snapshot.releases[0].tag, 'v1');
});

test('validates CLI options and chooses OS-private storage defaults', () => {
  assert.throws(() => parseArgs(['--repo', '../bad/repo']), /Invalid repository/);
  assert.throws(() => parseArgs(['--package', '--output']), /Expected/);
  assert.throws(() => parseArgs(['--unknown', 'x']), /Expected/);
  assert.equal(parseArgs(['--repo', 'owner/repo', '--package', '@owner/pkg']).package, '@owner/pkg');
  assert.equal(defaultOutput('win32', { LOCALAPPDATA: '/local' }, '/home'), path.join('/local', 'codex-mcp-bridge', 'analytics'));
  assert.equal(defaultOutput('darwin', {}, '/home'), path.join('/home', 'Library', 'Application Support', 'codex-mcp-bridge', 'analytics'));
  assert.equal(defaultOutput('linux', {}, '/home'), path.join('/home', '.local', 'share', 'codex-mcp-bridge', 'analytics'));
});

test('collects only aggregate fields, paginates releases, and preserves source windows', async () => {
  const snapshot = await collectSources(options, dependencies());
  assert.deepEqual(snapshot.errors, []);
  assert.deepEqual(snapshot.repository, { stars: 10, forks: 4, subscribers: 1 });
  assert.deepEqual(snapshot.releases, [{ id: 1, tag: 'v1', assets: [{ id: 2, name: 'package.zip', downloads: 5 }] }]);
  assert.equal(snapshot.views.uniques, 3);
  assert.equal(snapshot.npm.start, '2026-08-15');
  assert.deepEqual(snapshot.npmMetadata, { version: '2.7.5', license: 'MIT' });
  assert.deepEqual(snapshot.dependents, { dependentRepos: 0 });
});

test('overlapping days upsert counts and never add unique totals across windows', async () => {
  const first = await collectSources(options, dependencies());
  const original = mergeHistory(null, options, first);
  const next = structuredClone(first);
  next.collectedAt = '2026-09-16T12:00:00Z';
  next.views = { count: 18, uniques: 4, views: [{ timestamp: '2026-09-14T00:00:00Z', count: 9, uniques: 3 }, { timestamp: '2026-09-15T00:00:00Z', count: 9, uniques: 3 }] };
  const history = mergeHistory(original, options, next);
  assert.equal(history.daily.views['2026-09-14'].count, 9);
  assert.equal(original.daily.views['2026-09-14'].count, 8);
  assert.equal(history.snapshots.length, 2);
  assert.equal(history.snapshots[1].views.uniques, 4);
  const retry = mergeHistory(history, options, next);
  assert.equal(retry.snapshots.length, 2);
});

test('partial collection preserves same-day successful data and records actual source age', async () => {
  const first = await collectSources(options, dependencies());
  const history = mergeHistory(null, options, first);
  const partial = await collectSources(options, dependencies({ now: new Date('2026-09-15T14:00:00Z'), gh: async () => { throw new Error('secret token=abc'); } }));
  assert.equal(partial.errors.length, 4);
  assert.ok(!JSON.stringify(partial).includes('secret'));
  const updated = mergeHistory(history, options, partial);
  assert.equal(updated.snapshots.length, 1);
  assert.deepEqual(updated.snapshots[0].views, first.views);
  assert.equal(updated.snapshots[0].sourceCollectedAt.views, first.collectedAt);
  assert.equal(updated.snapshots[0].sourceCollectedAt.npm, partial.collectedAt);
  assert.deepEqual(updated.daily.views, history.daily.views);
  assert.throws(() => mergeHistory(history, { ...options, repo: 'different/repo' }, first), /mismatch/);
});

test('source failures keep the HTTP status without leaking the underlying message', async () => {
  const forbidden = Object.assign(new Error('gh failed'), { stderr: 'gh: Resource not accessible by personal access token (HTTP 403)\n' });
  const partial = await collectSources(options, dependencies({ gh: async (endpoint, paginate) => { if (endpoint.includes('/traffic/')) throw forbidden; return dependencies().gh(endpoint, paginate); } }));
  assert.deepEqual(partial.errors.map(row => [row.source, row.status]), [['clones', 403], ['views', 403]]);
  assert.ok(!JSON.stringify(partial).includes('Resource not accessible'));
  assert.equal(httpStatus(new Error('offline')), undefined);
});

test('invalid counts or package identity become isolated source failures', async () => {
  const base = dependencies();
  const snapshot = await collectSources(options, dependencies({
    gh: async (endpoint, paginate) => endpoint.endsWith('/traffic/views') ? { count: -1, uniques: 1, views: [] } : base.gh(endpoint, paginate),
    fetcher: async () => ({ ok: true, json: async () => ({ package: 'wrong', start: '2026-08-15', end: '2026-09-14', downloads: [] }) }),
  }));
  assert.deepEqual(snapshot.errors.map(row => row.source), ['dependents', 'npm', 'npmMetadata', 'views']);
  assert.equal(snapshot.views, undefined);
  assert.equal(snapshot.repository.stars, 10);
});

test('persists partial results, refuses corrupt history, and excludes simultaneous writes', async () => {
  const output = await mkdtemp(path.join(tmpdir(), 'bridge-analytics-'));
  try {
    const opts = { ...options, output };
    await runCollection(opts, dependencies());
    const partial = await runCollection(opts, dependencies({ fetcher: async () => { throw new Error('offline'); } }));
    assert.equal(partial.errors.length, 3);
    const stored = JSON.parse(await readFile(path.join(output, 'history.json'), 'utf8'));
    assert.equal(stored.daily.npm['2026-09-14'].downloads, 20);
    assert.equal(await readFile(path.join(output, 'index.html'), 'utf8'), '<html>owner/repo</html>');
    await assert.rejects(access(path.join(output, '.collection.lock')));
    await writeFile(path.join(output, '.collection.lock'), '123');
    await assert.rejects(runCollection(opts, dependencies()), /Collection lock exists/);
    await rm(path.join(output, '.collection.lock'));
    await writeFile(path.join(output, 'history.json'), '{broken');
    await assert.rejects(runCollection(opts, dependencies()), /Cannot read existing history/);
    assert.equal(await readFile(path.join(output, 'history.json'), 'utf8'), '{broken');
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test('reads the dependent repository total from the GitHub page', () => {
  assert.equal(dependentRepositories(dependentsPage('2,807,867'), options), 2807867);
  assert.equal(dependentRepositories(dependentsPage('1').replace('Repositories', 'Repository'), options), 1);
});

test('package badges reject invalid upstream values and isolate source failures', async () => {
  const base = dependencies();
  for (const [prefix, source, body] of [
    ['https://registry.npmjs.org/', 'npmMetadata', { name: '@owner/pkg', version: '<invalid>', license: 'MIT' }],
    ['https://registry.npmjs.org/', 'npmMetadata', { name: '@owner/pkg', version: '2.7.5', license: {} }],
    [dependentsUrl, 'dependents', dependentsPage('-1')],
    [dependentsUrl, 'dependents', dependentsPage('1,2')],
    [dependentsUrl, 'dependents', dependentsPage('')],
    [dependentsUrl, 'dependents', dependentsPage('3', 'other/repo')],
    [dependentsUrl, 'dependents', dependentsPage('3', 'owner/repo', '@owner/other')],
    [dependentsUrl, 'dependents', '<title>Sign in to GitHub</title>'],
  ]) {
    const result = await collectSources(options, dependencies({ fetcher: async url => url.startsWith(prefix) ? { ok: true, json: async () => body, text: async () => body } : base.fetcher(url) }));
    assert.deepEqual(result.errors.map(row => row.source), [source]);
    assert.equal(result[source], undefined);
    assert.equal(result.npm.downloads[0].downloads, 20);
  }
  for (const fetcher of [async () => ({ ok: false }), async () => { throw new Error('timeout private detail'); }, async () => ({ ok: true, json: async () => { throw new Error('malformed JSON'); } })]) {
    const result = await collectSources(options, dependencies({ fetcher }));
    assert.deepEqual(result.errors.map(row => row.source), ['dependents', 'npm', 'npmMetadata']);
    assert.ok(!JSON.stringify(result).includes('private detail'));
  }
});
