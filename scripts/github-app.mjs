import { createPrivateKey, sign } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export const githubToken = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,8192}$/.test(value)

export function validGitHubApp(app) {
  const { clientId, keyFile } = app ?? {}
  return typeof clientId === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(clientId) &&
    typeof keyFile === 'string' && isAbsolute(keyFile)
}

export async function githubAppToken(app, repository, permissions, request) {
  if (!validGitHubApp(app)) throw new Error('Configure a GitHub App client ID and absolute key path')
  const info = await lstat(app.keyFile)
  if (!info.isFile() || info.size > 16 * 1024 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('The GitHub App key must be a private regular PEM file')
  }
  const key = createPrivateKey(await readFile(app.keyFile))
  if (key.asymmetricKeyType !== 'rsa') throw new Error('The GitHub App needs an RSA private key')
  const now = Math.floor(Date.now() / 1000)
  const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url')
  const payload = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 9 * 60, iss: app.clientId })}`
  const jwt = `${payload}.${sign('RSA-SHA256', Buffer.from(payload), key).toString('base64url')}`

  const installation = await request(jwt, `/repos/${repository}/installation`)
  if (!Number.isSafeInteger(installation?.id) || installation.id < 1) throw new Error('GitHub returned an invalid installation ID')
  const body = { repositories: [repository.split('/')[1]], permissions }
  const result = await request(jwt, `/app/installations/${installation.id}/access_tokens`, body)
  const scopedRepo = result?.repositories?.[0]?.full_name
  if (!githubToken(result?.token) || !Array.isArray(result.repositories) || result.repositories.length !== 1 ||
      typeof scopedRepo !== 'string' || scopedRepo.toLowerCase() !== repository || !result.permissions ||
      Object.entries(permissions).some(([permission, level]) => result.permissions[permission] !== level) ||
      Object.entries(result.permissions).some(([permission, level]) => permission === 'metadata'
        ? level !== 'read' : !Object.hasOwn(permissions, permission))) {
    throw new Error('GitHub did not return the requested single-repository credential')
  }
  return result.token
}
