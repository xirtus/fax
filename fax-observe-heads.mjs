#!/usr/bin/env node
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { faxClient } from './client.mjs';

const CONFIG_MAX = 64 * 1024;
const RESPONSE_MAX = 1024 * 1024;
const GITHUB = 'https://api.github.com';
const idPattern = /^[a-zA-Z0-9_-]{8,80}$/;
const repoPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const branchPattern = /^refs\/heads\/[a-zA-Z0-9._/-]+$/;
const pullPattern = /^refs\/pull\/([1-9][0-9]{0,14})\/head$/;
const fieldsAllowed = (value, fields) => value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key));
const sourceKey = ({ repo, ref }) => `${repo}:${ref}`;
const imageOrder = run => run.sequence ?? run.createdAt;

function oid(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) && !/^0+$/.test(value)
    ? value.toLowerCase() : null;
}

function normalizedSource(value) {
  const { repo, ref } = value ?? {};
  if (typeof repo !== 'string' || !repoPattern.test(repo) || /\/\.{1,2}$/.test(repo)
    || typeof ref !== 'string' || ref.length > 240 || !(branchPattern.test(ref) || pullPattern.test(ref))
    || ref.includes('..') || ref.endsWith('.') || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new Error('Each source needs a repository name and a full branch or pull-request head ref.');
  }
  return { repo: repo.toLowerCase(), ref };
}

export function checkHeadConfig(raw) {
  if (!fieldsAllowed(raw, ['projectId', 'sources', 'requeueMoved'])
    || typeof raw.projectId !== 'string' || !idPattern.test(raw.projectId)
    || !Array.isArray(raw.sources) || raw.sources.length < 1 || raw.sources.length > 40
    || (Object.hasOwn(raw, 'requeueMoved') && typeof raw.requeueMoved !== 'boolean')) {
    throw new Error('Configure a projectId, 1 to 40 sources, and an optional boolean requeueMoved.');
  }
  const seen = new Set();
  const sources = raw.sources.map(value => {
    if (!fieldsAllowed(value, ['repo', 'ref'])) throw new Error('Sources accept only repo and ref.');
    const source = normalizedSource(value);
    const key = sourceKey(source);
    if (seen.has(key)) throw new Error('Configure each repository and ref only once.');
    seen.add(key);
    return source;
  });
  return { projectId: raw.projectId, sources, requeueMoved: raw.requeueMoved ?? false };
}

class ObservationError extends Error {}

async function readGitHub(response) {
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new ObservationError(`GitHub HTTP ${response.status}. The recorded head was kept.`);
  }
  if (!response.body) throw new ObservationError('GitHub returned an empty response.');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > RESPONSE_MAX) {
        await reader.cancel();
        throw new ObservationError('GitHub exceeded the observation response limit.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch {
    throw new ObservationError('GitHub returned invalid JSON.');
  }
}

async function fetchHead(fetcher, token, source) {
  const pull = pullPattern.exec(source.ref)?.[1];
  const repoPath = source.repo.split('/').map(encodeURIComponent).join('/');
  const refPath = source.ref.slice('refs/'.length).split('/').map(encodeURIComponent).join('/');
  const path = pull ? `pulls/${pull}` : `git/ref/${refPath}`;
  const response = await fetcher(`${GITHUB}/repos/${repoPath}/${path}`, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
  });
  const payload = await readGitHub(response);
  const head = oid(pull ? payload?.head?.sha : payload?.object?.sha);
  const baseHead = pull ? oid(payload?.base?.sha) : null;
  const baseRef = pull && typeof payload?.base?.ref === 'string' ? `refs/heads/${payload.base.ref}` : null;
  const reportedRepo = payload?.base?.repo?.full_name;
  const identityMatches = pull
    ? payload?.number === Number(pull) && typeof reportedRepo === 'string' && reportedRepo.toLowerCase() === source.repo
      && ['open', 'closed'].includes(payload?.state)
    : payload?.ref === source.ref && payload?.object?.type === 'commit';
  if (!head || !identityMatches) {
    throw new ObservationError('GitHub did not confirm the exact configured repository, ref, and commit.');
  }
  return { head: pull && payload.state === 'closed' ? null : head, baseHead, baseRef };
}

function operation(client, projectId, op, fields = {}) {
  return client.api({ action: 'operations', op, projectId, ...fields });
}

function observedHeads(state) {
  if (!Array.isArray(state?.images?.heads)) throw new Error('Fax did not return its image head observations.');
  return new Map(state.images.heads.map(value => [sourceKey(value), value.head]));
}

function conflict(error) {
  return error?.status === 409 || /^Fax HTTP 409\b/.test(error?.message ?? '');
}

async function requeueManifest(client, projectId, prior, fetched, current) {
  try {
    let baseHead = oid(prior.manifest?.baseHead);
    if (!baseHead || !Array.isArray(prior.manifest?.entries) || !prior.manifest.entries.length) {
      throw new Error('Fax returned an invalid moved manifest.');
    }
    const baseSource = prior.manifest.baseSource ? normalizedSource(prior.manifest.baseSource) : null;
    if (baseSource) {
      const key = sourceKey(baseSource);
      const observedBase = fetched.get(key)?.head;
      if (!observedBase || current.get(key) !== observedBase) {
        return { status: 'skipped', reason: 'The tracked base lacks a fresh observation.', previousId: prior.id };
      }
      baseHead = observedBase;
    }
    const entries = [];
    let hasPullRequest = false;
    for (const entry of prior.manifest.entries) {
      const source = normalizedSource(entry);
      const key = sourceKey(source);
      const observation = fetched.get(key);
      if (observation?.head === null) {
        return { status: 'skipped', reason: 'A pull request in the manifest has closed.', previousId: prior.id };
      }
      if (!observation || current.get(key) !== observation.head) {
        return { status: 'skipped', reason: 'A manifest source lacks a current, configured observation.', previousId: prior.id };
      }
      if (pullPattern.test(source.ref)) {
        hasPullRequest = true;
        if (baseSource && (source.repo !== baseSource.repo || observation.baseRef !== baseSource.ref)) {
          return { status: 'skipped', reason: 'The PR does not target the tracked base branch.', previousId: prior.id };
        }
        // The PR's base SHA can lag the branch ref; the tracked branch is authoritative.
        if (!baseSource && observation.baseHead !== baseHead) {
          return { status: 'skipped', reason: 'The live PR base does not match the pinned image base.', previousId: prior.id };
        }
      }
      entries.push({ ...source, head: observation.head, checks: entry.checks });
    }
    if (!hasPullRequest && !baseSource) {
      return { status: 'skipped', reason: 'A PR base is needed to confirm that the pinned image base is still current.', previousId: prior.id };
    }
    const queued = await operation(client, projectId, 'image_enqueue', {
      title: prior.title, baseHead, entries, ...(baseSource && { baseSource }), dedupeHistory: true,
    });
    return { status: queued.existing ? 'existing' : 'queued', previousId: prior.id, id: queued.id };
  } catch (error) {
    return {
      status: 'error',
      previousId: prior.id,
      reason: conflict(error) ? 'Fax could not queue the latest manifest against the current heads.'
        : 'Fax could not confirm the moved manifest was requeued.',
    };
  }
}

async function rollForward(client, { projectId }, fetched) {
  let state;
  let current;
  try {
    state = await operation(client, projectId, 'state');
    current = observedHeads(state);
    if (!Array.isArray(state.images.runs)) throw new Error('Fax did not return its image runs.');
  } catch {
    return { status: 'error', reason: 'Fax could not read the current image queue.' };
  }

  const batches = new Map();
  for (const run of state.images.runs) {
    const { baseSource, baseHead, entries } = run.manifest;
    // Entry order determines the order in which the worker merges candidates.
    const key = JSON.stringify([baseSource ? sourceKey(baseSource) : baseHead, entries.map(sourceKey)]);
    const latest = batches.get(key);
    if (!latest || imageOrder(run) > imageOrder(latest)) batches.set(key, run);
  }
  const results = [];
  for (const run of [...batches.values()].sort((a, b) => imageOrder(a) - imageOrder(b))) {
    if (run.moved && ['queued', 'running', 'passed', 'failed'].includes(run.status)) {
      results.push(await requeueManifest(client, projectId, run, fetched, current));
    }
  }
  if (results.length === 0) return { status: 'skipped', reason: 'No moved image manifest is available.' };
  if (results.length === 1) return results[0];
  const status = ['error', 'queued', 'existing', 'skipped'].find(value => results.some(result => result.status === value));
  return { status, results };
}

export async function observeHeads(client, rawConfig, { token, fetcher = fetch } = {}) {
  const config = checkHeadConfig(rawConfig);
  if (token !== undefined && (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{1,512}$/.test(token))) {
    throw new Error('Use a read-only token in FAX_GITHUB_HEADS_TOKEN, or omit it for public sources.');
  }
  const { projectId } = config;
  const state = await operation(client, projectId, 'state');
  const previous = observedHeads(state);
  const observations = [];
  const fetched = new Map();
  for (const source of config.sources) {
    const key = sourceKey(source);
    let result;
    try {
      result = await fetchHead(fetcher, token, source);
    } catch (error) {
      observations.push({
        ...source, status: 'unavailable',
        reason: error instanceof ObservationError ? error.message : 'GitHub could not verify the current head.',
      });
      continue;
    }
    const expectedHead = previous.get(key) ?? null;
    try {
      await operation(client, projectId, 'image_head', { ...source, head: result.head, expectedHead });
      const status = result.head === null ? 'closed' : expectedHead === result.head ? 'unchanged' : 'recorded';
      observations.push({ ...source, head: result.head, expectedHead, status });
      fetched.set(key, result);
    } catch (error) {
      const racing = conflict(error);
      observations.push({
        ...source, head: result.head, status: racing ? 'conflict' : 'error',
        reason: racing ? 'Fax recorded a different head during this observation.' : 'Fax could not confirm recording this head.',
      });
    }
  }
  const complete = fetched.size === config.sources.length;
  const requeue = config.requeueMoved
    ? fetched.size ? await rollForward(client, config, fetched) : { status: 'skipped', reason: 'No configured heads could be confirmed.' }
    : { status: 'disabled' };
  return { projectId, complete, observations, requeue };
}

async function readConfig(path) {
  if (!path || !isAbsolute(path)) throw new Error('Provide --config with an absolute JSON file path.');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const original = await handle.stat();
    if (!original.isFile() || original.size > CONFIG_MAX) throw new Error('The observer config must be a regular JSON file up to 64 KiB.');
    const buffer = Buffer.alloc(CONFIG_MAX + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    if (filled > CONFIG_MAX) throw new Error('The observer config exceeded 64 KiB.');
    try {
      return JSON.parse(buffer.subarray(0, filled).toString('utf8'));
    } catch {
      throw new Error('The observer config is not valid JSON.');
    }
  } finally {
    await handle.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: node fax-observe-heads.mjs --config /abs/observer.json');
    console.log('Use FAX_URL, an operator FAX_TOKEN, and optional read-only FAX_GITHUB_HEADS_TOKEN.');
    return;
  }
  const config = await readConfig(values.config);
  const report = await observeHeads(faxClient(), config, { token: process.env.FAX_GITHUB_HEADS_TOKEN });
  console.log(JSON.stringify(report, null, 2));
  if (!report.complete || report.requeue.status === 'error') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
