import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'

const processGroups = process.platform !== 'win32'

export function launchWorkerChild(bin, args, { cwd, env }) {
  const options = { cwd, env, detached: processGroups, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  // Launch JavaScript entry points directly, including on Windows.
  return /\.[cm]?js$/i.test(bin)
    ? spawn(process.execPath, [resolve(bin), ...args], options)
    : spawn(bin, args, options)
}

function terminate(child, signal) {
  try {
    if (child.pid && processGroups) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

export function stopWorkerChild(child) {
  if (!processGroups && child.pid && process.env.SystemRoot) {
    const taskkill = spawn(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    taskkill.on('error', () => terminate(child, 'SIGTERM'))
    taskkill.on('close', code => {
      if (code !== 0 && child.exitCode === null) terminate(child, 'SIGTERM')
    })
    return
  }
  terminate(child, 'SIGTERM')
  if (processGroups) setTimeout(() => terminate(child, 'SIGKILL'), 1000).unref()
}

const osEnvironment = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'USER', 'USERNAME', 'LOGNAME',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMSPEC', 'TMPDIR', 'TEMP', 'TMP',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
  'XDG_DATA_HOME', 'XDG_STATE_HOME', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
])

export function workerChildEnvironment(additions = [], source = process.env) {
  const allowed = new Set([...osEnvironment, ...additions])
  return Object.fromEntries(Object.entries(source).filter(([key]) => allowed.has(
    process.platform === 'win32' ? key.toUpperCase() : key)))
}

export function allowedBuildEnvironment(names = []) {
  if (!Array.isArray(names) || names.length > 40 || names.some(name =>
    typeof name !== 'string' || !/^[A-Z_][A-Z0-9_]{0,79}$/.test(name) ||
    /^(FAX_|GIT_|GH_TOKEN$|GH_ENTERPRISE_TOKEN$|GITHUB_.*TOKEN$|NODE_OPTIONS$|LD_|DYLD_)/.test(name))) {
    throw new Error('inheritEnv must be an array of up to 40 explicit build variables, excluding Fax and Git credentials')
  }
  return names
}
