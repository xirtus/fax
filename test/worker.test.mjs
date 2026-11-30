import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFaxServer } from '../server.mjs'
import { Store, token as makeToken } from '../store.mjs'

const run = promisify(execFile)
const worker = fileURLToPath(new URL('../scripts/worker.mjs', import.meta.url))
const token = 'test-worker-token'

async function fixture(t, task, provider) {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const fields = JSON.parse(Buffer.concat(chunks))
    requests.push({ path: request.url, headers: request.headers, ...fields })
    const outcome = request.url === '/api'
      ? fields.action === 'claim' ? { task } : {}
      : provider
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(outcome))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  const base = `http://127.0.0.1:${server.address().port}`
  const env = { ...process.env, FAX_URL: base, FAX_TOKEN: token, FAX_DEVICE_LABEL: 'Fixture Mac' }
  return { requests, env, base }
}

function assignment(mode) {
  return {
    id: 'test-task', claim: 'test-claim', projectId: 'project-a', roomId: 'task-room',
    title: 'Build the fixture', body: 'Update the greeting', mode,
    context: [{ author: 'operator', body: 'Earlier context' }],
    roster: [{ username: 'coder', role: 'code', online: true, model: null }],
  }
}

test('OpenAI-compatible worker reports provider model and delegates only allowed task modes', async t => {
  const { requests, env, base } = await fixture(t, assignment('plan'), {
    model: 'observed-provider-model',
    choices: [{ message: { content: JSON.stringify({
      result: 'Here is the plan.',
      tasks: [
        { title: 'Implement greeting', body: 'Edit greeting', agent: 'coder', mode: 'code' },
        { title: 'Inspect hardware', body: 'sysinfo', agent: 'coder', mode: 'device' },
        { title: 'Unassigned work', body: 'Test it', agent: 'missing', mode: 'plan' },
      ],
    }) } }],
  })
  await run(process.execPath, [worker, '--once'], {
    env: { ...env, FAX_WORKER_MODES: 'plan', FAX_PLAN_PROVIDER: 'openai',
      FAX_PLAN_BASE_URL: `${base}/v1`, FAX_PLAN_MODEL: 'model-alias', FAX_PLAN_API_KEY: 'provider-key' },
  })
  assert.equal(requests[0].modelSource, 'configured')
  assert.equal(requests[0].model, 'model-alias')
  assert.equal(requests[0].headers.authorization, `Bearer ${token}`)
  const provider = requests.find(request => request.path === '/v1/chat/completions')
  assert.equal(provider.headers.authorization, 'Bearer provider-key')
  assert.match(provider.messages[1].content, /Earlier context/)
  const delegation = requests.find(request => request.action === 'delegate')
  assert.equal(delegation.parentTaskId, 'test-task')
  assert.equal(delegation.claim, 'test-claim')
  assert.deepEqual(delegation.tasks.map(item => item.mode), ['code'])
  const finished = requests.find(request => request.action === 'finish')
  assert.equal(finished.result, 'Here is the plan.')
  assert.equal(finished.model, 'observed-provider-model')
  assert.equal(finished.modelSource, 'runtime')
})

for (const mode of ['detached', 'branch', 'large patch', 'non-UTF-8 patch', 'ACP branch']) {
  test(`real hub runs approved coding work with ${mode} review`, async t => {
    const acp = mode === 'ACP branch'
    const branchMode = mode === 'branch' || acp
    const largePatch = mode === 'large patch'
    const nonUtf8Patch = mode === 'non-UTF-8 patch'
    const dir = await mkdtemp(join(tmpdir(), 'project-fax-worker-'))
    let store
    let hub
    t.after(async () => {
      if (hub?.listening) {
        await new Promise(resolve => {
          hub.close(resolve)
          hub.closeAllConnections()
        })
      }
      store?.artifacts?.close()
      store?.db.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 5 })
    })
    const source = join(dir, 'source')
    const runner = join(dir, 'dsh.cjs')
    const root = join(dir, 'worktrees')
    await mkdir(source)
    await run('git', ['init', '-qb', 'main'], { cwd: source })
    await run('git', ['config', 'core.autocrlf', 'false'], { cwd: source })
    const repository = 'fixture/fax-project'
    await run('git', ['remote', 'add', 'origin', `https://github.com/${repository}.git`], { cwd: source })
    await writeFile(join(source, 'hello.txt'), 'old\n')
    await run('git', ['add', '.'], { cwd: source })
    await run('git', ['-c', 'user.name=Fax Test', '-c', 'user.email=fax@example.invalid', 'commit', '-qm', 'fixture'],
      { cwd: source })
    await writeFile(runner, `
const { readFileSync, writeFileSync } = require('node:fs')
const assert = require('node:assert/strict')
assert.equal(process.env.FAX_TOKEN, undefined)
assert.equal(process.env.FAX_GITHUB_TOKEN, undefined)
assert.equal(process.env.GH_TOKEN, undefined)
assert.equal(process.env.AWS_SECRET_ACCESS_KEY, undefined)
assert.equal(process.env.SSH_AUTH_SOCK, undefined)
assert.equal(process.env.DEEPSEEK_API_KEY, 'fixture-provider-key')
assert.deepEqual(process.argv.slice(2), [
  'headless', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '--json', '-',
])
const task = readFileSync(0, 'utf8')
if (/Revise the greeting/.test(task)) {
  assert.equal(readFileSync('hello.txt', 'utf8'), 'new\\n')
  writeFileSync('hello.txt', 'revised\\n')
} else {
  assert.match(task, /Update the greeting/)
  writeFileSync('hello.txt', 'new\\n')
}
writeFileSync('new.txt', 'new filename\\n')
if (/large fixture/.test(task)) writeFileSync('large.txt', 'a'.repeat(650000) + '\\n')
if (/encoding fixture/.test(task)) writeFileSync('latin.txt', Buffer.from([0x65, 0xe9, 0x0a]))
console.log(JSON.stringify({ type: 'session', sessionId: 'session-fixture' }))
console.log(JSON.stringify({ type: 'final', sessionId: 'session-fixture', text: 'Greeting updated',
  reason: { kind: 'completed' } }))
`)
    if (acp) await writeFile(runner, `
const { spawnSync } = require('node:child_process')
const { readFileSync, writeFileSync } = require('node:fs')
const { createInterface } = require('node:readline')
const assert = require('node:assert/strict')
for (const name of ['FAX_TOKEN', 'FAX_GITHUB_TOKEN', 'GH_TOKEN', 'DEEPSEEK_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK']) {
  assert.equal(process.env[name], undefined)
}
assert.equal(spawnSync('git', ['symbolic-ref', '-q', 'HEAD']).status, 1)
const sessionId = 'session-fixture'
const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }))
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  const reply = result => send({ id, result })
  if (method === 'initialize') {
    assert.equal(params.clientCapabilities.fs.writeTextFile, false)
    assert.equal(params.clientCapabilities.terminal, false)
    reply({ protocolVersion: 1 })
  }
  if (method === 'session/new') {
    assert.equal(params.cwd, process.cwd())
    assert.deepEqual(params.mcpServers, [])
    reply({ sessionId, models: { currentModelId: 'acp-coder-model' } })
  }
  if (method === 'session/prompt') {
    const text = params.prompt[0].text
    assert.equal(params.sessionId, sessionId)
    assert.match(text, /isolated worktree/)
    if (/Revise the greeting/.test(text)) {
      assert.equal(readFileSync('hello.txt', 'utf8'), 'new\\n')
      writeFileSync('hello.txt', 'revised\\n')
    } else {
      assert.match(text, /Update the greeting/)
      writeFileSync('hello.txt', 'new\\n')
    }
    writeFileSync('new.txt', 'new filename\\n')
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Greeting updated' } } } })
    reply({ stopReason: 'end_turn' })
  }
})
`)

    const admin = makeToken()
    store = new Store(':memory:', admin, { artifactPath: join(dir, 'artifacts') })
    hub = createFaxServer(store)
    hub.listen(0, '127.0.0.1')
    await once(hub, 'listening')
    const hubUrl = `http://127.0.0.1:${hub.address().port}`
    const call = async (action, fields = {}) => {
      const response = await fetch(`${hubUrl}/api`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
        body: JSON.stringify({ action, ...fields }),
      })
      const body = await response.json()
      assert.equal(response.status, 200, JSON.stringify(body))
      return body
    }
    const { projectId, roomId } = await call('create_project', { name: 'Fixture project' })
    if (branchMode) await call('git_config', { projectId, repository, baseBranch: 'main' })
    const planner = await call('register', { username: 'planner', name: 'Planner' })
    const coder = await call('register', { username: 'coder', name: 'Coder' })
    await call('role', { projectId, username: 'planner', role: 'plan' })
    await call('role', { projectId, username: 'coder', role: 'code' })
    const { tasks: [parent] } = await call('delegate', { roomId, tasks: [{
      title: 'Split greeting work', body: 'Delegate the greeting implementation to the coder.',
      agent: 'planner', mode: 'plan',
    }] })
    const provider = await fixture(t, null, {
      model: 'observed-provider-model',
      choices: [{ message: { content: JSON.stringify({
        result: 'Proposed one implementation thread.',
        tasks: [{ title: 'Implement greeting', body: largePatch ? 'Update the greeting with a large fixture' :
          nonUtf8Patch ? 'Update the greeting with an encoding fixture' : 'Update the greeting',
          agent: 'coder', mode: 'code' }],
      }) } }],
    })
    await run(process.execPath, [worker, '--once'], {
      env: { ...process.env, FAX_URL: hubUrl, FAX_TOKEN: planner.token, FAX_WORKER_MODES: 'plan',
        FAX_PLAN_PROVIDER: 'openai', FAX_PLAN_BASE_URL: `${provider.base}/v1`, FAX_PLAN_MODEL: 'alias' },
    })
    let snapshot = (await call('state', { projectId })).project
    assert.equal(snapshot.tasks.find(task => task.id === parent.id).status, 'completed')
    const child = snapshot.tasks.find(task => task.parentTaskId === parent.id)
    assert.equal(child.status, 'pending')
    assert.equal(snapshot.agents.find(agent => agent.username === 'planner').model, 'observed-provider-model')

    const codingEnv = {
      ...process.env, FAX_URL: hubUrl, FAX_TOKEN: coder.token, FAX_WORKER_MODES: 'code', FAX_DSH_BIN: runner,
      FAX_GITHUB_TOKEN: 'fixture-secret', GH_TOKEN: 'another-fixture-secret', DEEPSEEK_API_KEY: 'fixture-provider-key',
      AWS_SECRET_ACCESS_KEY: 'fixture-ambient-cloud-key', SSH_AUTH_SOCK: '/unused/fixture-agent.sock',
      FAX_WORKSPACES: JSON.stringify({ [projectId]: source }), FAX_WORKTREE_ROOT: root,
      FAX_GIT_PROJECTS: branchMode ? JSON.stringify({ [projectId]: { repository, baseBranch: 'main' } }) : '{}',
      FAX_CODE_ACP_COMMAND: acp ? JSON.stringify([runner]) : '',
    }
    let runtimeArgs = []
    const transcript = join(dir, 'artifact-attempts.log')
    if (largePatch) {
      const interceptor = join(dir, 'lose-artifact-reply.cjs')
      await writeFile(interceptor, `
const { appendFileSync } = require('node:fs')
const fetchReal = globalThis.fetch
let lostPut = false
let lostComplete = false
globalThis.fetch = async (url, options) => {
  const response = await fetchReal(url, options)
  const path = new URL(url).pathname
  if (options.method === 'PUT' && path.startsWith('/artifacts/')) {
    appendFileSync(${JSON.stringify(transcript)}, 'PUT ' + path + ' ' + options.headers['upload-offset'] + '\\n')
    if (!lostPut) {
      lostPut = true
      await response.arrayBuffer()
      throw new TypeError('Fixture lost the committed PUT reply')
    }
  } else if (options.body) {
    const message = JSON.parse(options.body)
    if (message.action?.startsWith('artifact_')) {
      appendFileSync(${JSON.stringify(transcript)}, message.action + ' ' + (message.id ?? '') + '\\n')
    }
    if (message.action === 'artifact_complete' && !lostComplete) {
      lostComplete = true
      await response.arrayBuffer()
      return Response.json({}, {status: 502})
    }
  }
  return response
}
`)
      runtimeArgs = ['--import', pathToFileURL(interceptor).href]
    }
    const codeOnce = () => run(process.execPath, [...runtimeArgs, worker, '--once'], { env: codingEnv })
    const independent = join(dir, 'independent-checkout')
    if (branchMode) {
      await run('git', ['clone', '--no-local', '--config', 'core.autocrlf=false', source, independent])
      await run('git', ['remote', 'set-url', 'origin', `https://github.com/${repository}.git`], { cwd: independent })
    }
    await codeOnce()
    assert.equal((await call('state', { projectId })).project.tasks.find(task => task.id === child.id).status, 'pending')
    await call('decide', { taskId: child.id, decision: 'approve' })
    await codeOnce()
    snapshot = (await call('state', { projectId })).project
    const reviewed = snapshot.tasks.find(task => task.id === child.id)
    assert.equal(reviewed.status, 'review')
    assert.equal(reviewed.sessionId, 'session-fixture')
    const roster = snapshot.agents.find(agent => agent.username === 'coder')
    assert.equal(roster.model, acp ? 'acp-coder-model' : null)
    if (acp) assert.equal(roster.modelSource, 'runtime')
    let patch = reviewed.diff
    if (largePatch || nonUtf8Patch) {
      assert.equal(patch, null)
      assert.match(reviewed.diffArtifactId, /^[a-f0-9-]{36}$/)
      const response = await fetch(`${hubUrl}/artifacts/${reviewed.diffArtifactId}`, {
        headers: { authorization: `Bearer ${admin}` },
      })
      assert.equal(response.status, 200)
      const raw = Buffer.from(await response.arrayBuffer())
      patch = raw.toString()
      if (largePatch) {
        assert.ok(raw.length > 650000)
        assert.match(patch, /diff --git a\/large.txt b\/large.txt/)
        const calls = await readFile(transcript, 'utf8')
        assert.equal(calls.match(/artifact_begin/g).length, 1)
        assert.equal(calls.match(/artifact_status/g).length, 2)
        assert.ok(calls.includes(`PUT /artifacts/${reviewed.diffArtifactId} 524288`))
      } else {
        assert.ok(raw.includes(Buffer.from([0x2b, 0x65, 0xe9, 0x0a])))
        assert.ok(!raw.includes(Buffer.from([0xef, 0xbf, 0xbd])))
      }
    } else {
      assert.equal(reviewed.diffArtifactId, null)
    }
    assert.match(patch, /-old\n\+new/)
    assert.match(patch, /\+new filename/)
    assert.equal(await readFile(join(source, 'hello.txt'), 'utf8'), 'old\n')
    assert.equal((await run('git', ['status', '--porcelain'], { cwd: source })).stdout, '')
    assert.equal((await readdir(root)).length, 1)
    assert.equal((await call('decide', { taskId: child.id, decision: 'accept' })).status, 'completed')
    if (branchMode) {
      assert.equal(reviewed.git.runBranch, `fax/${child.id}`)
      assert.match(reviewed.git.bundleArtifactId, /^[a-f0-9-]{36}$/)
      const outsider = await call('register', { username: 'outsider', name: 'Outside the project' })
      const forbidden = await fetch(`${hubUrl}/artifacts/${reviewed.git.bundleArtifactId}`, {
        headers: { authorization: `Bearer ${outsider.token}` },
      })
      assert.equal(forbidden.status, 404)
      await forbidden.body.cancel()
      await assert.rejects(run('git', ['cat-file', '-t', reviewed.git.headSha], { cwd: independent }))
      const reviser = await call('register', { username: 'reviser', name: 'Independent coder' })
      await call('role', { projectId, username: 'reviser', role: 'code' })
      const { id } = await call('git_revise', { taskId: child.id, body: 'Revise the greeting', agent: 'reviser' })
      await call('decide', { taskId: id, decision: 'approve' })
      await run(process.execPath, [worker, '--once'], { env: { ...codingEnv, FAX_TOKEN: reviser.token,
        FAX_WORKSPACES: JSON.stringify({ [projectId]: independent }) } })
      const revision = (await call('state', { projectId })).project.tasks.find(task => task.id === id)
      assert.equal(revision.status, 'review', revision.result)
      assert.equal(revision.agent, 'reviser')
      assert.equal(revision.git.baseSha, reviewed.git.baseSha)
      assert.equal(revision.git.runBranch, reviewed.git.runBranch)
      assert.equal(revision.git.expectedSha, reviewed.git.headSha)
      assert.equal(revision.git.sourceBundleArtifactId, reviewed.git.bundleArtifactId)
      assert.equal((await run('git', ['rev-parse', `${revision.git.headSha}^`], { cwd: independent })).stdout.trim(), reviewed.git.headSha)
      assert.match(revision.diff, /-old\n\+revised/)
    } else {
      assert.equal((await run('git', ['branch', '--list', 'fax/*'], { cwd: source })).stdout, '')
    }
  })
}

test('Tether worker accepts only approved observation methods and passes the caller label', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'project-fax-tether-'))
  t.after(async () => rm(dir, { recursive: true, force: true }))
  const bridge = join(dir, 'tether-bridge.cjs')
  await writeFile(bridge, `
const assert = require('node:assert/strict')
assert.deepEqual(process.argv.slice(2), ['call', 'sysinfo', '{}', '--control-port', '7179', '--caller', 'gemini'])
console.log(JSON.stringify({ id: 1, ok: true, result: { os: 'SexOS' } }))
`)
  const permitted = await fixture(t, { ...assignment('device'), body: 'sysinfo' })
  const env = {
    ...permitted.env, FAX_WORKER_MODES: 'device', FAX_TETHER_BIN: bridge,
    FAX_TETHER_CONTROL_PORT: '7179', FAX_USERNAME: 'gemini',
  }
  await run(process.execPath, [worker, '--once'], { env })
  assert.equal(permitted.requests.find(request => request.action === 'finish').result, '{\n  "os": "SexOS"\n}')

  const forbidden = await fixture(t, { ...assignment('device'), body: 'restart' })
  await assert.rejects(run(process.execPath, [worker, '--once'], { env: { ...env, FAX_URL: forbidden.base } }),
    error => error.code === 1)
  const failure = forbidden.requests.find(request => request.action === 'finish')
  assert.equal(failure.ok, false)
  assert.match(failure.result, /accept exactly status or sysinfo/)
})

test('planning provider limits transfer the full assignment to a configured backup only once', async t => {
  const adminToken = makeToken()
  const store = new Store(':memory:', adminToken)
  t.after(() => store.db.close())
  const admin = store.authenticate(adminToken)
  const call = (action, fields = {}, me = admin) => store.execute(me, { action, ...fields })
  const { projectId, roomId } = call('create_project', { name: 'Quota handoff' })
  const actors = new Map()
  for (const username of ['planner', 'backup']) {
    const { token: credential } = call('register', { username, name: username })
    call('role', { projectId, username, role: 'plan' })
    actors.set(username, credential)
  }
  const body = 'x'.repeat(2500) + ' preserve these constraints'
  const { tasks: [task] } = call('delegate', {
    roomId, tasks: [{ title: 'Planning', body, agent: 'planner', mode: 'plan' }],
  })
  const hub = createFaxServer(store).listen(0, '127.0.0.1')
  const provider = createServer((request, response) => {
    request.resume()
    response.writeHead(429, { 'retry-after': '20' }).end('untrusted provider error text')
  }).listen(0, '127.0.0.1')
  await Promise.all([once(hub, 'listening'), once(provider, 'listening')])
  t.after(() => Promise.all([hub, provider].map(server => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))))
  await run(process.execPath, [worker, '--once'], { env: {
    ...process.env, FAX_URL: `http://127.0.0.1:${hub.address().port}`,
    FAX_TOKEN: actors.get('planner'), FAX_WORKER_MODES: 'plan', FAX_PLAN_PROVIDER: 'openai',
    FAX_PLAN_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`, FAX_PLAN_MODEL: 'fixture',
    FAX_PLAN_FALLBACKS: JSON.stringify({ [projectId]: 'backup' }),
  } })
  const state = call('state', { projectId })
  const original = state.project.tasks.find(entry => entry.id === task.id)
  assert.equal(original.status, 'interrupted')
  assert.match(original.result, /Handed off to @backup.*HTTP 429/)
  assert.doesNotMatch(original.result, /untrusted provider error text/)
  const backup = store.authenticate(actors.get('backup'))
  const replacement = call('claim', { modes: ['plan'] }, backup).task
  assert.equal(replacement.body, body)
  assert.throws(() => call('handoff', {
    taskId: replacement.id, claim: replacement.claim, agent: 'planner',
    reason: 'New rate limit', automatic: true,
  }, backup), { status: 409 })
})

test('Codex planner uses the local CLI protocol with isolated planning flags and evidence-based presence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fax-codex-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const launcher = join(dir, 'codex.cjs')
  await writeFile(launcher, `
const assert = require('node:assert/strict')
const { readFileSync, readdirSync } = require('node:fs')
const args = process.argv.slice(2)
assert.deepEqual(args.slice(0, 3), ['-a', 'never', 'exec'])
assert.equal(args.at(-1), '-')
assert.ok(args.includes('--json') && args.includes('--ephemeral'))
assert.ok(args.includes('--ignore-user-config') && args.includes('--ignore-rules'))
assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
assert.ok(args.includes('mcp_servers={}'))
assert.ok(args.some((arg, i) => arg === '--disable' && args[i + 1] === 'shell_tool'))
assert.equal(process.env.FAX_TOKEN, undefined)
assert.equal(process.env.OPENAI_API_KEY, undefined)
assert.equal(process.env.FAX_CODEX_API_KEY, undefined)
assert.equal(process.env.AWS_SECRET_ACCESS_KEY, undefined)
assert.equal(process.env.SSH_AUTH_SOCK, undefined)
assert.ok(process.cwd().includes('fax-codex-'))
assert.deepEqual(readdirSync(process.cwd()), [])
const incoming = readFileSync(0, 'utf8')
assert.match(incoming, /Plan the Codex fixture/)
const send = event => console.log(JSON.stringify(event))
send({ type: 'thread.started', thread_id: 'codex-fixture-thread' })
if (/launch should fail/.test(incoming)) {
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'Untrusted partial answer' } })
  send({ type: 'turn.failed', error: { message: 'private diagnostic' } })
} else {
  const configured = /configured model only/.test(incoming)
  if (configured) {
    assert.ok(args.includes('--model=requested-codex-alias'))
    assert.equal(process.env.CODEX_API_KEY, 'explicit-codex-only')
  } else {
    assert.ok(!args.some(arg => arg.startsWith('--model=')))
    assert.equal(process.env.CODEX_API_KEY, undefined)
  }
  send({ type: 'turn.started' })
  send({ type: 'item.completed', item: { type: 'reasoning', text: 'internal only' } })
  send({ type: 'item.completed', item: { type: 'agent_message', text: '{"result":"Structured Codex plan."}' } })
  send({ type: 'turn.completed', ...(configured ? {} : { model: 'codex-runtime-evidence' }) })
}
`)
  async function tryPlan(body, extraEnv = {}, succeeds = true) {
    const { requests, env } = await fixture(t, { ...assignment('plan'), body: `Plan the Codex fixture. ${body}` })
    const execution = run(process.execPath, [worker, '--once'], { env: {
      ...env, FAX_WORKER_MODES: 'plan', FAX_PLAN_PROVIDER: 'codex', FAX_CODEX_BIN: launcher,
      FAX_PLAN_MODEL: '', FAX_CODEX_API_KEY: '', OPENAI_API_KEY: 'ambient-api-key',
      SSH_AUTH_SOCK: '/unused/fixture-agent', AWS_SECRET_ACCESS_KEY: 'ambient-cloud-key', ...extraEnv,
    } })
    if (succeeds) await execution
    else await assert.rejects(execution, { code: 1 })
    return { started: requests.find(item => item.action === 'heartbeat'),
      finished: requests.find(item => item.action === 'finish') }
  }
  const observed = await tryPlan('report the runtime model')
  assert.equal(observed.started.model, null)
  assert.equal(observed.finished.sessionId, 'codex-fixture-thread')
  assert.equal(observed.finished.result, 'Structured Codex plan.')
  assert.equal(observed.finished.model, 'codex-runtime-evidence')
  assert.equal(observed.finished.modelSource, 'runtime')
  const configured = await tryPlan('configured model only', {
    FAX_PLAN_MODEL: 'requested-codex-alias', FAX_CODEX_API_KEY: 'explicit-codex-only',
  })
  assert.equal(configured.finished.model, 'requested-codex-alias')
  assert.equal(configured.finished.modelSource, 'configured')
  const failed = await tryPlan('launch should fail', {}, false)
  assert.equal(failed.finished.ok, false)
  assert.doesNotMatch(failed.finished.result, /private diagnostic|Untrusted partial answer/)
})

test('Claude planner preserves local auth semantics and trusts only a successful stream result', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fax-claude-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const launcher = join(dir, 'claude.cjs')
  await writeFile(launcher, `
const assert = require('node:assert/strict')
const { readFileSync, readdirSync } = require('node:fs')
const args = process.argv.slice(2)
assert.ok(args.includes('--print') && args.includes('--verbose'))
assert.equal(args[args.indexOf('--input-format') + 1], 'text')
assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
assert.ok(args.includes('--safe-mode') && args.includes('--restricted'))
assert.ok(!args.includes('--bare'))
assert.equal(args[args.indexOf('--tools') + 1], '')
assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-chrome'))
assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]), { mcpServers: {} })
assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan')
assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none')
assert.ok(args.includes('--disable-slash-commands') && args.includes('--no-session-persistence'))
assert.equal(process.env.FAX_TOKEN, undefined)
assert.equal(process.env.FAX_CLAUDE_API_KEY, undefined)
assert.equal(process.env.AWS_SECRET_ACCESS_KEY, undefined)
assert.equal(process.env.SSH_AUTH_SOCK, undefined)
assert.ok(process.cwd().includes('fax-claude-'))
assert.deepEqual(readdirSync(process.cwd()), [])
const incoming = readFileSync(0, 'utf8')
assert.match(incoming, /Plan the Claude fixture/)
const session_id = 'claude-fixture-session'
const send = event => console.log(JSON.stringify({ session_id, ...event }))
send({ type: 'system', subtype: 'init', model: 'alias-from-initial-config' })
if (/launch should fail/.test(incoming)) {
  send({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['private diagnostic'] })
} else {
  const configured = /configured model only/.test(incoming)
  if (configured) {
    assert.ok(args.includes('--model=requested-claude-alias'))
    assert.equal(process.env.ANTHROPIC_API_KEY, 'explicit-claude-only')
    assert.ok(process.env.CLAUDE_CONFIG_DIR.endsWith('dedicated-claude'))
  } else {
    assert.ok(!args.some(arg => arg.startsWith('--model=')))
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined)
    assert.equal(process.env.CLAUDE_CONFIG_DIR, undefined)
    send({ type: 'assistant', message: { model: 'claude-runtime-evidence', content: [] } })
  }
  send({ type: 'assistant', parent_tool_use_id: 'different-call', message: { model: 'subagent-model' } })
  send({ type: 'result', subtype: 'success', is_error: false, result: '{"result":"Structured Claude plan."}' })
}
`)
  async function tryPlan(body, extraEnv = {}, succeeds = true) {
    const { requests, env } = await fixture(t, { ...assignment('plan'), body: `Plan the Claude fixture. ${body}` })
    const execution = run(process.execPath, [worker, '--once'], { env: {
      ...env, FAX_WORKER_MODES: 'plan', FAX_PLAN_PROVIDER: 'claude', FAX_CLAUDE_BIN: launcher,
      FAX_PLAN_MODEL: '', FAX_CLAUDE_API_KEY: '', FAX_CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: 'ambient-api-key',
      SSH_AUTH_SOCK: '/unused/fixture-agent', AWS_SECRET_ACCESS_KEY: 'ambient-cloud-key', ...extraEnv,
    } })
    if (succeeds) await execution
    else await assert.rejects(execution, { code: 1 })
    return { started: requests.find(item => item.action === 'heartbeat'),
      finished: requests.find(item => item.action === 'finish') }
  }
  const observed = await tryPlan('report the runtime model')
  assert.equal(observed.started.model, null)
  assert.equal(observed.finished.sessionId, 'claude-fixture-session')
  assert.equal(observed.finished.result, 'Structured Claude plan.')
  assert.equal(observed.finished.model, 'claude-runtime-evidence')
  assert.equal(observed.finished.modelSource, 'runtime')
  const configured = await tryPlan('configured model only', {
    FAX_PLAN_MODEL: 'requested-claude-alias', FAX_CLAUDE_API_KEY: 'explicit-claude-only',
    FAX_CLAUDE_CONFIG_DIR: join(dir, 'dedicated-claude'),
  })
  assert.equal(configured.finished.model, 'requested-claude-alias')
  assert.equal(configured.finished.modelSource, 'configured')
  const failed = await tryPlan('launch should fail', {}, false)
  assert.equal(failed.finished.ok, false)
  assert.doesNotMatch(failed.finished.result, /private diagnostic/)
})
