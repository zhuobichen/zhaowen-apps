/**
 * DSH 会话监视器 —— 本地服务端（Node，无 Electron 依赖）。
 *
 * - HTTP 只绑 127.0.0.1，带每进程随机 token（URL ?t= 换 HttpOnly Cookie）
 * - 页面通过 SSE (/api/events) 接收快照；没有打开的窗口时服务自动退出
 * - 扫描在 worker 线程里，避免大日志拖慢界面
 * - 完成通知由页面用浏览器 Notification API 弹出（服务端只负责推送快照）
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { emptySnapshot } from './monitor.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.resolve(__dirname, '..')
const RENDERER_DIR = path.join(__dirname, 'renderer')
const POLL_MS = 1500
export const DEFAULT_PORT = Number(process.env.DSH_MONITOR_PORT) || 47810
const IDLE_EXIT_MS = 20_000

/* ---------------- 应用目录与配置 ---------------- */

export function appDataDir() {
  if (process.env.DSH_MONITOR_HOME) return process.env.DSH_MONITOR_HOME
  // 便携优先：数据放在应用目录下的 .data（不污染用户目录，也避开不可写的缓存位置）
  const local = path.join(APP_DIR, '.data')
  try {
    fs.mkdirSync(local, { recursive: true })
    fs.accessSync(local, fs.constants.W_OK)
    return local
  } catch {
    /* 应用目录不可写时退回系统目录 */
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'dsh-session-monitor')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'dsh-session-monitor')
}

function configPath() {
  return path.join(appDataDir(), 'config.json')
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'))
  } catch {
    return {}
  }
}

function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch }
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true })
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2))
  } catch (error) {
    console.error('[config] save failed:', error && error.message)
  }
  return next
}

export function looksLikeSessionsRoot(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory())
  } catch {
    return false
  }
}

export function findSessionsRoot() {
  const config = loadConfig()
  const candidates = []
  if (typeof config.sessionsRoot === 'string' && config.sessionsRoot) candidates.push(config.sessionsRoot)
  if (process.env.DSH_HOME) candidates.push(path.join(process.env.DSH_HOME, 'sessions'))
  candidates.push(path.join(os.homedir(), '.dsh', 'sessions'))
  candidates.push(path.join(os.homedir(), 'dsh', 'home', 'sessions'))
  // 从应用目录向上找 dsh/home/sessions（仓库里 zhaowen-apps/<app> 与 dsh/home 同级时的常见布局）
  let dir = APP_DIR
  for (let i = 0; i < 5; i += 1) {
    candidates.push(path.join(dir, 'dsh', 'home', 'sessions'))
    candidates.push(path.join(dir, '.dsh', 'sessions'))
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const candidate of candidates) {
    if (looksLikeSessionsRoot(candidate)) return candidate
  }
  return null
}

/* ---------------- 格式化 ---------------- */

function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return ''
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分 ${sec % 60} 秒`
  const hour = Math.floor(min / 60)
  return `${hour} 小时 ${min % 60} 分`
}

/* ---------------- 扫描（worker 线程） ---------------- */

let worker = null
let sessionsRoot = null
let lastSnapshot = null
const sseClients = new Set()
let everHadClient = false
let idleTimer = null
let neverConnectedTimer = null

function broadcastSnapshot() {
  if (lastSnapshot === null) return
  const payload = `event: snapshot\ndata: ${JSON.stringify(lastSnapshot)}\n\n`
  for (const res of sseClients) {
    try {
      res.write(payload)
    } catch {
      /* 单个连接写失败不影响其它连接 */
    }
  }
}

function startScanner() {
  if (worker) {
    const old = worker
    worker = null
    old.terminate().catch(() => {})
  }
  sessionsRoot = findSessionsRoot()
  if (!sessionsRoot) {
    lastSnapshot = emptySnapshot(null, 'NO_ROOT')
    broadcastSnapshot()
    return
  }
  lastSnapshot = null
  const current = new Worker(new URL('./worker.js', import.meta.url), {
    workerData: { sessionsRoot, pollMs: POLL_MS },
    execArgv: [],
  })
  worker = current
  current.on('message', (message) => {
    if (worker !== current) return
    if (message.type === 'scan') {
      lastSnapshot = message.snapshot
      broadcastSnapshot()
    } else if (message.type === 'error') {
      console.error('[scan] error:', message.message)
    }
  })
  current.on('error', (error) => console.error('[worker] failed:', error && error.message))
  current.on('exit', (code) => {
    if (worker === current) worker = null
    if (code !== 0 && code !== 1) console.error('[worker] exited with', code)
  })
}

/* ---------------- 辅助动作 ---------------- */

function runPowerShell(script, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, error: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, code, stdout, stderr })
    })
  })
}

async function chooseRootDialog() {
  const outFile = path.join(appDataDir(), `picked-${process.pid}.txt`)
  try {
    fs.mkdirSync(appDataDir(), { recursive: true })
    fs.rmSync(outFile, { force: true })
  } catch {
    /* ignore */
  }
  // 用 PowerShell 弹 Windows 的文件夹选择框（Windows PowerShell 5.1 支持 WinForms）
  const script = `
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择 DSH 数据目录（DSH_HOME，或它下面的 sessions 目录）'
$dialog.ShowNewFolderButton = $false
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.WindowState = 'Minimized'
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-2000, -2000)
$owner.Show()
$result = $dialog.ShowDialog($owner)
$owner.Close()
if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
  [System.IO.File]::WriteAllText('${outFile.replace(/'/g, "''")}', $dialog.SelectedPath, (New-Object System.Text.UTF8Encoding $false))
}
`
  const result = await runPowerShell(script, { timeoutMs: 180000 })
  let picked = ''
  try {
    picked = fs.readFileSync(outFile, 'utf8').trim()
  } catch {
    picked = ''
  }
  try {
    fs.rmSync(outFile, { force: true })
  } catch {
    /* ignore */
  }
  if (!result.ok && picked === '') return { canceled: true }
  if (picked === '') return { canceled: true }
  let next = null
  if (looksLikeSessionsRoot(path.join(picked, 'sessions'))) next = path.join(picked, 'sessions')
  else if (looksLikeSessionsRoot(picked)) next = picked
  if (!next) return { error: '这个目录下没有找到 sessions（需要有工作区子目录）' }
  saveConfig({ sessionsRoot: next })
  startScanner()
  return { ok: true, sessionsRoot: next }
}

function startupVbsPath() {
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'DSH 会话监视器.vbs')
}

function isAutostartEnabled() {
  try {
    return fs.existsSync(startupVbsPath())
  } catch {
    return false
  }
}

function setAutostart(enabled) {
  const file = startupVbsPath()
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const node = process.execPath
      const launcher = path.join(APP_DIR, 'src', 'launcher.js')
      const content = [
        'Set sh = CreateObject("WScript.Shell")',
        `sh.Run """${node}"" ""${launcher}""", 0, False`,
        '',
      ].join('\r\n')
      fs.writeFileSync(file, content, 'utf8')
    } else {
      fs.rmSync(file, { force: true })
    }
    return true
  } catch (error) {
    console.error('[autostart] failed:', error && error.message)
    return false
  }
}

/* ---------------- HTTP 服务 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
  }
  return out
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        req.destroy()
        resolve({})
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

export function createHttpServer(token, version = '0.0.0') {
  const server = http.createServer(async (req, res) => {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const method = String(req.method || 'GET').toUpperCase()
    const cookies = parseCookies(req.headers.cookie)
    const queryToken = url.searchParams.get('t') || ''
    const authed = queryToken === token || cookies.dsm_token === token

    if (!authed) {
      if (url.pathname === '/' && queryToken) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('unauthorized')
        return
      }
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('unauthorized')
      return
    }
    if (queryToken === token && url.pathname === '/') {
      res.setHeader('set-cookie', `dsm_token=${token}; HttpOnly; SameSite=Strict; Path=/`)
    }

    // ---- 静态文件 ----
    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      serveFile(res, path.join(RENDERER_DIR, 'index.html'))
      return
    }
    if (method === 'GET' && (url.pathname === '/app.js' || url.pathname === '/style.css')) {
      serveFile(res, path.join(RENDERER_DIR, url.pathname.slice(1)))
      return
    }
    if (method === 'GET' && url.pathname === '/icon.png') {
      serveFile(res, path.join(APP_DIR, 'assets', 'icon.png'))
      return
    }

    // ---- API ----
    if (method === 'GET' && url.pathname === '/api/snapshot') {
      sendJson(res, 200, lastSnapshot)
      return
    }
    if (method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(': connected\n\n')
      sseClients.add(res)
      everHadClient = true
      if (neverConnectedTimer) {
        clearTimeout(neverConnectedTimer)
        neverConnectedTimer = null
      }
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      if (lastSnapshot !== null) {
        res.write(`event: snapshot\ndata: ${JSON.stringify(lastSnapshot)}\n\n`)
      }
      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          /* ignore */
        }
      }, 15000)
      req.on('close', () => {
        clearInterval(heartbeat)
        sseClients.delete(res)
        maybeScheduleIdleExit()
      })
      return
    }
    if (method === 'POST' && url.pathname === '/api/choose-root') {
      const result = await chooseRootDialog()
      sendJson(res, 200, result)
      return
    }
    if (method === 'POST' && url.pathname === '/api/open-root') {
      if (sessionsRoot) {
        try {
          spawn('explorer.exe', [sessionsRoot], { detached: true, stdio: 'ignore' }).unref()
        } catch {
          /* ignore */
        }
      }
      sendJson(res, 200, { ok: true })
      return
    }
    if (method === 'GET' && url.pathname === '/api/prefs') {
      sendJson(res, 200, {
        openAtLogin: isAutostartEnabled(),
        version,
        sessionsRoot,
        port: server.address() && typeof server.address() === 'object' ? server.address().port : DEFAULT_PORT,
      })
      return
    }
    if (method === 'POST' && url.pathname === '/api/prefs') {
      const body = await readJsonBody(req)
      if (body && body.openAtLogin !== undefined) setAutostart(Boolean(body.openAtLogin))
      sendJson(res, 200, { openAtLogin: isAutostartEnabled() })
      return
    }
    if (method === 'POST' && url.pathname === '/api/quit') {
      sendJson(res, 200, { ok: true })
      setTimeout(() => shutdown(0), 100)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  })
  return server
}

function serveFile(res, file) {
  fs.readFile(file, (error, data) => {
    if (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    const ext = path.extname(file).toLowerCase()
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(data)
  })
}

function maybeScheduleIdleExit() {
  if (!everHadClient || sseClients.size > 0) return
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    if (sseClients.size === 0) shutdown(0)
  }, IDLE_EXIT_MS)
}

function shutdown(code) {
  try {
    if (worker) worker.terminate()
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(endpointFile(), { force: true })
  } catch {
    /* ignore */
  }
  process.exit(code)
}

export function endpointFile() {
  return path.join(appDataDir(), 'endpoint.json')
}

/**
 * 启动服务：返回 { url, port, token, server }，调用方负责打开浏览器/处理重复实例。
 */
export async function startServer({ port = DEFAULT_PORT, version = '0.0.0' } = {}) {
  // 子进程（PowerShell 对话框、Edge 窗口）需要一个可写的临时目录
  try {
    const tmp = path.join(appDataDir(), 'tmp')
    fs.mkdirSync(tmp, { recursive: true })
    process.env.TMP = tmp
    process.env.TEMP = tmp
  } catch {
    /* 保持原环境 */
  }
  const token = crypto.randomBytes(16).toString('hex')
  const server = createHttpServer(token, version)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  const actualPort = server.address().port
  try {
    fs.mkdirSync(appDataDir(), { recursive: true })
    fs.writeFileSync(endpointFile(), JSON.stringify({ port: actualPort, token, pid: process.pid, startedAt: Date.now() }))
  } catch (error) {
    console.error('[endpoint] write failed:', error && error.message)
  }
  startScanner()
  // 兜底：3 分钟内没有任何页面连上（浏览器没打开）就退出，不留孤儿进程
  neverConnectedTimer = setTimeout(() => {
    if (!everHadClient) shutdown(0)
  }, 180_000)
  const url = `http://127.0.0.1:${actualPort}/?t=${token}`
  return { url, port: actualPort, token, server }
}

export { formatDuration }
