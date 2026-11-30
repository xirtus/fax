import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { workerChildEnvironment } from './child-process.mjs'

const promptLimit = 128 * 1024

export function readCodexPlan(env) {
  const bin = env.FAX_CODEX_BIN || 'codex'
  const home = env.FAX_CODEX_HOME
  if (!isAbsolute(bin) && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bin)) {
    throw new Error('FAX_CODEX_BIN must be an absolute launcher path or an executable name on PATH')
  }
  if (home && !isAbsolute(home)) throw new Error('FAX_CODEX_HOME must be an absolute path')
  return { bin, home, apiKey: env.FAX_CODEX_API_KEY }
}

function validModel(value) {
  return typeof value === 'string' && value.trim() && value.length <= 180 &&
    !/[\u0000-\u001f\u007f]/.test(value)
}

function parseJsonl(stdout) {
  let sessionId
  let model
  let text
  let completed = false
  let failed = false
  for (const line of stdout.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      throw new Error('Codex returned invalid JSONL')
    }
    if (!event || typeof event.type !== 'string') throw new Error('Codex returned an invalid JSONL event')
    switch (event.type) {
      case 'thread.started':
        if (typeof event.thread_id === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(event.thread_id)) {
          sessionId = event.thread_id
        }
        if (validModel(event.model)) model = event.model.trim()
        break
      case 'turn.started':
      case 'turn.completed':
        if (validModel(event.model)) model = event.model.trim()
        if (event.type === 'turn.completed') completed = true
        break
      case 'turn.failed':
        failed = true
        break
      case 'item.completed':
        if (event.item?.type === 'agent_message' && typeof event.item.text === 'string' && event.item.text.trim()) {
          text = event.item.text
        }
        break
    }
  }
  if (!completed || failed || !text) throw new Error('Codex did not complete a planning turn with an answer')
  return { text, model, sessionId }
}

export async function runCodexPlan(run, { bin, home, apiKey, model }, prompt, signal) {
  if (Buffer.byteLength(prompt) > promptLimit) throw new Error('The Codex planning input exceeds 128 KiB')
  signal.throwIfAborted()
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'fax-codex-')))
  try {
    const args = [
      '-a', 'never', 'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules',
      '--skip-git-repo-check', '--sandbox', 'read-only',
      '-c', 'mcp_servers={}', '-c', 'web_search="disabled"',
      '--disable', 'apps', '--disable', 'hooks', '--disable', 'shell_tool',
      '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
      '--disable', 'skill_search', '--disable', 'skill_mcp_dependency_install',
    ]
    if (model) args.push(`--model=${model}`)
    const env = workerChildEnvironment()
    if (home) env.CODEX_HOME = home
    if (apiKey) env.CODEX_API_KEY = apiKey
    const result = await run(bin, [...args, '-'], { cwd, input: prompt, signal, timeout: 180_000, env })
    if (result.code !== 0) throw new Error('Codex planning failed. Check the installed launcher and its local sign-in.')
    return parseJsonl(result.stdout)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}
