import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { faxClient } from './client.mjs'
import { workerChildEnvironment } from './scripts/child-process.mjs'

const exec = promisify(execFile)
const artifactId = value => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)
const sha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const maxImage = 2 * 1024 ** 3

export async function verifyImageRun(client, projectId, id, { signal } = {}) {
  const { run } = await client.api({ action: 'operations', op: 'image_run', projectId, id }, { signal })
  if (run?.id !== id || run.status !== 'passed' || run.currentProof !== true ||
      !sha256(run.digest) || !artifactId(run.artifacts?.bootImage) || !artifactId(run.artifacts?.receipt)) {
    throw new Error('The run needs current passing proof and an attached boot image and build receipt.')
  }
  return run
}

async function readReceipt(client, id) {
  const response = await client.request(`/artifacts/${id}`)
  const parts = []
  let size = 0
  for await (const part of response.body) {
    size += part.byteLength
    if (size > 512 * 1024) throw new Error('The build receipt exceeds 512 KiB.')
    parts.push(Buffer.from(part))
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}

async function saveImage(client, id, output, expected) {
  const response = await client.request(`/artifacts/${id}`, { timeout: 30 * 60_000 })
  const hash = createHash('sha256')
  let seen = 0
  const check = new Transform({
    transform(chunk, _encoding, callback) {
      seen += chunk.length
      if (seen > expected.size) return callback(new Error('The boot image is larger than its receipt.'))
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  await pipeline(response.body, check, createWriteStream(output, { flags: 'wx', mode: 0o600 }))
  if (seen !== expected.size || hash.digest('hex') !== expected.sha256) {
    throw new Error('The downloaded boot image failed its receipt check.')
  }
}

async function invokeSigner(bin, args) {
  try {
    await exec(bin, args, { env: workerChildEnvironment(), maxBuffer: 64 * 1024, timeout: 180_000, windowsHide: true })
  } catch {
    throw new Error(`The local SexOS release tool could not ${args[0]} the package.`)
  }
}

export async function signImage(client, {
  projectId, runId, version, output, signer, privateKey, publicKey, invoke = invokeSigner,
}) {
  if (!artifactId(projectId) || !artifactId(runId) || typeof version !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(version) || BigInt(version) > 2n ** 64n - 1n ||
      [output, signer, privateKey, publicKey].some(path => typeof path !== 'string' || !isAbsolute(path))) {
    throw new Error('Supply project and run IDs, a valid release version and absolute local paths.')
  }
  for (const path of [signer, privateKey, publicKey]) {
    if (!(await lstat(path)).isFile()) throw new Error('The release tool and key paths must identify regular files.')
  }
  if (await lstat(output, { throwIfNoEntry: false }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })) throw new Error('Choose a new release output directory.')
  const run = await verifyImageRun(client, projectId, runId)
  const receipt = await readReceipt(client, run.artifacts.receipt)
  const image = receipt?.image
  const entries = run.manifest.entries.map(({ repo, ref, head }) => ({ repo, ref, head }))
  if (receipt?.id !== runId || receipt.digest !== run.digest || receipt.baseHead !== run.manifest.baseHead ||
      JSON.stringify(receipt.entries) !== JSON.stringify(entries) || receipt.checks?.['boot-image'] !== true ||
      image?.name !== 'sexos-boot.img' || !sha256(image.sha256) ||
      !Number.isSafeInteger(image.size) || image.size < 512 || image.size > maxImage || image.size % 512 !== 0) {
    throw new Error('The build receipt does not match the pinned boot image.')
  }

  const temp = await mkdtemp(join(dirname(output), '.fax-sign-'))
  try {
    const target = join(temp, image.name)
    await saveImage(client, run.artifacts.bootImage, target, image)
    await invoke(signer, ['sign', privateKey, version, target, temp])
    await invoke(signer, ['verify', publicKey, temp])
    const latest = await verifyImageRun(client, projectId, runId)
    if (latest.digest !== run.digest || latest.artifacts.bootImage !== run.artifacts.bootImage ||
        latest.artifacts.receipt !== run.artifacts.receipt) {
      throw new Error('The current image proof changed while preparing the release.')
    }
    const release = { projectId, runId, digest: run.digest, version, image }
    await writeFile(join(temp, 'fax-release.json'), JSON.stringify(release, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' })
    await rename(temp, output)
    return release
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  async function main() {
    const [projectId, runId, version, output, ...extra] = process.argv.slice(2)
    if (!projectId || projectId === '--help') {
      console.log('Usage: node fax-sign-image.mjs PROJECT RUN VERSION /absolute/release-dir')
      return
    }
    if (extra.length) throw new Error('Run with --help for usage.')
    const release = await signImage(faxClient(), {
      projectId, runId, version, output, signer: process.env.FAX_RELEASE_SIGNER,
      privateKey: process.env.FAX_RELEASE_KEY, publicKey: process.env.FAX_RELEASE_PUBLIC_KEY,
    })
    console.log(`Verified signed release ${release.version} for image run ${release.runId}.`)
  }
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
