#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, readFile, realpath, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { faxClient } from './client.mjs';
import { verifyImageRun } from './fax-sign-image.mjs';
import { launchWorkerChild, stopWorkerChild } from './scripts/child-process.mjs';

const usage = `Project Fax x17 adapter
  fax-x17.mjs claim PROJECT
  fax-x17.mjs PROJECT LEASE status | sysinfo | screenshot
  fax-x17.mjs PROJECT LEASE hold
  fax-x17.mjs PROJECT LEASE ota_run RUN RELEASE_DIR
  fax-x17.mjs PROJECT LEASE boot_run RUN
  fax-x17.mjs PROJECT LEASE ota_push RELEASE_DIR
  fax-x17.mjs PROJECT LEASE hotswap SERVER ELF
  fax-x17.mjs PROJECT LEASE restart
  fax-x17.mjs PROJECT LEASE release [NOTE]

Use node to run the command. Set FAX_URL, FAX_TOKEN, FAX_X17_CLAIM,
and an absolute FAX_TETHER_BIN. FAX_TETHER_CONTROL_PORT defaults to 7179.`;

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const capabilities = ['Observe', 'Dev', 'Full Control'];
const releaseFiles = ['sexos-update.txt', 'sexos-update.sig', 'sexos-boot.img'];
const outputLimit = 24 * 1024 ** 2;
const childEnvNames = ['PATH', 'SYSTEMROOT', 'WINDIR', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL'];

function requireId(value, label) {
  if (!idPattern.test(value ?? '')) throw new Error(`Provide the ${label} ID.`);
  return value;
}

async function localPath(value, type) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`Provide an absolute ${type} path.`);
  return realpath(value);
}

async function commandSpec(command, args) {
  switch (command) {
    case 'status':
    case 'sysinfo':
    case 'screenshot':
      if (!args.length) return { method: command, params: {}, timeout: 35_000, tier: 0 };
      break;
    case 'hold':
      if (!args.length) return { tier: 0 };
      break;
    case 'boot_run':
      if (args.length === 1) return { method: 'sysinfo', runId: requireId(args[0], 'image run'),
        params: { boot_proof: true }, timeout: 35_000, tier: 0 };
      break;
    case 'ota_run':
    case 'ota_push': {
      const pinned = command === 'ota_run';
      if (args.length !== (pinned ? 2 : 1)) break;
      const runId = pinned ? requireId(args[0], 'image run') : undefined;
      const dir = await localPath(args.at(-1), 'signed release directory');
      if (!(await stat(dir)).isDirectory()) throw new Error('Choose the signed release directory.');
      for (const name of releaseFiles) {
        const file = await stat(join(dir, name));
        if (!file.isFile() || file.size === 0) throw new Error(`Provide the signed release file ${name}.`);
      }
      return { method: 'ota_push', runId, params: { dir, apply: true }, timeout: 50 * 60_000, tier: 2, mutation: true };
    }
    case 'hotswap': {
      if (args.length !== 2 || !/^(?:[a-z][a-z0-9_-]{0,39}|[1-9]\d{0,8})$/i.test(args[0])) break;
      const path = await localPath(args[1], 'ELF');
      if (!(await stat(path)).isFile()) throw new Error('Choose a regular ELF file.');
      const fd = await open(path, 'r');
      try {
        const magic = Buffer.alloc(4);
        const { bytesRead } = await fd.read(magic, 0, magic.length, 0);
        if (bytesRead !== 4 || !magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) throw new Error('Choose an ELF file.');
      } finally {
        await fd.close();
      }
      return { method: 'hotswap', params: { server: args[0], local_path: path }, timeout: 11 * 60_000, tier: 1, mutation: true };
    }
    case 'restart':
      if (!args.length) return { method: 'console', params: { line: 'restart', timeout_ms: 30_000 }, timeout: 45_000, tier: 2, mutation: true };
      break;
    case 'release':
      if (args.length <= 1 && (args[0]?.length ?? 0) <= 1000) return { note: args[0], tier: 0 };
      break;
  }
  throw new Error('Choose an allowed x17 operation and its exact arguments. Run with --help.');
}

async function stagePinnedRelease(client, projectId, spec, scratch, signal) {
  const { runId, params: { dir } } = spec;
  const sidecar = join(dir, 'fax-release.json');
  const metadata = await lstat(sidecar);
  if (!metadata.isFile() || metadata.size > 8192) throw new Error('Provide a regular Fax release receipt.');
  const receipt = JSON.parse(await readFile(sidecar, { encoding: 'utf8', signal }));
  const pinned = await verifyImageRun(client, projectId, runId, { signal });
  const image = await client.api({ action: 'artifact_status', id: pinned.artifacts.bootImage }, { signal });
  if (receipt?.projectId !== projectId || receipt.runId !== runId || receipt.digest !== pinned.digest ||
      receipt.image?.sha256 !== image.sha256 || receipt.image?.size !== image.size ||
      !image.complete || image.projectId !== projectId || image.name !== 'sexos-boot.img') {
    throw new Error('This release does not match the verified image run.');
  }
  for (const name of releaseFiles) {
    const source = join(dir, name);
    const file = await lstat(source);
    const expected = name === 'sexos-boot.img' ? image.size : 16384;
    if (!file.isFile() || !file.size || file.size > expected ||
        (name === 'sexos-boot.img' && file.size !== expected)) {
      throw new Error('The release files differ from the verified image package.');
    }
    await copyFile(source, join(scratch, name), constants.COPYFILE_EXCL);
    signal.throwIfAborted();
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(join(scratch, image.name), { signal })) hash.update(chunk);
  if (hash.digest('hex') !== image.sha256) throw new Error('The local boot image failed its Fax digest check.');
  const signedIndex = await readFile(join(scratch, 'sexos-update.txt'), { encoding: 'utf8', signal });
  const index = signedIndex.split(/\r?\n/);
  if (!index.includes(`sha256=${image.sha256}`) || !index.includes(`bytes=${image.size}`) ||
      !index.includes(`version=${receipt.version}`) || !index.includes('image=sexos-boot.img')) {
    throw new Error('The signed index does not name the pinned image and release version.');
  }
  const current = await verifyImageRun(client, projectId, runId, { signal });
  if (current.digest !== pinned.digest || current.artifacts.bootImage !== pinned.artifacts.bootImage) {
    throw new Error('The image run changed before Tether could start.');
  }
}

async function bridgeConfig(env) {
  const portText = env.FAX_TETHER_CONTROL_PORT || '7179';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('FAX_TETHER_CONTROL_PORT must be a valid loopback TCP port.');
  }
  const bin = await localPath(env.FAX_TETHER_BIN, 'FAX_TETHER_BIN');
  if (!(await stat(bin)).isFile()) throw new Error('FAX_TETHER_BIN must name the trusted local bridge executable.');
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => childEnvNames.includes(name.toUpperCase())));
  const leaseKey = env.FAX_TETHER_LEASE_KEY;
  if (leaseKey && !/^[A-Za-z0-9_-]{43}$/.test(leaseKey)) {
    throw new Error('FAX_TETHER_LEASE_KEY must be a 43-character base64url key.');
  }
  return { bin, port, childEnv, leaseKey };
}

class BridgeError extends Error {
  constructor(message, uncertain = false) {
    super(message);
    this.uncertain = uncertain;
  }
}

async function tetherCall(bridge, caller, method, params, timeout, parentSignal, authenticated = false) {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(timeout)]);
  signal.throwIfAborted();
  const args = ['call', method, JSON.stringify(params), '--control-port', String(bridge.port), '--caller', caller];
  const env = authenticated ? { ...bridge.childEnv, TETHER_FAX_LEASE_KEY: bridge.leaseKey } : bridge.childEnv;
  const child = launchWorkerChild(bridge.bin, args, { env });
  const chunks = [];
  let length = 0;
  let stopped;
  function stop(reason) {
    if (!stopped) {
      stopped = reason;
      stopWorkerChild(child);
    }
  }
  const abort = () => stop(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  child.stdin.on('error', () => {});
  child.stdin.end();
  child.stderr.resume();
  child.stdout.on('data', chunk => {
    if (stopped) return;
    length += chunk.length;
    if (length > outputLimit) stop(new BridgeError('Tether exceeded the response size limit.', true));
    else chunks.push(chunk);
  });
  try {
    const code = await new Promise((ok, reject) => {
      child.once('error', reject);
      child.once('close', ok);
    });
    if (stopped) throw stopped;
    if (code !== 0) throw new BridgeError('The local Tether bridge could not complete the call.', true);
    let reply;
    try {
      reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new BridgeError('Tether did not return a complete JSON reply.', true);
    }
    if (reply?.ok === false) {
      const error = typeof reply.error?.code === 'string' && /^[a-z0-9_]{1,40}$/.test(reply.error.code) ? reply.error.code : 'rpc_error';
      const rejected = ['capability_denied', 'bad_args', 'fax_auth_required', 'fax_guard_disabled',
        'fax_reservation_busy', 'fax_reservation_required'];
      throw new BridgeError(`Tether refused the operation (${error}).`, !rejected.includes(error));
    }
    if (reply?.ok !== true || !Object.hasOwn(reply, 'result')) throw new BridgeError('Tether returned an invalid reply.', true);
    return reply.result;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    if (signal.aborted) {
      throw new BridgeError('Tether call stopped before a verified response.', true);
    }
    throw new BridgeError('The trusted Tether executable could not be started.', true);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function confirmedStatus(bridge, caller, signal, tier, allowOwnLease = false) {
  const status = await tetherCall(bridge, caller, 'status', {}, 8_000, signal);
  if (status?.connected === false) throw new BridgeError('Tether reports that x17 is disconnected.', true);
  if (status?.connected !== true || typeof status.kill_switch !== 'boolean'
      || typeof status.active_lease !== 'string' || !capabilities.includes(status.capability)) {
    throw new BridgeError('Tether did not provide a complete device status.', true);
  }
  if (status.kill_switch) throw new BridgeError('Tether’s kill switch is active.');
  if (status.active_lease && !(allowOwnLease && status.active_lease.startsWith(caller + ':'))) {
    throw new BridgeError('Tether already has a hardware lease holder.');
  }
  if (capabilities.indexOf(status.capability) < tier) throw new BridgeError(`Tether must permit ${capabilities[tier]} for this operation.`);
  return status;
}

function assertReservation(status, caller, session) {
  if (status.fax_guarded !== true || status.fax_session !== session || status.fax_reservation !== caller) {
    throw new BridgeError('Tether lost the active Fax reservation.', true);
  }
}

function verifyMutation(command, reply) {
  if (command === 'restart' && (reply?.code !== 0 || reply.still_running === true)) {
    throw new BridgeError('Tether did not confirm that restart finished.', true);
  }
  if (['ota_push', 'ota_run'].includes(command) && !['written', 'current'].includes(reply?.state)) {
    throw new BridgeError('Tether did not confirm a verified OTA result.', true);
  }
  if (command === 'hotswap' && (!Number.isInteger(reply?.pd) || !Number.isInteger(reply?.bytes) || reply.bytes <= 0)) {
    throw new BridgeError('Tether did not confirm the completed hotswap.', true);
  }
}

function operation(client, op, fields, timeout) {
  const body = { action: 'operations', op, ...fields };
  if (timeout === undefined) return client.api(body);
  return client.request('/api', {
    method: 'POST', timeout, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(response => response.json());
}

export function claimX17(client, projectId) {
  return operation(client, 'x17_claim', { projectId: requireId(projectId, 'project') });
}

async function acquireLocalLock(name) {
  const lock = join(tmpdir(), `project-fax-x17-${name}.lock`);
  let handle;
  try {
    handle = await open(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another local adapter call already holds this Fax lease.', { cause:error });
    throw error;
  }
  return async () => {
    await handle.close();
    await unlink(lock);
  };
}

export async function runX17(client, { projectId, id, command, args = [], env = process.env, signal = new AbortController().signal, renewalMs = 10_000 }) {
  requireId(projectId, 'project');
  requireId(id, 'lease');
  const claim = env.FAX_X17_CLAIM;
  if (!/^[A-Za-z0-9_-]{43}$/.test(claim ?? '')) throw new Error('Set FAX_X17_CLAIM to the active lease claim.');
  const spec = await commandSpec(command, args);
  const bridge = await bridgeConfig(env);
  const holding = command === 'hold';
  const unlock = await acquireLocalLock(holding ? id + '-hold' : id);
  const caller = `fax-${id.replaceAll('-', '').slice(0, 20)}`;
  const fields = { projectId, id, claim };
  const controller = new AbortController();
  const scoped = AbortSignal.any([signal, controller.signal]);
  let timer;
  let expiry;
  let renewBy;
  let inFlight;
  let current = false;
  let attemptedMutation = false;
  let reconcileAttempted = false;
  let releaseScratch;
  let unlockHolder;
  let armed = false;
  let guardSession;

  async function reserve(remaining) {
    const ttl = Math.min(45_000, Math.floor(remaining));
    if (ttl < 1000) throw new BridgeError('The x17 window is too close to expiring.');
    const proof = await tetherCall(bridge, caller, 'fax_reserve', { ttl_ms: ttl, session: guardSession }, 8_000, scoped, true);
    if (proof?.caller !== caller) throw new BridgeError('Tether did not confirm the Fax reservation.', true);
  }

  function renew() {
    if (inFlight) return inFlight;
    const sentAt = performance.now();
    inFlight = operation(client, 'x17_renew', fields, 8_000).then(async lease => {
      const remaining = Number.isFinite(lease.remainingMs)
        ? lease.remainingMs - (performance.now() - sentAt)
        : Math.min(lease.expiresAt, lease.deadlineAt) - Date.now();
      if (lease.status !== 'active' || !Number.isFinite(remaining) || remaining <= 0) {
        throw new Error('Fax did not confirm an unexpired x17 window.');
      }
      renewBy = performance.now() + remaining;
      clearTimeout(expiry);
      expiry = setTimeout(() => controller.abort(new Error('The Fax x17 window reached its deadline.')), remaining);
      current = true;
      if (armed) await reserve(remaining);
      return lease;
    }).catch(error => {
      controller.abort(error);
      throw error;
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  }

  async function interrupt(note) {
    reconcileAttempted = true;
    clearInterval(timer);
    await inFlight?.catch(() => {});
    try {
      await operation(client, 'x17_interrupt', { ...fields, note }, 8_000);
    } catch {
      const state = await operation(client, 'state', { projectId }, 8_000).catch(() => null);
      if (!state?.x17?.requests?.some(request => request.id === id && request.status === 'reconcile')) {
        throw new Error('Fax could not record the interruption. Check the queue and reconcile x17 before any further device work.');
      }
    }
  }

  async function performCall() {
    if (!spec.mutation) return tetherCall(bridge, caller, spec.method, spec.params, spec.timeout, scoped);
    attemptedMutation = true;
    const monitor = new AbortController();
    const monitorSignal = AbortSignal.any([scoped, monitor.signal]);
    let checking = false;
    const statusTimer = setInterval(async () => {
      if (checking || monitorSignal.aborted) return;
      checking = true;
      try {
        const status = await confirmedStatus(bridge, caller, monitorSignal, spec.tier, true);
        assertReservation(status, caller, guardSession);
      } catch (error) {
        if (!monitorSignal.aborted) controller.abort(error);
      } finally {
        checking = false;
      }
    }, renewalMs);
    try {
      return await tetherCall(bridge, caller, spec.method, spec.params, spec.timeout, scoped, true);
    } finally {
      clearInterval(statusTimer);
      monitor.abort();
    }
  }

  try {
    scoped.throwIfAborted();
    if (command === 'release') {
      try { unlockHolder = await acquireLocalLock(id + '-hold'); }
      catch (error) {
        if (error.cause?.code === 'EEXIST') throw new Error('Stop the x17 hold command before releasing its window.');
        throw error;
      }
    }
    await renew();
    scoped.throwIfAborted();
    let checkingHold = false;
    timer = setInterval(async () => {
      if (checkingHold) return;
      checkingHold = true;
      try {
        await renew();
        if (holding && armed) {
          assertReservation(await confirmedStatus(bridge, caller, scoped, spec.tier, true), caller, guardSession);
        }
      } catch (error) {
        controller.abort(error);
      } finally {
        checkingHold = false;
      }
    }, renewalMs);
    const status = await confirmedStatus(bridge, caller, scoped, spec.tier, holding);
    scoped.throwIfAborted();
    if (command === 'status') return status;
    if ((spec.mutation || holding || command === 'release') && status.fax_reservation && status.fax_reservation !== caller) {
      throw new BridgeError('Tether holds a different Fax reservation.');
    }
    const guard = spec.mutation || holding || (command === 'release' && status.fax_guarded === true);
    if (guard && (status.fax_guarded !== true || !bridge.leaseKey)) {
      throw new BridgeError('Device changes require a guarded Tether bridge and FAX_TETHER_LEASE_KEY.');
    }
    const lease = await renew();
    scoped.throwIfAborted();
    if (lease.bridgeSession && status.fax_session !== lease.bridgeSession) {
      throw new BridgeError('The guarded Tether session changed during this window.', true);
    }
    if (command === 'ota_push' && lease.imageRun) throw new Error('Use ota_run for this window’s exact image run.');
    if (spec.runId) {
      if (lease.buildId !== spec.runId) throw new Error('The x17 lease was issued for a different image run.');
      if (command === 'ota_run') {
        releaseScratch = await mkdtemp(join(tmpdir(), 'fax-x17-release-'));
        await stagePinnedRelease(client, projectId, spec, releaseScratch, scoped);
        spec.params.dir = releaseScratch;
        await confirmedStatus(bridge, caller, scoped, spec.tier);
        scoped.throwIfAborted();
      }
    }
    if (guard) {
      guardSession = status.fax_session;
      if (typeof guardSession !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(guardSession)) {
        throw new BridgeError('Tether did not identify the guarded session.', true);
      }
      await inFlight;
      const latest = await renew();
      if (latest.bridgeSession && latest.bridgeSession !== guardSession) {
        throw new BridgeError('The guarded Tether session changed during this window.', true);
      }
      await reserve(renewBy - performance.now());
      const proof = await operation(client, 'x17_bind', { ...fields, session: guardSession }, 8_000);
      if (proof?.session !== guardSession) throw new BridgeError('Fax did not confirm the guarded session binding.', true);
      armed = true;
      scoped.throwIfAborted();
    }
    if (holding) {
      await once(scoped, 'abort');
      scoped.throwIfAborted();
    }
    if (command === 'release') {
      clearInterval(timer);
      await inFlight;
      if (armed) {
        const proof = await tetherCall(bridge, caller, 'fax_release', {}, 8_000, scoped, true);
        if (proof?.released !== true) throw new BridgeError('Tether did not release the Fax reservation.', true);
      }
      return await operation(client, 'x17_release', { ...fields, note: spec.note });
    }
    if (command === 'boot_run') {
      const run = await verifyImageRun(client, projectId, spec.runId, { signal: scoped });
      const image = await client.api({ action:'artifact_status', id:run.artifacts.bootImage }, { signal: scoped });
      const maxSteps = Math.ceil(image.size / (1024 * 1024)) + 1;
      for (let step = 0; step < maxSteps; step++) {
        const { boot_image: boot } = await performCall();
        scoped.throwIfAborted();
        if (boot?.state === 'hashing') continue;
        if (boot?.state !== 'ready') throw new Error('Tether did not report the running boot image.');
        if (boot.sha256 !== image.sha256 || boot.bytes !== image.size) {
          throw new Error('The x17 is running a different boot image.');
        }
        return await operation(client, 'x17_boot', { ...fields, runId:spec.runId, sha256:boot.sha256, bytes:boot.bytes });
      }
      throw new Error('Tether did not finish hashing the running boot image.');
    }
    const reply = await performCall();
    scoped.throwIfAborted();
    if (attemptedMutation) {
      verifyMutation(command, reply);
      if (command === 'restart') {
        await interrupt('Restart was sent through the Fax adapter. Verify the reconnected device and Tether state before a handoff.');
        return { result: reply, reconciliationRequired: true };
      }
      assertReservation(await confirmedStatus(bridge, caller, scoped, 0), caller, guardSession);
    }
    scoped.throwIfAborted();
    return reply;
  } catch (error) {
    if (holding && signal.aborted && scoped.reason === signal.reason) return { status: 'hold_stopped' };
    if (current && !reconcileAttempted && (attemptedMutation || error.uncertain || scoped.aborted)) {
      await interrupt(`Fax adapter stopped during ${command}; verify Tether and the device before releasing the queue.`);
      const reason = scoped.reason instanceof Error ? scoped.reason : error;
      throw new Error(`${reason.message} The x17 queue needs reconciliation.`);
    }
    throw error;
  } finally {
    clearInterval(timer);
    await inFlight?.catch(() => {});
    clearTimeout(expiry);
    try {
      if (releaseScratch) await rm(releaseScratch, { recursive: true, force: true });
    } finally {
      try { await unlockHolder?.(); }
      finally { await unlock(); }
    }
  }
}

async function main() {
  const [first, second, command, ...args] = process.argv.slice(2);
  if (!first || first === '--help') {
    console.log(usage);
    return;
  }
  const client = faxClient();
  if (first === 'claim') {
    if (command != null) throw new Error('Provide only the project ID when claiming an x17 window.');
    console.log(JSON.stringify(await claimX17(client, second), null, 2));
    return;
  }
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('The x17 command was interrupted.'));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const result = await runX17(client, { projectId: first, id: second, command, args, signal: controller.signal });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
