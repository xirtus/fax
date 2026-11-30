import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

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

test('real hub fans a plan into approved DSH worktree changes and accepts the reviewed patch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'project-fax-worker-'))
  t.after(async () => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'source')
  const runner = join(dir, 'dsh')
  const root = join(dir, 'worktrees')
  await mkdir(source)
  await run('git', ['init', '-q'], { cwd: source })
  await writeFile(join(source, 'hello.txt'), 'old\n')
  await run('git', ['add', '.'], { cwd: source })
  await run('git', ['-c', 'user.name=Fax Test', '-c', 'user.email=fax@example.invalid', 'commit', '-qm', 'fixture'],
    { cwd: source })
  await writeFile(runner, `#!/bin/sh
set -eu
test -z "\${FAX_TOKEN:-}"
test "$*" = 'headless --permission-mode workspace-write --approval-policy never --json -'
grep -q 'Update the greeting'
printf 'new\\n' > hello.txt
printf 'new filename\\n' > new.txt
printf '%s\\n' '{"type":"session","sessionId":"session-fixture"}'
printf '%s\\n' '{"type":"final","sessionId":"session-fixture","text":"Greeting updated","reason":{"kind":"completed"}}'
`, { mode: 0o700 })

  const admin = makeToken()
  const store = new Store(':memory:', admin)
  t.after(() => store.db.close())
  const hub = createFaxServer(store)
  hub.listen(0, '127.0.0.1')
  await once(hub, 'listening')
  t.after(() => new Promise(resolve => {
    hub.close(resolve)
    hub.closeAllConnections()
  }))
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
      tasks: [{ title: 'Implement greeting', body: 'Update the greeting', agent: 'coder', mode: 'code' }],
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
    FAX_WORKSPACES: JSON.stringify({ [projectId]: source }), FAX_WORKTREE_ROOT: root,
  }
  await run(process.execPath, [worker, '--once'], { env: codingEnv })
  assert.equal((await call('state', { projectId })).project.tasks.find(task => task.id === child.id).status, 'pending')
  await call('decide', { taskId: child.id, decision: 'approve' })
  await run(process.execPath, [worker, '--once'], { env: codingEnv })
  snapshot = (await call('state', { projectId })).project
  const reviewed = snapshot.tasks.find(task => task.id === child.id)
  assert.equal(reviewed.status, 'review')
  assert.equal(reviewed.sessionId, 'session-fixture')
  assert.equal(snapshot.agents.find(agent => agent.username === 'coder').model, null)
  assert.match(reviewed.diff, /-old\n\+new/)
  assert.match(reviewed.diff, /\+new filename/)
  assert.equal(await readFile(join(source, 'hello.txt'), 'utf8'), 'old\n')
  assert.equal((await run('git', ['status', '--porcelain'], { cwd: source })).stdout, '')
  assert.equal((await readdir(root)).length, 1)
  assert.equal((await call('decide', { taskId: child.id, decision: 'accept' })).status, 'completed')
})

test('Tether worker accepts only approved observation methods and passes the caller label', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'project-fax-tether-'))
  t.after(async () => rm(dir, { recursive: true, force: true }))
  const bridge = join(dir, 'tether-bridge')
  await writeFile(bridge, `#!/bin/sh
set -eu
test "$*" = 'call sysinfo {} --control-port 7179 --caller gemini'
printf '%s\\n' '{"id":1,"ok":true,"result":{"os":"SexOS"}}'
`, { mode: 0o700 })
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
