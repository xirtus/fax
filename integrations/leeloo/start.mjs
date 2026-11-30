import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { startFax } from '../../server.mjs';
import { checkLeelooConfig, createLeelooEntry } from './entry.mjs';

async function readConfig(path) {
  if (!path || !isAbsolute(path)) throw new Error('Use --config with an absolute JSON file path.');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    const cap = 128 * 1024;
    if (!info.isFile() || info.size > cap) throw new Error('The Leeloo configuration must be a regular JSON file up to 128 KiB.');
    const buffer = Buffer.alloc(cap + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > cap) throw new Error('The Leeloo configuration exceeded 128 KiB.');
    try {
      return JSON.parse(buffer.subarray(0, length).toString('utf8'));
    } catch {
      throw new Error('The Leeloo configuration is not valid JSON.');
    }
  } finally {
    await file.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('Usage: node integrations/leeloo/start.mjs --config /absolute/leeloo-fax.json');
    return;
  }
  const rawConfig = await readConfig(values.config);
  const { origin } = checkLeelooConfig(rawConfig);
  const databaseUrl = process.env.FAX_LEELOO_DATABASE_URL;
  if (!databaseUrl) throw new Error('Set FAX_LEELOO_DATABASE_URL to the Passport session reader database URL.');
  const passport = await import('leeloo-multipass').catch(() => {
    throw new Error('Install the pinned integration package with npm ci --prefix integrations/leeloo.');
  });
  // The verifier reads only hashed sessions. Its config initializer requires a
  // storage key, but Fax uses no Passport crypto, migrations, or provider routes.
  passport.configurePassport({
    publicUrl: origin, databaseUrl, storageKey: randomBytes(32).toString('base64url'),
    allowedEmbedOrigins: [], signInUrl: '/login', sessionCookieDomain: '',
  });
  const sessionEntry = await createLeelooEntry(rawConfig, passport);
  const server = await startFax({ sessionEntry });
  server.on('close', () => { void passport.closePool(); });
  server.on('listening', () => console.log('Leeloo Passport entry available at /auth/leeloo on the configured origin.'));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
