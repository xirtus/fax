import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { buildSexOSImage } from '../scripts/sexos-image-driver.mjs'

const exec = promisify(execFile)

test('SexOS driver integrates frozen heads and records the image and check evidence', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'fax-sexos-driver-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const checkout = join(root, 'source')
  const output = join(root, 'output')
  await mkdir(checkout)
  await mkdir(output)
  const git = (args, cwd = checkout) => exec('git', args, { cwd }).then(({ stdout }) => stdout.trim())
  const save = async message => {
    await git(['add', '.'])
    await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message])
    return git(['rev-parse', 'HEAD'])
  }
  await git(['init', '-qb', 'main'])
  await mkdir(join(checkout, 'scripts'))
  await writeFile(join(checkout, 'scripts', 'entrypoint_build.sh'),
    'set -eu\ntest -z "${DEEPSEEK_API_KEY:-}"\ntest -f first\ntest -f second\nmkdir iso_root\ncat first second > iso_root/content\n')
  await writeFile(join(checkout, 'scripts', 'make_boot_image.py'),
    'import pathlib, sys\npathlib.Path(sys.argv[4]).write_bytes(pathlib.Path(sys.argv[2], "content").read_bytes())\n')
  const head0 = await save('base')
  const entries = []
  for (const [index, name] of ['first', 'second'].entries()) {
    await git(['checkout', '--detach', head0])
    await writeFile(join(checkout, name), name)
    const head = await save(name)
    const worktree = join(root, name)
    await git(['worktree', 'add', '--detach', worktree, head])
    entries.push({ repo: 'owner/sexos', ref: `refs/pull/${index + 1}/head`, head, worktree,
      checks: ['sexos-build', 'boot-image'] })
  }
  const baseWorktree = join(root, 'base')
  await git(['worktree', 'add', '--detach', baseWorktree, head0])
  const digest = 'a'.repeat(64)
  const manifest = { version: 1, id: 'image-fixture-1', baseHead: head0, baseRepository: 'owner/sexos',
    digest, baseWorktree, entries }
  await assert.rejects(buildSexOSImage({ ...manifest, id: 'image-invalid', entries: [
    { ...entries[0], checks: ['x17-boot'] },
  ] }, output, join(root, 'invalid.json')), /supports the sexos-build and boot-image checks/)
  const limine = { directory: join(root, 'limine-inputs'), sha256: {} }
  await mkdir(limine.directory)
  for (const file of ['limine', 'limine-bios-cd.bin', 'limine-uefi-cd.bin', 'limine-bios.sys']) {
    await writeFile(join(limine.directory, file), file)
    limine.sha256[file] = createHash('sha256').update(file).digest('hex')
  }
  const proofPath = join(root, 'proof.json')
  const receipt = await buildSexOSImage(manifest, output, proofPath,
    { ...process.env, DEEPSEEK_API_KEY: 'fixture-must-not-enter-build' }, { limine })
  assert.deepEqual(receipt.limine, limine.sha256)
  assert.equal(await readFile(join(baseWorktree, 'limine', 'limine-bios.sys'), 'utf8'), 'limine-bios.sys')
  assert.notEqual(receipt.integrationHead, head0)
  for (const entry of entries) await git(['merge-base', '--is-ancestor', entry.head, receipt.integrationHead], baseWorktree)
  const image = await readFile(join(output, manifest.id, receipt.image.name))
  assert.equal(image.toString(), 'firstsecond')
  assert.equal(receipt.image.sha256, createHash('sha256').update(image).digest('hex'))
  const proof = JSON.parse(await readFile(proofPath, 'utf8'))
  assert.equal(proof.digest, digest)
  assert.deepEqual(proof.results.map(({ head, checks }) => [head, checks.every(check => check.passed)]),
    entries.map(({ head }) => [head, true]))
  const pristine = join(root, 'pristine')
  await git(['worktree', 'add', '--detach', pristine, head0])
  const bad = { ...limine, sha256: { ...limine.sha256, limine: '0'.repeat(64) } }
  await assert.rejects(buildSexOSImage({ ...manifest, id: 'image-bad-limine', baseWorktree: pristine },
    output, join(root, 'bad-proof.json'), process.env, { limine: bad }), /does not match the pinned SHA-256/)

  await git(['checkout', '--detach', head0])
  await writeFile(join(checkout, 'first'), 'conflicting content')
  const competingHead = await save('conflicting candidate')
  const competing = join(root, 'competing')
  await git(['worktree', 'add', '--detach', competing, competingHead])
  const cleanBase = join(root, 'clean-base')
  await git(['worktree', 'add', '--detach', cleanBase, head0])
  const conflictManifest = { ...manifest, id: 'image-conflict', baseWorktree: cleanBase, entries: [entries[0],
    { ...entries[1], head: competingHead, worktree: competing }] }
  const conflictProof = join(root, 'conflict-proof.json')
  const failed = await buildSexOSImage(conflictManifest, output, conflictProof)
  assert.equal(failed.integrationHead, null)
  assert.equal(failed.image, null)
  assert.deepEqual(failed.checks, { 'sexos-build': false, 'boot-image': false })
  const log = await readFile(join(output, conflictManifest.id, 'build.log'), 'utf8')
  assert.match(log, /CONFLICT.*first/)
  assert.match(log, new RegExp(`Merge conflict integrating ${competingHead}`))
  const failedProof = JSON.parse(await readFile(conflictProof, 'utf8'))
  assert.deepEqual(failedProof.results.map(({ head, checks }) => [head, checks.every(check => !check.passed)]),
    [[entries[0].head, true], [competingHead, true]])
})
