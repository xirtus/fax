import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchWorkerChild, stopWorkerChild } from './child-process.mjs'

const maxFrame = 256 * 1024
const maxStream = 4 * 1024 * 1024
const maxAnswer = 128 * 1024

export function readAcpCommand(raw, setting = 'FAX_ACP_COMMAND') {
  const command = JSON.parse(raw || 'null')
  if (!Array.isArray(command) || !command.length || command.length > 32 ||
      command.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0')) ||
      !command[0].trim()) {
    throw new Error(`${setting} must be a JSON array containing an ACP launcher and optional arguments`)
  }
  return command
}

function activeModel(data) {
  if (!data || typeof data !== 'object') return undefined
  const options = Array.isArray(data.configOptions) ? data.configOptions : []
  const selected = options.find(option => option?.category === 'model' &&
    option.type === 'select' && typeof option.currentValue === 'string')?.currentValue
  const model = selected ?? data.models?.currentModelId
  if (typeof model === 'string' && model.trim() && model.length <= 180 && !/[\u0000-\u001f\u007f]/.test(model)) {
    return model.trim()
  }
  return undefined
}

function sessionTransport(child, signal, onModel) {
  let id = 0
  let pending = null
  let failure = null
  let sessionId = null
  let model
  let answer = ''
  let count = 0
  let buffer = Buffer.alloc(0)

  function observeModel(data) {
    const observed = activeModel(data)
    if (observed && observed !== model) {
      model = observed
      onModel?.(model)
    }
  }

  function fail(error) {
    failure ??= error
    if (pending) {
      pending.reject(failure)
      pending = null
    }
  }

  function send(message) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  function callback(message) {
    const { method, id, params } = message
    if (method === 'session/request_permission' && sessionId && params?.sessionId === sessionId) {
      const reject = Array.isArray(params.options) && params.options.find(
        option => option?.kind === 'reject_once' && typeof option.optionId === 'string')
      if (reject) {
        send({ id, result: { outcome: { outcome: 'selected', optionId: reject.optionId } } })
        return
      }
      send({ method: 'session/cancel', params: { sessionId } })
      send({ id, result: { outcome: { outcome: 'cancelled' } } })
      fail(new Error('ACP cancelled a permission request without a one-time reject option'))
      return
    }
    // Every client tool callback is unsupported. The agent never receives a file or a terminal.
    send({ id, error: { code: -32601, message: 'Project Fax does not provide this ACP client method' } })
  }

  function receive(line) {
    if (!line.toString().trim()) return
    const message = JSON.parse(line.toString('utf8'))
    if (message?.jsonrpc !== '2.0') throw new Error('ACP launcher sent an invalid JSON-RPC frame')
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) {
        callback(message)
      } else if (message.method === 'session/update' && sessionId && message.params?.sessionId === sessionId) {
        const update = message.params.update
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
            typeof update.content.text === 'string') {
          answer += update.content.text
          if (answer.length > maxAnswer) throw new Error('ACP response exceeded its size limit')
        } else if (update?.sessionUpdate === 'config_option_update') {
          observeModel(update)
        }
      }
      return
    }
    if (!pending || message.id !== pending.id) return
    const request = pending
    pending = null
    if (message.error) {
      const code = Number.isSafeInteger(message.error.code) ? message.error.code : 'unknown'
      request.reject(new Error(`ACP ${request.method} failed (code ${code}). Check the local launcher and sign-in.`))
    } else if (Object.hasOwn(message, 'result')) {
      request.resolve(message.result)
    } else {
      request.reject(new Error('ACP launcher sent an incomplete response'))
    }
  }

  child.stdout.on('data', chunk => {
    if (failure) return
    try {
      count += chunk.length
      if (count > maxStream) throw new Error('ACP stdout exceeded its size limit')
      buffer = Buffer.concat([buffer, chunk])
      let end
      while (!failure && (end = buffer.indexOf(10)) !== -1) {
        if (end > maxFrame) throw new Error('ACP JSON-RPC frame exceeded its size limit')
        receive(buffer.subarray(0, end))
        buffer = buffer.subarray(end + 1)
      }
      if (buffer.length > maxFrame) throw new Error('ACP JSON-RPC frame exceeded its size limit')
    } catch (error) {
      fail(error instanceof SyntaxError ? new Error('ACP launcher sent non-JSON data on stdout') : error)
    }
  })
  child.stderr.resume()
  child.on('error', () => fail(new Error('ACP launcher failed to start or exited unexpectedly')))
  child.on('close', () => fail(new Error('ACP launcher closed before completing the request')))
  child.stdin.on('error', () => fail(new Error('ACP launcher closed its input')))
  const onAbort = () => {
    if (sessionId && child.stdin.writable) send({ method: 'session/cancel', params: { sessionId } })
    fail(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })

  return {
    request(method, params) {
      signal.throwIfAborted()
      if (failure) throw failure
      return new Promise((resolve, reject) => {
        pending = { id: ++id, method, resolve, reject }
        send({ id, method, params })
      })
    },
    setSession(session) {
      sessionId = session.sessionId
      observeModel(session)
    },
    result: () => ({ text: answer, model, sessionId }),
    dispose: () => signal.removeEventListener('abort', onAbort),
  }
}

export async function runAcp(command, prompt, { env, signal, worktree, onModel }) {
  const scoped = AbortSignal.any([signal, AbortSignal.timeout(worktree ? 30 * 60_000 : 180_000)])
  scoped.throwIfAborted()
  const cwd = await realpath(worktree ?? await mkdtemp(join(tmpdir(), 'fax-acp-')))
  let child
  let closed
  let transport
  try {
    child = launchWorkerChild(command[0], command.slice(1), { cwd, env })
    closed = once(child, 'close').catch(() => {})
    transport = sessionTransport(child, scoped, onModel)
    const hello = await transport.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'project-fax', version: '0.1.0' },
    })
    if (hello?.protocolVersion !== 1) throw new Error('ACP launcher does not support protocol v1')
    const session = await transport.request('session/new', { cwd, mcpServers: [] })
    if (typeof session?.sessionId !== 'string' || !session.sessionId.trim() || session.sessionId.length > 180 ||
        /[\u0000-\u001f\u007f]/.test(session.sessionId)) {
      throw new Error('ACP launcher did not return a valid session ID')
    }
    transport.setSession(session)
    const completion = await transport.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: prompt }],
    })
    if (completion?.stopReason !== 'end_turn') {
      throw new Error('ACP ended before producing a completed turn')
    }
    const result = transport.result()
    // Antigravity 1.5 reports this provider state as the sole agent message and ends the turn.
    if (hello.agentInfo?.name === 'Antigravity ACP Server' &&
        result.text.trim() === '⚠ Your AI credits balance is too low to continue.') {
      return { ...result, limit: 'credits' }
    }
    return result
  } finally {
    transport?.dispose()
    if (child) {
      child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) stopWorkerChild(child)
      await closed
    }
    if (!worktree) await rm(cwd, { recursive: true, force: true })
  }
}
