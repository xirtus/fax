import { createHash, randomBytes, randomInt } from 'node:crypto';
import { RequestError } from '../../store.mjs';

const EXPIRES_SECONDS = 300;
const INTERVAL_SECONDS = 5;
const RATE_WINDOW_MS = 60_000;
const START_LIMIT = 30;
const APPROVAL_LIMIT = 6;
const PENDING_LIMIT = 150;
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const displayPattern = /^[BCDFGHJKLMNPQRSTVWXZ]{5}-?[BCDFGHJKLMNPQRSTVWXZ]{5}$/i;
const devicePattern = /^[A-Za-z0-9_-]{43}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const unavailable = () => new RequestError(404, 'Device pairing is unavailable.');

function wait(seconds = INTERVAL_SECONDS) {
  const error = new RequestError(429, 'Wait before retrying device pairing.');
  error.headers = { 'Retry-After': String(seconds) };
  return error;
}

export class DevicePairing {
  #verificationUri;
  #now;
  #devices = new Map();
  #userCodes = new Map();
  #startTimes = [];
  #approvalTimes = new Map();

  constructor(verificationUri, now = () => performance.now()) {
    this.#verificationUri = verificationUri;
    this.#now = now;
  }

  #remove(key, record) {
    this.#devices.delete(key);
    this.#userCodes.delete(record.userKey);
  }

  #prune(now) {
    for (const [key, record] of this.#devices) {
      if (record.expires <= now) this.#remove(key, record);
    }
    for (const [key, times] of this.#approvalTimes) {
      if (times.at(-1) <= now - RATE_WINDOW_MS) this.#approvalTimes.delete(key);
    }
  }

  start() {
    const now = this.#now();
    this.#prune(now);
    this.#startTimes = this.#startTimes.filter(time => time > now - RATE_WINDOW_MS);
    if (this.#startTimes.length >= START_LIMIT || this.#devices.size >= PENDING_LIMIT) throw wait();
    let userCode, userKey;
    do {
      const letters = Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
      userCode = letters.slice(0, 5) + '-' + letters.slice(5);
      userKey = hash(letters);
    } while (this.#userCodes.has(userKey));
    const deviceCode = randomBytes(32).toString('base64url');
    const key = hash(deviceCode);
    this.#devices.set(key, {
      userKey,
      expires: now + EXPIRES_SECONDS * 1000,
      nextPoll: now + INTERVAL_SECONDS * 1000,
    });
    this.#userCodes.set(userKey, key);
    this.#startTimes.push(now);
    return { deviceCode, userCode, verificationUri: this.#verificationUri, expiresIn: EXPIRES_SECONDS, interval: INTERVAL_SECONDS };
  }

  approve(userCode, enrollment) {
    const now = this.#now();
    this.#prune(now);
    const times = (this.#approvalTimes.get(enrollment.principalId) ?? []).filter(time => time > now - RATE_WINDOW_MS);
    if (times.length >= APPROVAL_LIMIT) {
      throw wait(Math.ceil((times[0] + RATE_WINDOW_MS - now) / 1000));
    }
    times.push(now);
    this.#approvalTimes.set(enrollment.principalId, times);
    if (typeof userCode !== 'string' || !displayPattern.test(userCode)) throw unavailable();
    const userKey = hash(userCode.toUpperCase().replace('-', ''));
    const record = this.#devices.get(this.#userCodes.get(userKey));
    if (!record || record.approval) throw unavailable();
    record.approval = enrollment;
    return { status: 'approved' };
  }

  poll(deviceCode, mintGrant) {
    const now = this.#now();
    this.#prune(now);
    if (typeof deviceCode !== 'string' || !devicePattern.test(deviceCode)) throw unavailable();
    const key = hash(deviceCode);
    const record = this.#devices.get(key);
    if (!record) throw unavailable();
    if (record.nextPoll > now) throw wait(Math.ceil((record.nextPoll - now) / 1000));
    record.nextPoll = now + INTERVAL_SECONDS * 1000;
    if (!record.approval) return { status: 'pending' };

    this.#remove(key, record);
    const { token, expiresAt } = mintGrant(record.approval);
    return { status: 'approved', token, expiresAt, projectId: record.approval.projectId };
  }
}
