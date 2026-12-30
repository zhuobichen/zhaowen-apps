/**
 * 启动器：起本地服务 → 用 Edge/Chrome 的 --app 模式开一个独立窗口（无地址栏/标签栏）。
 * 关闭窗口后页面断开 SSE，服务会在约 20 秒后自动退出。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startServer, DEFAULT_PORT, endpointFile, appDataDir } from './server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.resolve(__dirname, '..')

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function resolveBrowser() {
  const roots = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA].filter(Boolean)
  const candidates = []
  for (const root of roots) candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  for (const root of roots) candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      /* 继续找下一个 */
    }
  }
  return null
}

function openAppWindow(url) {
  const browser = resolveBrowser()
  if (browser) {
    const profileDir = path.join(appDataDir(), 'browser-profile')
    try {
      fs.mkdirSync(profileDir, { recursive: true })
    } catch {
      /* ignore */
    }
    const args = [
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=460,720',
    ]
    try {
      const child = spawn(browser, args, { detached: true, stdio: 'ignore' })
      child.unref()
      return true
    } catch (error) {
      console.error('[launcher] browser spawn failed:', error && error.message)
    }
  }
  // 没有 Chromium 系浏览器：退到系统默认浏览器
  try {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
    return true
  } catch {
    return false
  }
}

function existingEndpoint() {
  try {
    const info = JSON.parse(fs.readFileSync(endpointFile(), 'utf8'))
    if (!info || !info.port || !info.token) return null
    return info
  } catch {
    return null
  }
}

async function endpointAlive(info) {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/api/prefs?t=${encodeURIComponent(info.token)}`, {
      signal: AbortSignal.timeout(1200),
    })
    return res.ok
  } catch {
    return false
  }
}

async function main() {
  const existing = existingEndpoint()
  if (existing) {
    const alive = await endpointAlive(existing)
    if (alive) {
      openAppWindow(`http://127.0.0.1:${existing.port}/?t=${existing.token}`)
      return
    }
  }

  let started
  try {
    started = await startServer({ port: DEFAULT_PORT, version: readVersion() })
  } catch (error) {
    if (error && error.code === 'EADDRINUSE') {
      started = await startServer({ port: 0, version: readVersion() })
    } else {
      console.error('[launcher] failed to start server:', error && error.message)
      process.exit(1)
    }
  }
  console.log(`[dsh-session-monitor] listening on ${started.url}`)
  if (!openAppWindow(started.url)) {
    console.error('[launcher] no browser available; open this URL manually:', started.url)
  }
}

main().catch((error) => {
  console.error('[launcher] fatal:', error && error.message)
  process.exit(1)
})
