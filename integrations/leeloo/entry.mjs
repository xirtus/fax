import { readFile } from 'node:fs/promises';
import { RequestError } from '../../store.mjs';
import { DevicePairing } from './device.mjs';

const PAGE = '/auth/leeloo';
const SCRIPT = '/auth/leeloo.js';
const DEVICE = '/auth/leeloo/device';
const TTL_SECONDS = 300;
const ROLES = new Set(['chat', 'plan', 'code']);
const projectPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const usernamePattern = /^[a-z][a-z0-9_-]{1,31}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;

function only(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(name => names.includes(name));
}

function principal(value) {
  return typeof value === 'string' && value === value.trim() && value.length <= 200
    && /^[\x20-\x7e]+$/.test(value) && !value.includes('*');
}

export function checkLeelooConfig(raw) {
  if (!only(raw, ['origin', 'loginPath', 'enrollments'])) throw new Error('Use the exact Leeloo entry configuration fields.');
  let origin;
  try {
    origin = new URL(raw.origin);
  } catch {
    throw new Error('Configure the exact HTTPS Passport origin.');
  }
  if (origin.protocol !== 'https:' || origin.origin !== raw.origin || origin.hostname.includes('*')) {
    throw new Error('Configure the exact HTTPS Passport origin without a path or wildcard.');
  }
  const loginPath = raw.loginPath ?? '/login';
  if (typeof loginPath !== 'string' || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+\/?$/.test(loginPath)
    || loginPath.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('Configure a same-origin Passport login path.');
  }
  if (!Array.isArray(raw.enrollments) || raw.enrollments.length < 1 || raw.enrollments.length > 200) {
    throw new Error('Configure 1 to 200 explicit Passport project enrollments.');
  }
  const enrollments = new Map();
  for (const binding of raw.enrollments) {
    if (!only(binding, ['principalId', 'projectId', 'username', 'role', 'label'])
      || !principal(binding.principalId)
      || typeof binding.projectId !== 'string' || !projectPattern.test(binding.projectId)
      || typeof binding.username !== 'string' || !usernamePattern.test(binding.username) || binding.username === 'operator'
      || !ROLES.has(binding.role)
      || (binding.label !== undefined && (typeof binding.label !== 'string' || !binding.label.trim() || binding.label.length > 90))) {
      throw new Error('Each Passport enrollment needs an exact principal, project, non-operator Fax username, and Chat, Plan, or Code role.');
    }
    const scopes = enrollments.get(binding.principalId) ?? new Map();
    if (scopes.has(binding.projectId)) throw new Error('A Passport principal can have only one enrollment per project.');
    scopes.set(binding.projectId, {
      projectId: binding.projectId, username: binding.username, role: binding.role,
      label: binding.label?.trim() ?? binding.projectId,
    });
    enrollments.set(binding.principalId, scopes);
  }
  return { origin: origin.origin, host: origin.host, loginPath, enrollments };
}

function sessionCookie(header, name) {
  if (typeof header !== 'string') return null;
  const matches = header.split(';').map(pair => pair.trim()).filter(pair => pair.startsWith(name + '='));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(name.length + 1);
  return secretPattern.test(value) ? value : null;
}

const json = data => ({ contentType: 'application/json; charset=utf-8', body: JSON.stringify(data) });

export async function createLeelooEntry(rawConfig, { leelooSession, SESSION_COOKIE, deviceNow } = {}) {
  const config = checkLeelooConfig(rawConfig);
  if (typeof leelooSession !== 'function' || SESSION_COOKIE !== 'leeloo_session') {
    throw new Error('Load the pinned Leeloo Passport verifier.');
  }
  const [page, script] = await Promise.all([
    readFile(new URL('./page.html', import.meta.url)),
    readFile(new URL('./page.js', import.meta.url)),
  ]);
  const pairing = new DevicePairing(config.origin + PAGE, deviceNow);
  return async function sessionEntry({ req, path, readJson, mintGrant }) {
    if (path !== PAGE && path !== SCRIPT && path !== DEVICE) return null;
    if (req.headers.host !== config.host) throw new RequestError(403, 'Use the configured HTTPS Passport host.');
    if (path === DEVICE) {
      if (req.method !== 'POST') throw new RequestError(405, 'Use POST for device pairing.');
      const payload = await readJson();
      if (only(payload, ['action']) && payload.action === 'start') return json(pairing.start());
      if (only(payload, ['action', 'deviceCode']) && payload.action === 'poll') {
        return json(pairing.poll(payload.deviceCode, mintGrant));
      }
      throw new RequestError(400, 'Choose a device pairing action.');
    }
    if (['GET', 'HEAD'].includes(req.method)) {
      return path === PAGE ? { contentType: 'text/html; charset=utf-8', body: page }
        : { contentType: 'text/javascript; charset=utf-8', body: script };
    }
    if (path !== PAGE || req.method !== 'POST') throw new RequestError(405, 'Use GET or POST for the Leeloo entry.');
    if (req.headers.origin !== config.origin) throw new RequestError(403, 'Open the Fax entry on the Passport origin.');

    const cookie = sessionCookie(req.headers.cookie, SESSION_COOKIE);
    let verified;
    if (cookie) {
      try {
        // The pinned upstream verifier consumes only this one parsed cookie and
        // checks it against Passport's session table. No user headers are accepted.
        verified = await leelooSession({ cookies: { [SESSION_COOKIE]: cookie } });
      } catch {
        throw new RequestError(503, 'Passport session verification is unavailable.');
      }
    }
    const payload = await readJson();
    const actions = { projects: ['action'], exchange: ['action', 'projectId'], approveDevice: ['action', 'projectId', 'userCode'] };
    if (!only(payload, ['action', 'projectId', 'userCode']) || typeof payload.action !== 'string'
      || !Object.hasOwn(actions, payload.action) || !only(payload, actions[payload.action])
      || (payload.action !== 'projects' && (typeof payload.projectId !== 'string' || !projectPattern.test(payload.projectId)))) {
      throw new RequestError(400, 'Choose a Fax project using your verified Passport session.');
    }
    const scopes = principal(verified?.principalId) ? config.enrollments.get(verified.principalId) : null;
    if (payload.action === 'projects') return json({
      signedIn: principal(verified?.principalId), loginPath: config.loginPath,
      projects: scopes ? [...scopes.values()].map(({ projectId, label }) => ({ projectId, label })) : [],
    });
    if (!principal(verified?.principalId)) throw new RequestError(401, 'Sign in to Leeloo Passport first.');
    const binding = scopes?.get(payload.projectId);
    if (!binding) throw new RequestError(403, 'This Passport account has no enrollment for that project.');
    const enrollment = {
      principalId: verified.principalId, projectId: binding.projectId, username: binding.username,
      role: binding.role, ttlSeconds: TTL_SECONDS,
    };
    if (payload.action === 'approveDevice') return json(pairing.approve(payload.userCode, enrollment));
    const { token, expiresAt } = mintGrant(enrollment);
    return json({ token, expiresAt, projectId: binding.projectId });
  };
}
