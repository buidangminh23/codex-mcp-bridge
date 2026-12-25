import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { publicFiles, sanitizeAnalytics, publishAnalytics, renderGithubViewsBadge, renderNpmDownloadsBadge } from '../scripts/publish-repo-analytics.mjs';
import { TELEMETRY_PUBLIC_KEY, TELEMETRY_STATS_URL } from '../src/telemetry-config.mjs';
import { mergeHistory } from '../scripts/collect-repo-analytics.mjs';

const history = {
  schemaVersion: 1, repo: 'owner/repo', package: '@owner/pkg', updatedAt: '2026-09-15T12:00:00Z',
  install_id: 'private-installation-id',
  snapshots: [{ collectedAt: '2026-09-15T12:00:00Z', errors: [{ message: 'private-token-and-path' }],
    views: { count: 20, uniques: 7, views: [{ timestamp: '2026-09-14T00:00:00Z', count: 20, uniques: 7 }] },
    repository: { stars: 10, forks: 4, subscribers: 2, secret: 'private-extra' },
    releases: [{ tag: '<release>', assets: [{ name: '<script>&".zip', downloads: 12, install_id: 'private-asset-id' }] }],
  }], daily: { views: { '2026-09-14': { count: 20, uniques: 7, install_id: 'private-row-id' } } },
};
const usage = { collectedAt: '2026-09-15T12:00:00Z', active: { day: 1, week: 2, month: 3 }, daily: [{ day: '2026-09-15', installations: 1, install_id: 'private-daily-id' }], platforms: [{ platform: 'windows', installations: 3 }], versions: [{ version: '1.16.0', installations: 3 }], install_ids: ['private-usage-id'] };

test('public data allowlists aggregate fields and excludes private identities/errors', () => {
  const data = sanitizeAnalytics(history, usage);
  const json = JSON.stringify(data);
  assert.ok(!json.includes('private-'));
  assert.ok(!json.includes('install_id'));
  assert.ok(!json.includes('errors'));
  assert.deepEqual(data.usage.active, { day: 1, week: 2, month: 3 });
  assert.deepEqual(data.daily.views['2026-09-14'], { count: 20, uniques: 7 });
  assert.equal(data.snapshots[0].views.uniques, 7);
});

test('dashboard escapes external text and renders all metric families without pretending missing is zero', () => {
  const files = publicFiles(history, usage);
  assert.deepEqual(Object.keys(files).sort(), ['README.md', 'dashboard.svg', 'data.json', 'index.html', 'stats-github-views.svg', 'stats-npm-downloads-month.svg', 'stats-npm-downloads.svg', 'stats-npm-license.svg', 'stats-npm-version.svg', 'stats-used-by.svg']);
  const svg = files['dashboard.svg'];
  assert.ok(svg.includes('&lt;script&gt;&amp;&quot;.zip'));
  assert.ok(!svg.includes('<script>'));
  for (const label of ['GitHub views', 'Unique visitors', 'GitHub clones', 'npm downloads', 'Stars', 'Forks', 'Subscribers', 'Release downloads', 'Active installations', 'Operating systems / 30 days', 'Versions / 30 days', 'Unavailable']) assert.ok(svg.includes(label), label);
  assert.ok(svg.includes('width="820"'));
  assert.ok(svg.includes('font-size="40"'));
  assert.ok(files['README.md'].includes('| 2026-09-14 | 20 | 7 | Unavailable | Unavailable | Unavailable | Unavailable |'));
  assert.ok(files['README.md'].includes('| 2026-09-15 | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable | 1 |'));
  assert.ok(files['README.md'].includes('never sum daily unique'));
  assert.ok(!JSON.stringify(files).includes('private-'));
});

test('all public badges intrinsically match flat badges without distorting their artwork', () => {
  const files = publicFiles(history, usage);
  const badges = Object.entries(files).filter(([name]) => name.startsWith('stats-'));
  assert.equal(badges.length, 6);
  for (const [name, svg] of badges) {
    const dimensions = svg.match(/^<svg\b[^>]* width="([\d.]+)" height="([\d.]+)" viewBox="0 0 ([\d.]+) ([\d.]+)"/);
    assert.ok(dimensions, `${name} declares intrinsic dimensions and a viewBox`);
    const [width, height, viewWidth, viewHeight] = dimensions.slice(1).map(Number);
    assert.equal(height, 20, `${name} matches standard flat badges under height:auto`);
    assert.ok(Math.abs(width / height - viewWidth / viewHeight) < 1e-9, `${name} preserves its aspect ratio`);
  }
});

test('first publication creates an isolated ten-file tree and analytics ref only', async () => {
  const calls = [];
  const gh = async (endpoint, options) => {
    calls.push({ endpoint, ...options });
    if (endpoint.endsWith('/git/ref/heads/analytics')) throw Object.assign(new Error('missing'), { status: 404 });
    return { sha: endpoint.endsWith('/git/trees') ? 'tree-sha' : 'commit-sha' };
  };
  assert.equal(await publishAnalytics('owner/repo', publicFiles(history), gh), 'commit-sha');
  const tree = calls.find(call => call.endpoint.endsWith('/git/trees')).body;
  assert.equal(tree.base_tree, undefined);
  assert.equal(tree.tree.length, 10);
  assert.deepEqual(calls.find(call => call.endpoint.endsWith('/git/commits')).body.parents, []);
  assert.equal(calls.at(-1).body.ref, 'refs/heads/analytics');
  assert.ok(!JSON.stringify(calls).includes('heads/main'));
});

test('package badges survive failed refreshes across days and sanitized persistence', () => {
  const options = { repo: history.repo, package: history.package };
  const time = '2026-09-15T12:00:00Z';
  let stored = mergeHistory(null, options, { collectedAt: time, npmMetadata: { version: '2.7.5', license: 'MIT', token: 'private-token' }, dependents: { dependentRepos: 0, token: 'private-token' }, errors: [] });
  const original = publicFiles(stored);
  assert.match(original['stats-npm-version.svg'], /npm: v2\.7\.5/);
  assert.match(original['stats-npm-license.svg'], /license: MIT/);
  assert.match(original['stats-used-by.svg'], /Used by: 0/);
  for (const collectedAt of ['2026-09-15T14:00:00Z', '2026-09-16T14:00:00Z', '2026-09-17T14:00:00Z']) {
    stored = JSON.parse(publicFiles(stored)['data.json']);
    stored = mergeHistory(stored, options, { collectedAt, errors: [{ source: 'npmMetadata' }, { source: 'dependents' }] });
    const files = publicFiles(stored);
    for (const name of ['stats-npm-version.svg', 'stats-npm-license.svg', 'stats-used-by.svg']) assert.equal(files[name], original[name]);
    assert.ok(!files['data.json'].includes('private-token'));
    assert.equal(JSON.parse(files['data.json']).snapshots[0].sourceCollectedAt.npmMetadata, time);
    assert.equal(JSON.parse(files['data.json']).snapshots[0].sourceCollectedAt.dependents, time);
  }
  stored = mergeHistory(stored, options, { collectedAt: '2026-09-17T15:00:00Z', npmMetadata: { version: '2.7.6', license: 'MIT' }, dependents: { dependentRepos: 4 }, errors: [] });
  assert.match(publicFiles(stored)['stats-npm-version.svg'], /npm: v2\.7\.6/);
  assert.match(publicFiles(stored)['stats-used-by.svg'], /Used by: 4/);
});

test('package badges distinguish unavailable data, escape text, and discard invalid metadata', () => {
  const empty = publicFiles(history);
  assert.match(empty['stats-used-by.svg'], /Used by: Unavailable/);
  assert.match(empty['stats-npm-version.svg'], /npm: Unavailable/);
  const input = structuredClone(history);
  input.snapshots[0].npmMetadata = { version: '1.2.3', license: '<MIT>&"' };
  const files = publicFiles(input);
  assert.match(files['stats-npm-license.svg'], /&lt;MIT&gt;&amp;&quot;/);
  assert.ok(!files['stats-npm-license.svg'].includes('<MIT>'));
  input.snapshots[0].npmMetadata.version = '<script>';
  input.snapshots[0].dependents = { dependentRepos: -1 };
  assert.equal(sanitizeAnalytics(input).snapshots[0].npmMetadata, undefined);
  assert.equal(sanitizeAnalytics(input).snapshots[0].dependents, undefined);
});

test('existing branch publication is non-forced and concurrent update failure propagates', async () => {
  const calls = [];
  const gh = async (endpoint, options) => {
    calls.push({ endpoint, ...options });
    if (endpoint.endsWith('/git/ref/heads/analytics')) return { object: { sha: 'old-sha' } };
    if (options?.method === 'PATCH') throw new Error('concurrent update');
    return { sha: 'new-sha' };
  };
  await assert.rejects(publishAnalytics('owner/repo', publicFiles(history), gh), /concurrent update/);
  assert.deepEqual(calls.find(call => call.endpoint.endsWith('/git/commits')).body.parents, ['old-sha']);
  assert.deepEqual(calls.at(-1).body, { sha: 'new-sha', force: false });
  assert.ok(!calls.some(call => call.endpoint.endsWith('/git/trees/old-sha')));
  const tree = calls.find(call => call.endpoint.endsWith('/git/trees')).body.tree;
  assert.deepEqual(tree.map(row => row.path).sort(), Object.keys(publicFiles(history)).sort());
});

test('authentication failure cannot be mistaken for a missing analytics branch', async () => {
  let calls = 0;
  await assert.rejects(publishAnalytics('owner/repo', publicFiles(history), async () => { calls++; throw Object.assign(new Error('unauthorized'), { status: 401 }); }), /unauthorized/);
  assert.equal(calls, 1);
});

test('live page script is syntactically valid and uses safe rendering with delayed-source caveats', () => {
  const files = publicFiles(history, usage);
  const html = files['index.html'];
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  assert.ok(script.includes('30000'));
  assert.match(html, /Checks every 30 seconds while visible; values update about every 5 minutes\./);
  assert.match(files['README.md'], /\[Live dashboard · values update about every 5 minutes\]/);
  assert.ok(!files['README.md'].includes('30 seconds'));
  assert.ok(script.includes(`fetch('${TELEMETRY_STATS_URL}',{headers:{apikey:'${TELEMETRY_PUBLIC_KEY}'}`));
  assert.ok(html.includes(`connect-src ${new URL(TELEMETRY_STATS_URL).origin};`));
  assert.ok(script.includes('textContent'));
  assert.ok(script.includes('Reporting installations / 30 days'));
  assert.ok(script.includes('Release downloads'));
  assert.ok(script.includes('release-assets'));
  assert.ok(!script.includes('innerHTML'));
  assert.ok(html.includes('source data can be delayed'));
  assert.ok(html.includes('showing previously available values'));
  assert.ok(html.includes('Some sources stale'));
  assert.ok(files['README.md'].includes('https://owner.github.io/repo/'));
});

function liveHarness(data = history, report = usage) {
  class Element {
    children = [];
    className = '';
    text = '';
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return this.text + this.children.map(child => child.textContent).join(' '); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; this.text = ''; }
  }
  const elements = Object.fromEntries(['cards', 'status', 'platforms', 'versions', 'panels'].map(id => [id, new Element()]));
  const clock = { now: Date.parse('2026-09-15T12:00:00Z') };
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])); }
    static now() { return clock.now; }
  }
  let response = { ok: true, body: { collectedAt: '2026-09-15T12:00:00Z' } };
  const context = vm.createContext({
    document: { hidden: true, createElement: () => new Element(), getElementById: id => elements[id], querySelector: () => elements.panels, addEventListener() {} },
    Date: ClockDate, AbortSignal, setInterval() {},
    fetch: async () => { if (response instanceof Error) throw response; return { ok: response.ok, json: async () => response.body }; },
  });
  vm.runInContext(publicFiles(data, report)['index.html'].match(/<script>([\s\S]*)<\/script>/)[1], context);
  return {
    elements, clock,
    card: label => elements.cards.children.find(card => card.children[0].textContent === label),
    async poll(next, ok = true) {
      response = next instanceof Error ? next : { ok, body: next };
      context.document.hidden = false;
      await vm.runInContext('refresh()', context);
    },
  };
}

test('live refresh updates healthy sources while retaining failed sources with their original dates', async () => {
  const page = liveHarness();
  await page.poll({ collectedAt: '2026-09-15T12:01:00Z',
    repository: { stars: 20, forks: 8, subscribers: 0, collectedAt: '2026-09-15T12:01:00Z' },
    traffic: { clones: { count: 0, uniques: 0, start: '2026-09-02', end: '2026-09-14' }, clonesCollectedAt: '2026-09-15T12:01:00Z' },
    errors: [{ source: 'views' }, { source: 'usage' }],
  });
  assert.equal(page.card('Stars').children[1].textContent, '20');
  assert.equal(page.card('Subscribers').children[1].textContent, '0');
  assert.equal(page.card('GitHub views').children[1].textContent, '20');
  assert.match(page.card('GitHub views').textContent, /2026-09-15 12:00 UTC.*Stale/);
  assert.equal(page.card('GitHub clones').children[1].textContent, '0');
  assert.match(page.card('GitHub clones').textContent, /2026-09-02 to 2026-09-14 UTC/);
  assert.match(page.elements.status.textContent, /Some sources stale/);
});

test('empty opted-in usage is explained and real zeros are not shown as unavailable', async () => {
  const page = liveHarness(history, { ...usage, active: { day: 0, week: 0, month: 0 }, daily: [], platforms: [], versions: [] });
  assert.equal(page.card('Reporting installations / 30 days').children[1].textContent, '0');
  assert.match(page.elements.platforms.textContent, /No opted-in reports.*telemetry consent/);
  assert.match(page.elements.versions.textContent, /No opted-in reports/);
  const absent = liveHarness(history, null);
  assert.equal(absent.card('Reporting installations / 30 days').children[1].textContent, 'Unavailable');
  assert.match(absent.elements.platforms.textContent, /Unavailable/);
});

test('polling old data cannot claim fresh source data and failures recover automatically', async () => {
  const page = liveHarness();
  page.clock.now += 4 * 60 * 60 * 1000;
  await page.poll({ collectedAt: '2026-09-15T16:00:00Z', usage });
  assert.match(page.card('GitHub views').textContent, /Stale or unavailable/);
  assert.match(page.elements.status.textContent, /Some sources stale/);
  await page.poll(new Error('offline'));
  assert.match(page.elements.status.textContent, /Refresh failed/);
  assert.equal(page.card('GitHub views').children[1].textContent, '20');
  const time = '2026-09-15T16:00:00Z';
  await page.poll({ collectedAt: time, usage: { ...usage, collectedAt: time },
    repository: { stars: 0, forks: 0, subscribers: 0, collectedAt: time },
    npm: { downloads: 0, start: '2026-08-15', end: '2026-09-14', collectedAt: time },
    traffic: { views: { count: 0, uniques: 0, start: '2026-09-01', end: '2026-09-14' }, clones: { count: 0, uniques: 0, start: '2026-09-01', end: '2026-09-14' }, viewsCollectedAt: time, clonesCollectedAt: time },
    releases: [], releasesCollectedAt: time,
  });
  assert.equal(page.elements.status.className, '');
  assert.match(page.elements.status.textContent, /^Last API refresh:/);
  assert.equal(page.card('GitHub views').children[1].textContent, '0');
  assert.equal(page.card('Release downloads').children[1].textContent, '0');
});

test('malformed source updates and unavailable responses cannot erase last-good values', async () => {
  const page = liveHarness();
  await page.poll({ collectedAt: '2026-09-15T12:01:00Z',
    repository: { stars: -1, forks: 0, subscribers: 0, collectedAt: '2026-09-15T12:01:00Z' },
    traffic: { views: { count: '999', uniques: 9 }, viewsCollectedAt: '2026-09-15T12:01:00Z' },
    usage: { ...usage, platforms: [null] },
  });
  assert.equal(page.card('Stars').children[1].textContent, '10');
  assert.equal(page.card('GitHub views').children[1].textContent, '20');
  assert.equal(page.card('Reporting installations / 30 days').children[1].textContent, '3');
  await page.poll({ collectedAt: '2026-09-15T12:02:00Z' }, false);
  assert.match(page.elements.status.textContent, /Refresh failed/);
  assert.equal(page.card('Stars').children[1].textContent, '10');
});

test('snapshot labels generation and individual source age without breaking UTC onto a separate line', () => {
  const old = structuredClone(history);
  old.updatedAt = '2026-09-15T16:00:00Z';
  const svg = publicFiles(old, { ...usage, active: { day: 0, week: 0, month: 0 }, daily: [], platforms: [], versions: [] })['dashboard.svg'];
  assert.ok(svg.includes('Generated: 2026-09-15 16:00 UTC'));
  assert.ok(svg.includes('Stale · 2026-09-15 12:00 UTC'));
  assert.ok(svg.includes('No opted-in reports in this period'));
  assert.ok(svg.includes('Snapshot freshness is relative to generation time.'));
  assert.ok(!svg.includes('>(UTC)</text>'));
});


test('views badge retains the source period, count and collection time', () => {
  const data = sanitizeAnalytics(history, usage);
  const svg = renderGithubViewsBadge(data, { now: Date.parse(history.updatedAt) });
  assert.match(svg, /aria-label="GitHub views \/ 1d: 20"/);
  assert.match(svg, /2026-09-14 to 2026-09-14 UTC/);
  assert.match(svg, /Source: 2026-09-15 12:00 UTC/);
  assert.match(svg, /^<svg\b[^>]* height="20"/);
  assert.ok(!svg.includes('private-'));
});

test('views badge preserves old sources and exposes stale or undated values', () => {
  const data = sanitizeAnalytics(history, usage);
  data.snapshots.push({ collectedAt: '2026-09-15T16:00:00Z', repository: { stars: 21 } });
  assert.match(renderGithubViewsBadge(data, { now: Date.parse('2026-09-15T16:00:00Z') }), /20 · stale/);
  data.snapshots[0].sourceCollectedAt.views = null;
  assert.match(renderGithubViewsBadge(data), /20 · undated/);
  assert.match(renderGithubViewsBadge(data), /fill="#92400e"/);
});

test('views badge distinguishes a real zero from an unavailable source', () => {
  const data = sanitizeAnalytics(history);
  data.snapshots[0].views.count = 0;
  assert.match(renderGithubViewsBadge(data, { now: Date.parse(history.updatedAt) }), /GitHub views \/ 1d: 0"/);
  data.snapshots[0].views = null;
  assert.match(renderGithubViewsBadge(data), /GitHub views \/ window: Unavailable/);
});

test('npm badges total the archive and the latest source window without shields.io', () => {
  const data = sanitizeAnalytics({ ...history, snapshots: [{ collectedAt: '2026-09-15T12:00:00Z', npm: { start: '2026-09-13', end: '2026-09-14', downloads: [{ day: '2026-09-13', downloads: 5 }, { day: '2026-09-14', downloads: 7 }] } }], daily: { npm: { '2026-08-20': { downloads: 1000 }, '2026-09-13': { downloads: 5 }, '2026-09-14': { downloads: 7 } } } });
  const now = Date.parse(history.updatedAt);
  const total = renderNpmDownloadsBadge(data, { now });
  assert.match(total, /aria-label="npm downloads: 1,012"/);
  assert.match(total, /2026-08-20 to 2026-09-14 UTC/);
  assert.match(total, /fill="#CB3837"/);
  assert.match(renderNpmDownloadsBadge(data, { now, period: 'window' }), /aria-label="npm downloads \/ 2d: 12"/);
  assert.match(renderNpmDownloadsBadge(data, { now: now + 4 * 60 * 60 * 1000 }), /1,012 · stale/);
});

test('npm badges report a missing or incomplete source as unavailable, never zero', () => {
  const data = sanitizeAnalytics(history);
  assert.match(renderNpmDownloadsBadge(data), /npm downloads: Unavailable/);
  assert.match(renderNpmDownloadsBadge(data, { period: 'window' }), /npm downloads \/ window: Unavailable/);
  data.daily.npm = { '2026-09-13': { downloads: 5 }, '2026-09-14': { downloads: null } };
  assert.match(renderNpmDownloadsBadge(data), /npm downloads: Unavailable/);
});
