/**
 * 手机端提交消息的适配层。
 *
 * DSH：优先走随 App 提供的本地桥插件（DSH 内 sessionController.prompt queue），
 *       桥未安装时退回 dsh --profile headless --session-id（同一持久会话，但要求
 *       该会话当前没有被 Web 进程占用写锁）。
 * Codex：用官方 CLI 的 `codex exec resume <id>` 在后台续接同一会话。
 *
 * 只把“接受”当作回执，不等待模型回答；失败时返回结构化错误，绝不自动重试。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'

export const MAX_MESSAGE_CHARS = 16000

export function validateSendRequest({ source, sessionId, text } = {}) {
  if (source !== 'dsh' && source !== 'codex') return { ok: false, code: 'UNKNOWN_SOURCE', error: '未知的会话来源' }
  const id = typeof sessionId === 'string' ? sessionId : ''
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{5,160}$/.test(id) || id.startsWith('-')) {
    return { ok: false, code: 'INVALID_SESSION_ID', error: '会话 ID 不合法' }
  }
  if (source === 'codex' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return { ok: false, code: 'INVALID_SESSION_ID', error: 'Codex 会话 ID 必须是 UUID' }
  }
  if (source === 'dsh' && !/^session-[A-Za-z0-9-]{6,}$/.test(id)) {
    return { ok: false, code: 'INVALID_SESSION_ID', error: 'DSH 会话 ID 格式不正确' }
  }
  const raw = typeof text === 'string' ? text : ''
  const message = raw.trim()
  if (!message) return { ok: false, code: 'EMPTY_TEXT', error: '消息内容不能为空' }
  if (message.length > MAX_MESSAGE_CHARS) return { ok: false, code: 'TEXT_TOO_LONG', error: `消息过长（最多 ${MAX_MESSAGE_CHARS} 字）` }
  if (message.includes('\u0000')) return { ok: false, code: 'INVALID_TEXT', error: '消息含非法字符' }
  return { ok: true, source, sessionId: id, text: message }
}

export function dshHomeDir(env = process.env) {
  return env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function resolveDshCli(env = process.env) {
  const candidates = []
  if (env.DSH_INSTALL_DIR) candidates.push(path.join(env.DSH_INSTALL_DIR, 'lib', 'bin.js'))
  if (env.APPDATA) candidates.push(path.join(env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  candidates.push(path.join(os.homedir(), '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return { command: process.execPath, args: [candidate] }
    } catch {
      /* next */
    }
  }
  return { command: env.DSH_BIN || 'dsh', args: [], shell: process.platform === 'win32' }
}

export function resolveCodexCli(env = process.env) {
  const candidates = []
  if (env.CODEX_JS) candidates.push(env.CODEX_JS)
  if (env.CODEX_INSTALL_DIR) candidates.push(path.join(env.CODEX_INSTALL_DIR, 'bin', 'codex.js'))
  if (env.APPDATA) candidates.push(path.join(env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'))
  candidates.push(path.join(os.homedir(), '.npm-global', 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'))
  candidates.push('/usr/local/lib/node_modules/@openai/codex/bin/codex.js')
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return { command: process.execPath, args: [candidate] }
    } catch {
      /* next */
    }
  }
  return { command: env.CODEX_BIN || 'codex', args: [], shell: process.platform === 'win32' }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function bridgeCandidates({ appDataDir, dshHome, env = process.env } = {}) {
  const files = []
  if (env.DSH_MONITOR_BRIDGE_FILE) files.push(env.DSH_MONITOR_BRIDGE_FILE)
  if (appDataDir) files.push(path.join(appDataDir, 'dsh-bridge.json'))
  if (dshHome) files.push(path.join(dshHome, 'monitor-bridge.json'))
  return files
}

/** Call an authenticated endpoint on the local DSH bridge plugin. */
export async function callDshBridge({ appDataDir, dshHome, env = process.env, pathname, method = 'GET', body = null, timeoutMs = 20000 } = {}) {
  let lastError = { ok: false, code: 'BRIDGE_UNAVAILABLE', error: '未发现 DSH 本地桥插件' }
  for (const file of bridgeCandidates({ appDataDir, dshHome, env })) {
    const info = readJson(file)
    if (!info || !Number.isInteger(info.port) || !info.token) continue
    try {
      const res = await fetch(`http://127.0.0.1:${info.port}${pathname}`, {
        method,
        headers: {
          authorization: `Bearer ${info.token}`,
          ...(body === null ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      let data = null
      try { data = await res.json() } catch { /* non-json */ }
      if (!res.ok || !data || data.ok !== true) {
        return { ok: false, code: data?.code || `BRIDGE_HTTP_${res.status}`, error: data?.error || `DSH 桥返回 HTTP ${res.status}` }
      }
      return { ok: true, ...data }
    } catch (error) {
      const code = error && error.name === 'TimeoutError' ? 'BRIDGE_TIMEOUT' : 'BRIDGE_UNREACHABLE'
      lastError = { ok: false, code, error: `DSH 桥不可用：${error && error.message ? error.message : String(error)}` }
    }
  }
  return lastError
}

async function postBridge(info, { sessionId, text, requestId }) {
  const res = await fetch(`http://127.0.0.1:${info.port}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}` },
    body: JSON.stringify({ sessionId, text, ...(requestId ? { requestId } : {}) }),
    signal: AbortSignal.timeout(35000),
  })
  let body = null
  try {
    body = await res.json()
  } catch {
    /* non-json */
  }
  if (!res.ok || !body || body.ok !== true) {
    return {
      ok: false,
      code: body?.code || `BRIDGE_HTTP_${res.status}`,
      error: body?.error || `DSH 桥返回 HTTP ${res.status}`,
    }
  }
  return { ok: true, accepted: true, sessionId, via: 'dsh-bridge', messageId: body.messageId || body.message_id || null }
}

export async function sendDshViaBridge({ appDataDir, dshHome, env = process.env, sessionId, text, requestId }) {
  const files = []
  if (env.DSH_MONITOR_BRIDGE_FILE) files.push(env.DSH_MONITOR_BRIDGE_FILE)
  if (appDataDir) files.push(path.join(appDataDir, 'dsh-bridge.json'))
  if (dshHome) files.push(path.join(dshHome, 'monitor-bridge.json'))
  let lastUnreachable = null
  for (const file of files) {
    const info = readJson(file)
    if (!info || !Number.isInteger(info.port) || !info.token) continue
    try {
      return await postBridge(info, { sessionId, text, requestId })
    } catch (error) {
      const code = error && error.name === 'TimeoutError' ? 'BRIDGE_TIMEOUT' : 'BRIDGE_UNREACHABLE'
      lastUnreachable = { ok: false, code, error: `DSH 桥不可用：${error && error.message ? error.message : String(error)}` }
      // A stale app-data file may outlive a bridge restart; try the next
      // discovery file. A timeout is treated as unknown delivery and is not
      // retried against another endpoint (avoid duplicates).
      if (code === 'BRIDGE_TIMEOUT') return lastUnreachable
    }
  }
  return lastUnreachable || { ok: false, code: 'BRIDGE_UNAVAILABLE', error: '未发现 DSH 本地桥插件' }
}

/**
 * Upload one file/image to the DSH bridge and prompt the target session in a
 * single request. The raw bytes are streamed (no base64, no full in-memory copy).
 * `openStream` must return a fresh readable each time because a stale bridge
 * discovery file may require trying the next candidate.
 */
export async function sendDshAttachmentViaBridge({
  appDataDir,
  dshHome,
  env = process.env,
  sessionId,
  text = '',
  requestId,
  kind = 'file',
  name = '',
  mediaType = '',
  contentLength,
  openStream,
  bridgeFile,
} = {}) {
  const files = []
  if (bridgeFile) {
    files.push(bridgeFile)
  } else {
    if (env.DSH_MONITOR_BRIDGE_FILE) files.push(env.DSH_MONITOR_BRIDGE_FILE)
    if (appDataDir) files.push(path.join(appDataDir, 'dsh-bridge.json'))
    if (dshHome) files.push(path.join(dshHome, 'monitor-bridge.json'))
  }
  let lastUnreachable = null
  for (const file of files) {
    const info = readJson(file)
    if (!info || !Number.isInteger(info.port) || !info.token) continue
    const params = new URLSearchParams({
      sessionId: sessionId || '',
      requestId: requestId || '',
      kind: kind === 'image' ? 'image' : 'file',
      name: name || '',
      ...(text ? { text } : {}),
      ...(mediaType ? { mediaType } : {}),
    })
    let stream
    let controller = null
    try {
      stream = openStream()
      const web = typeof stream?.pipe === 'function' ? Readable.toWeb(stream) : stream
      controller = new AbortController()
      const timeoutSignal = AbortSignal.timeout(180000)
      const res = await fetch(`http://127.0.0.1:${info.port}/send-attachment?${params.toString()}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${info.token}`,
          'content-type': 'application/octet-stream',
          'content-length': String(contentLength),
        },
        body: web,
        duplex: 'half',
        signal: AbortSignal.any([controller.signal, timeoutSignal]),
      })
      let data = null
      try { data = await res.json() } catch { /* non-json */ }
      if (!res.ok || !data || data.ok !== true) {
        return {
          ok: false,
          code: data?.code || `BRIDGE_HTTP_${res.status}`,
          error: data?.error || `DSH 桥返回 HTTP ${res.status}`,
        }
      }
      return { ok: true, accepted: true, via: 'dsh-bridge', messageId: data.messageId || requestId || null, attachment: data.attachment || null }
    } catch (error) {
      try { stream?.destroy?.() } catch { /* ignore */ }
      const code = error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'BRIDGE_TIMEOUT' : 'BRIDGE_UNREACHABLE'
      lastUnreachable = { ok: false, code, error: `DSH 桥不可用：${error && error.message ? error.message : String(error)}` }
      if (code === 'BRIDGE_TIMEOUT') return lastUnreachable
    } finally {
      // 桥可能在读取请求体前就失败（如会话不存在）；主动取消 fetch 的请求体上传，
      // 否则底层 undici 仍可能占着 ReadStream 句柄，导致临时文件删不掉。
      try { controller?.abort() } catch { /* ignore */ }
      if (stream) {
        // Windows 上文件句柄要等 ReadStream 的 close 事件才真正释放；等它关闭后
        // 调用方才能立即删除临时文件，否则 rmSync 会因文件占用失败。
        await new Promise((resolve) => {
          if (stream.closed) return resolve()
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            resolve()
          }
          stream.once?.('close', finish)
          try { stream.destroy?.() } catch { finish() }
          const timer = setTimeout(finish, 1000)
          if (typeof timer.unref === 'function') timer.unref()
        })
      }
    }
  }
  return lastUnreachable || { ok: false, code: 'BRIDGE_UNAVAILABLE', error: '未发现 DSH 本地桥插件' }
}

/**
 * Stream a ready-made DSM2 multi-attachment frame to the DSH bridge. The
 * caller builds the frame (metadata + raw file bytes) so no temp files or
 * in-memory copies are needed, even for several images in one message.
 */
export async function sendDshAttachmentsViaBridge({
  appDataDir,
  dshHome,
  env = process.env,
  bridgeFile,
  contentLength,
  openStream,
} = {}) {
  const files = []
  if (bridgeFile) {
    files.push(bridgeFile)
  } else {
    if (env.DSH_MONITOR_BRIDGE_FILE) files.push(env.DSH_MONITOR_BRIDGE_FILE)
    if (appDataDir) files.push(path.join(appDataDir, 'dsh-bridge.json'))
    if (dshHome) files.push(path.join(dshHome, 'monitor-bridge.json'))
  }
  let lastUnreachable = null
  for (const file of files) {
    const info = readJson(file)
    if (!info || !Number.isInteger(info.port) || !info.token) continue
    let stream
    let controller = null
    try {
      stream = openStream()
      const web = typeof stream?.pipe === 'function' ? Readable.toWeb(stream) : stream
      controller = new AbortController()
      const timeoutSignal = AbortSignal.timeout(300000)
      const res = await fetch(`http://127.0.0.1:${info.port}/send-attachments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${info.token}`,
          'content-type': 'application/octet-stream',
          'content-length': String(contentLength),
        },
        body: web,
        duplex: 'half',
        signal: AbortSignal.any([controller.signal, timeoutSignal]),
      })
      let data = null
      try { data = await res.json() } catch { /* non-json */ }
      if (!res.ok || !data || data.ok !== true) {
        return {
          ok: false,
          code: data?.code || `BRIDGE_HTTP_${res.status}`,
          error: data?.error || `DSH 桥返回 HTTP ${res.status}`,
        }
      }
      return {
        ok: true,
        accepted: true,
        via: 'dsh-bridge',
        messageId: data.messageId || null,
        receipts: Array.isArray(data.receipts) ? data.receipts : [],
        attachments: Array.isArray(data.attachments) ? data.attachments : [],
      }
    } catch (error) {
      try { stream?.destroy?.() } catch { /* ignore */ }
      const code = error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'BRIDGE_TIMEOUT' : 'BRIDGE_UNREACHABLE'
      lastUnreachable = { ok: false, code, error: `DSH 桥不可用：${error && error.message ? error.message : String(error)}` }
      if (code === 'BRIDGE_TIMEOUT') return lastUnreachable
    } finally {
      try { controller?.abort() } catch { /* ignore */ }
      if (stream) {
        await new Promise((resolve) => {
          if (stream.closed) return resolve()
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            resolve()
          }
          stream.once?.('close', finish)
          try { stream.destroy?.() } catch { finish() }
          const timer = setTimeout(finish, 1000)
          if (typeof timer.unref === 'function') timer.unref()
        })
      }
    }
  }
  return lastUnreachable || { ok: false, code: 'BRIDGE_UNAVAILABLE', error: '未发现 DSH 本地桥插件' }
}

/**
 * Start a helper process and wait briefly: an immediate non-zero exit is a
 * delivery failure; staying alive means the session accepted the turn/prompt.
 */
function launchAndAwait(spawnImpl, command, args, options, stdinText, { graceMs = 1800, pendingKey, pending } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(command, args, options)
    } catch (error) {
      resolve({ ok: false, code: 'SPAWN_FAILED', error: error && error.message ? error.message : String(error) })
      return
    }
    if (pending && pendingKey) pending.set(pendingKey, child)
    let stderr = ''
    let stdout = ''
    let settled = false
    let timer = null
    const clearPending = () => {
      if (pending && pendingKey && pending.get(pendingKey) === child) pending.delete(pendingKey)
    }
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    child.stdout?.on('data', (chunk) => { if (stdout.length < 8192) stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk) => { if (stderr.length < 8192) stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      clearPending()
      finish({ ok: false, code: 'SPAWN_FAILED', error: error && error.message ? error.message : String(error) })
    })
    child.on('exit', (code, signal) => {
      clearPending()
      if (settled) return
      if (code === 0) finish({ ok: true, accepted: true, via: pendingKey?.includes('codex') ? 'codex-resume' : 'dsh-headless' })
      else {
        const detail = (stderr || stdout || '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
        finish({ ok: false, code: 'SESSION_REJECTED', error: detail || `会话进程退出（code=${code ?? signal ?? 'unknown'}）` })
      }
    })
    try {
      child.stdin?.end(stdinText + '\n')
    } catch {
      /* process might have exited; exit handler reports */
    }
    timer = setTimeout(() => {
      if (settled) return
      // It is still running: accepted. Leave it detached from our stdio so a
      // future monitor shutdown does not close the child's pipes abruptly.
      try { child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy(); child.unref() } catch { /* ignore */ }
      finish({ ok: true, accepted: true, via: pendingKey?.includes('codex') ? 'codex-resume' : 'dsh-headless' })
    }, graceMs)
    timer.unref?.()
  })
}

export function sendDshHeadless({ env = process.env, dshHome, sessionId, text, graceMs = 1800, pending, spawnImpl = spawn } = {}) {
  const cli = resolveDshCli(env)
  const args = [...cli.args, '--profile', 'headless', '--session-id', sessionId, '--approval-policy', 'never', '-']
  return launchAndAwait(spawnImpl, cli.command, args, {
    cwd: process.cwd(),
    env: { ...env, DSH_HOME: dshHome },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: cli.shell === true,
  }, text, { graceMs, pendingKey: `dsh:${sessionId}`, pending })
}

export function sendCodexResume({ env = process.env, codexHome, cwd, sessionId, text, graceMs = 1800, pending, spawnImpl = spawn } = {}) {
  const cli = resolveCodexCli(env)
  const args = [...cli.args, 'exec', 'resume', '--all', sessionId, '-']
  let workdir = process.cwd()
  if (cwd && fs.existsSync(cwd)) {
    try { if (fs.statSync(cwd).isDirectory()) workdir = cwd } catch { /* ignore */ }
  }
  return launchAndAwait(spawnImpl, cli.command, args, {
    cwd: workdir,
    env: { ...env, ...(codexHome ? { CODEX_HOME: codexHome } : {}) },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: cli.shell === true,
  }, text, { graceMs, pendingKey: `codex:${sessionId}`, pending })
}

export function createSender({ appDataDir, dshHome, codexHome, env = process.env, graceMs = 1800, spawnImpl = spawn } = {}) {
  const pending = new Map()
  return {
    pending,
    async send({ source, sessionId, text, cwd, requestId } = {}) {
      const checked = validateSendRequest({ source, sessionId, text })
      if (!checked.ok) return checked
      const key = `${source}:${sessionId}`
      if (pending.has(key)) return { ok: false, code: 'SESSION_BUSY', error: '该会话正在处理上一条消息，请稍候' }
      if (source === 'dsh') {
        pending.set(key, { sentinel: true })
        try {
          // DSH 的会话写锁不允许外部 headless 进程安全续接正在运行的 Web 会话。
          // 不再返回“假成功”：桥未安装/未运行时明确失败，由调用方决定是否稍后重试。
          const bridged = await sendDshViaBridge({ appDataDir, dshHome, env, sessionId, text: checked.text, requestId })
          if (bridged.ok) return bridged
          if (bridged.code === 'BRIDGE_UNAVAILABLE' || bridged.code === 'BRIDGE_UNREACHABLE') {
            return {
              ok: false,
              code: bridged.code,
              error: 'DSH 本地发送桥未运行（请在电脑端安装 bridge/dsh-plugin 并重启 DSH）',
            }
          }
          return bridged
        } finally {
          pending.delete(key)
        }
      }
      return sendCodexResume({ env, codexHome, cwd, sessionId, text: checked.text, graceMs, pending, spawnImpl })
    },
  }
}
