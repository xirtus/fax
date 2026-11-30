import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename } from 'node:path'
import { MAX_ARTIFACT_SIZE, MAX_ARTIFACT_CHUNK } from './public/artifact-limits.js'

export async function uploadFile(client, projectId, file, { id, signal, expected, started } = {}) {
  if (!file) throw new Error('Provide a local file to upload.')
  const local = await lstat(file)
  if (!local.isFile()) throw new Error('Choose a regular file.')
  if (local.size > MAX_ARTIFACT_SIZE) throw new Error(`Choose a file no larger than ${MAX_ARTIFACT_SIZE / 1024 ** 3} GiB.`)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  const sha256 = hash.digest('hex')
  if (expected && (expected.size !== local.size || expected.sha256 !== sha256)) {
    throw new Error('The file does not match its recorded size and SHA-256.')
  }
  const metadata = { projectId, name: basename(file), size: local.size, sha256 }
  const status = itemId => client.api({ action: 'artifact_status', id: itemId }, { signal })
  let item = id ? await status(id) : await client.api({ action: 'artifact_begin', ...metadata }, { signal })
  if (!/^[0-9a-f-]{36}$/.test(item.id) || item.projectId !== projectId ||
      item.size !== local.size || item.sha256 !== sha256) {
    throw new Error('The file does not match the existing upload.')
  }
  started?.(item)
  let retries = 0
  while (item.offset < item.size) {
    const offset = item.offset
    const length = Math.min(MAX_ARTIFACT_CHUNK, item.size - offset)
    try {
      const response = await client.request(`/artifacts/${item.id}`, {
        method: 'PUT', duplex: 'half', signal,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(length), 'Upload-Offset': String(offset) },
        body: createReadStream(file, { start: offset, end: offset + length - 1, signal }),
      })
      const next = await response.json()
      if (next.id !== item.id || next.offset !== offset + length) throw new Error('Unexpected upload offset.')
      item = next
      retries = 0
    } catch (error) {
      signal?.throwIfAborted()
      if (retries++ >= 2) throw error
      item = await status(item.id)
    }
  }
  if (item.complete) return item
  try {
    return await client.api({ action: 'artifact_complete', id: item.id }, { signal, timeout: 120_000 })
  } catch (error) {
    signal?.throwIfAborted()
    const confirmed = await status(item.id)
    if (confirmed.complete) return confirmed
    throw error
  }
}
