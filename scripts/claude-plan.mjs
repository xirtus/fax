import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { workerChildEnvironment } from './child-process.mjs'

const promptLimit = 128 * 1024
const emptyServers = JSON.stringify({ mcpServers: {} })

export function readClaudePlan(env) {
  const bin = env.FAX_CLAUDE_BIN || 'claude'
  const configDir = env.FAX_CLAUDE_CONFIG_DIR
  if (!isAbsolute(bin) && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bin)) {
    throw new Error('FAX_CLAUDE_BIN must be an absolute launcher path or an executable name on PATH')
  }
  if (configDir && !isAbsolute(configDir)) throw new Error('FAX_CLAUDE_CONFIG_DIR must be an absolute path')
  return { bin, configDir, apiKey: env.FAX_CLAUDE_API_KEY }
}

function boundedRuntimeValue(value) {
  if (typeof value === 'string' && value.trim() && value.length <= 180 && !/[\u0000-\u001f\u007f]/.test(value)) {
    return value.trim()
  }
  return undefined
}

function parseJsonl(stdout) {
  let runtimeModel
  let sessionId
  let result
  for (const line of stdout.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      throw new Error('Claude Code returned invalid stream-json')
    }
    if (!event || typeof event.type !== 'string') throw new Error('Claude Code returned an invalid stream event')
    if (event.type === 'system' && event.subtype === 'init') {
      sessionId = boundedRuntimeValue(event.session_id)
    } else if (event.type === 'assistant' && event.parent_tool_use_id == null &&
        (!sessionId || event.session_id == null || event.session_id === sessionId)) {
      const model = boundedRuntimeValue(event.message?.model)
      if (model) runtimeModel = model
    } else if (event.type === 'result') {
      if (result) throw new Error('Claude Code returned more than one final planning result')
      result = event
    }
  }
  if (result?.subtype !== 'success' || result.is_error !== false ||
      typeof result.result !== 'string' || !result.result.trim()) {
    throw new Error('Claude Code did not complete the planning turn with a successful result')
  }
  const finalSession = boundedRuntimeValue(result.session_id)
  if (sessionId && finalSession && sessionId !== finalSession) throw new Error('Claude Code returned a different final session')
  return { text: result.result, model: runtimeModel, sessionId: finalSession ?? sessionId }
}

export async function runClaudePlan(run, { bin, configDir, apiKey, model }, prompt, signal) {
  if (Buffer.byteLength(prompt) > promptLimit) throw new Error('The Claude Code planning input exceeds 128 KiB')
  signal.throwIfAborted()
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'fax-claude-')))
  try {
    const args = [
      '--print', '--input-format', 'text', '--output-format', 'stream-json', '--verbose',
      '--safe-mode', '--restricted', '--tools', '', '--strict-mcp-config', '--mcp-config', emptyServers,
      '--permission-mode', 'plan', '--permission-prompts', 'none',
      '--disable-slash-commands', '--no-chrome', '--no-session-persistence',
    ]
    if (model) args.push(`--model=${model}`)
    const env = workerChildEnvironment()
    if (configDir) env.CLAUDE_CONFIG_DIR = configDir
    if (apiKey) env.ANTHROPIC_API_KEY = apiKey
    const result = await run(bin, args, { cwd, input: prompt, signal, timeout: 180_000, env })
    if (result.code !== 0) throw new Error('Claude Code planning failed. Check the installed launcher and its local sign-in.')
    return parseJsonl(result.stdout)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}
