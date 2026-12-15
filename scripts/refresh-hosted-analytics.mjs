import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectSources, mergeHistory } from './collect-repo-analytics.mjs';
import { githubApi, githubClient, publicFiles, publishAnalytics, sanitizeAnalytics } from './publish-repo-analytics.mjs';
import { TELEMETRY_PUBLIC_KEY } from '../src/telemetry-config.mjs';

const repo = 'buidangminh23/codex-mcp-bridge';

async function readHistory(branch) {
  const file = await branch(`repos/${repo}/contents/data.json?ref=analytics`);
  let source = file;
  if (file.encoding === 'none') {
    if (!/^[a-f0-9]{40}$/i.test(file.sha)) throw new Error('Missing analytics history blob SHA.');
    source = await branch(`repos/${repo}/git/blobs/${file.sha}`);
  }
  if (!source.content || (source.encoding && source.encoding !== 'base64')) throw new Error('Missing analytics history content.');
  const bytes = Buffer.from(source.content, 'base64');
  if (file.size !== undefined && bytes.length !== file.size) throw new Error('Incomplete analytics history content.');
  let history;
  try { history = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('Invalid analytics history JSON.'); }
  if (!history || typeof history !== 'object' || Array.isArray(history)) throw new Error('Invalid analytics history document.');
  return history;
}

export async function refreshHostedAnalytics({ env = process.env, api = githubApi, collect = collectSources, fetcher = fetch, directory = path.resolve('public-analytics') } = {}) {
  const branch = githubClient(env.ANALYTICS_BRANCH_TOKEN, api);
  const previous = await readHistory(branch);
  const options = { repo, package: '@minhspark/codex-mcp-bridge' };
  const snapshot = await collect(options, { trafficToken: env.ANALYTICS_TRAFFIC_TOKEN });
  const history = mergeHistory(previous, options, snapshot);
  let usage = previous.usage;
  let usageFailed = false;
  try {
    const response = await fetcher('https://vdbwkowdggtcihixowxi.supabase.co/functions/v1/bridge-stats', {
      headers: { apikey: TELEMETRY_PUBLIC_KEY }, signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Stats unavailable');
    const data = await response.json();
    if (!data.usage || data.errors?.some(row => row.source === 'usage')) throw new Error('Usage unavailable');
    usage = sanitizeAnalytics(history, data.usage).usage;
  } catch { usageFailed = true; }
  const sha = await publishAnalytics(repo, publicFiles(history, usage), branch);
  const ref = await branch(`repos/${repo}/git/ref/heads/analytics`);
  if (ref.object.sha !== sha) throw new Error('Analytics publication changed during verification');
  await mkdir(directory, { recursive: true });
  for (const [name, content] of Object.entries(publicFiles(history, usage))) await writeFile(path.join(directory, name), content);
  return { sha, errors: snapshot.errors, usageFailed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { sha, errors, usageFailed } = await refreshHostedAnalytics();
  console.log(`Published aggregate analytics: ${sha}`);
  for (const error of errors) {
    const status = error.status ? ` (HTTP ${error.status})` : '';
    const hint = [401, 403].includes(error.status) && ['views', 'clones'].includes(error.source) ? ' Check the ANALYTICS_TOKEN repository secret. Use a valid fine-grained token scoped to this repository with Administration read permission.' : '';
    console.error(`::warning::${error.source} was not refreshed${status}; previous data retained.${hint}`);
  }
  if (usageFailed) console.error('::warning::Usage was not refreshed; previous data retained.');
  if (errors.length || usageFailed) process.exitCode = 1;
}
