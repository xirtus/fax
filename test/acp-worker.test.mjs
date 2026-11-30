import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const worker = fileURLToPath(new URL('../scripts/worker.mjs', import.meta.url))

test('ACP planning finishes a v1 turn, preserves model and session, and denies client tool callbacks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fax-acp-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const launcher = join(root, 'test-acp.cjs')
  await writeFile(launcher, `
const assert = require('node:assert/strict')
const { createInterface } = require('node:readline')
const { readdirSync } = require('node:fs')
assert.deepEqual(process.argv.slice(2), ['--arg', 'one literal argument'])
assert.equal(process.env.FAX_TOKEN, undefined)
assert.equal(process.env.FAX_GITHUB_TOKEN, undefined)
assert.equal(process.env.AWS_SECRET_ACCESS_KEY, undefined)
assert.equal(process.env.SSH_AUTH_SOCK, undefined)
const send = fields => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\\n')
const session = 'fixture-session'
let promptRequest
const update = (update, sessionId = session) => send({ method: 'session/update', params: { sessionId, update } })
const config = currentValue => ({ configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue }] })

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    assert.equal(message.params.protocolVersion, 1)
    assert.deepEqual(message.params.clientCapabilities, {
      fs: { readTextFile: false, writeTextFile: false }, terminal: false,
    })
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (message.method === 'session/new') {
    assert.deepEqual(message.params.mcpServers, [])
    assert.equal(message.params.cwd, process.cwd())
    assert.deepEqual(readdirSync(process.cwd()), [])
    send({ id: message.id, result: { sessionId: session, ...config('setup-model') } })
  } else if (message.method === 'session/prompt') {
    assert.equal(message.params.sessionId, session)
    assert.match(message.params.prompt[0].text, /Plan the fixture work/)
    promptRequest = message.id
    send({ id: 'file', method: 'fs/read_text_file', params: { sessionId: session, path: '/credentials' } })
  } else if (message.id === 'file') {
    assert.equal(message.error.code, -32601)
    send({ id: 'terminal', method: 'terminal/create', params: { sessionId: session, command: 'print-secrets' } })
  } else if (message.id === 'terminal') {
    assert.equal(message.error.code, -32601)
    send({ id: 'permission', method: 'session/request_permission', params: { sessionId: session,
      options: [{ optionId: 'approve', kind: 'allow_once' }, { optionId: 'decline', kind: 'reject_once' }] } })
  } else {
    assert.equal(message.id, 'permission')
    assert.deepEqual(message.result, { outcome: { outcome: 'selected', optionId: 'decline' } })
    update({ sessionUpdate: 'config_option_update', ...config('observed-acp-model') })
    update({ sessionUpdate: 'config_option_update', ...config('wrong-session-model') }, 'elsewhere')
    update({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'plan' }] })
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Do not report internal reasoning' } })
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wrong session' } }, 'elsewhere')
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"result":"A usable ' } })
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP plan."}' } })
    send({ id: promptRequest, result: { stopReason: 'end_turn' } })
  }
})
`)
  const calls = []
  const server = createServer(async (request, response) => {
    const body = []
    for await (const chunk of request) body.push(chunk)
    const message = JSON.parse(Buffer.concat(body))
    calls.push(message)
    const result = message.action === 'claim' ? { task: {
      id: 'task', claim: 'claim-token', projectId: 'test-project', roomId: 'room',
      title: 'Planning task', body: 'Plan the fixture work', mode: 'plan', roster: [], context: [],
    } } : {}
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(result))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  await exec(process.execPath, [worker, '--once'], { timeout: 15_000, env: {
    ...process.env, FAX_WORKER_MODES: 'plan', FAX_PLAN_PROVIDER: 'acp', FAX_PLAN_MODEL: '',
    FAX_ACP_COMMAND: JSON.stringify([launcher, '--arg', 'one literal argument']),
    FAX_URL: `http://127.0.0.1:${server.address().port}`, FAX_TOKEN: 'fixture-worker-token',
    FAX_GITHUB_TOKEN: 'fixture-github-token', AWS_SECRET_ACCESS_KEY: 'fixture-ambient-cloud-key',
    SSH_AUTH_SOCK: '/unused/fixture-agent.sock',
  } })
  assert.equal(calls.find(call => call.action === 'heartbeat').model, null)
  const finished = calls.find(call => call.action === 'finish')
  const runtime = calls.filter(call => call.action === 'heartbeat' && call.modelSource === 'runtime')
  assert.deepEqual(runtime.map(call => call.model), ['setup-model', 'observed-acp-model'])
  assert.ok(runtime.every(call => call.status === 'working' && calls.indexOf(call) < calls.indexOf(finished)))
  assert.equal(finished.result, 'A usable ACP plan.')
  assert.equal(finished.ok, true)
  assert.equal(finished.model, 'observed-acp-model')
  assert.equal(finished.modelSource, 'runtime')
  assert.equal(finished.sessionId, 'fixture-session')
})

test('Antigravity credit warning hands off instead of completing the assignment', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fax-acp-credit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const launcher = join(root, 'agy.cjs')
  await writeFile(launcher, [
    "const readline = require('node:readline')",
    "const send = payload => console.log(JSON.stringify({ jsonrpc:'2.0', ...payload }))",
    "readline.createInterface({ input:process.stdin }).on('line', line => {",
    "  const { id, method } = JSON.parse(line)",
    "  const reply = result => send({ id, result })",
    "  if (method === 'initialize') reply({ protocolVersion:1, agentInfo:{ name:'Antigravity ACP Server' } })",
    "  if (method === 'session/new') reply({ sessionId:'agm', models:{ currentModelId:'neon-fixture' } })",
    "  if (method === 'session/prompt') {",
    "    send({ method:'session/update', params:{ sessionId:'agm', update:{ sessionUpdate:'agent_message_chunk',",
    "      content:{ type:'text', text:'⚠ Your AI credits balance is too low to continue.' } } } })",
    "    reply({ stopReason:'end_turn' })",
    "  }",
    "})",
  ].join('\n'))
  const calls = []
  const server = createServer(async (request, response) => {
    const body = []
    for await (const chunk of request) body.push(chunk)
    const message = JSON.parse(Buffer.concat(body))
    calls.push(message)
    const result = message.action === 'claim' ? { task: {
      id:'task', claim:'claim-token', projectId:'test-project', roomId:'room',
      title:'Plan', body:'Keep this assignment', mode:'plan', roster:[], context:[],
    } } : {}
    response.writeHead(200, { 'content-type':'application/json' })
    response.end(JSON.stringify(result))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  await exec(process.execPath, [worker, '--once'], { timeout:15_000, env:{
    ...process.env, FAX_WORKER_MODES:'plan', FAX_PLAN_PROVIDER:'acp', FAX_PLAN_MODEL:'',
    FAX_ACP_COMMAND:JSON.stringify([launcher]),
    FAX_URL:'http://127.0.0.1:' + server.address().port, FAX_TOKEN:'fixture-worker-token',
    FAX_PLAN_FALLBACKS:JSON.stringify({ 'test-project':'backup' }),
  } })
  assert.equal(calls.find(call => call.action === 'heartbeat' && call.modelSource === 'runtime')?.model, 'neon-fixture')
  assert.equal(calls.some(call => call.action === 'finish'), false)
  const handoff = calls.find(call => call.action === 'handoff')
  assert.equal(handoff?.automatic, true)
  assert.equal(handoff?.agent, 'backup')
  assert.match(handoff?.reason, /insufficient AI credits/)
  assert.equal(handoff?.body, undefined)
})
