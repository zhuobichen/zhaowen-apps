/**
 * DSH 的显示元数据：与 WebUI 侧栏/标题保持一致。
 *
 * - 工作区名称与归属：$DSH_HOME/storages/workspace.json
 *   tables.workspaces[wid].sessionIds 决定归属，title 是 WebUI 显示的组名
 *   （不是 cwd 的目录名，用户可以把工作区改名）。
 * - 会话标题：$DSH_HOME/storages/session_projcache/sessions/<id>.json
 *   record.rows.title.val / titleSnapshot.val.title 是 WebUI 实际显示的标题；
 *   会话日志里的 session/title 事件可能滞后（例如导入的会话只有冷标题）。
 */
import fs from 'node:fs'
import path from 'node:path'

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}$/

export function dshHomeFromSessionsRoot(sessionsRoot) {
  if (!sessionsRoot) return ''
  return path.dirname(path.resolve(sessionsRoot))
}

export function readWorkspaceState(dshHome) {
  const result = { bySession: new Map(), archived: new Set(), mtimeMs: 0 }
  if (!dshHome) return result
  const file = path.join(dshHome, 'storages', 'workspace.json')
  try {
    const st = fs.statSync(file)
    result.mtimeMs = st.mtimeMs
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    const archived = state.global && Array.isArray(state.global.archivedSessionIds) ? state.global.archivedSessionIds : []
    for (const id of archived) if (typeof id === 'string') result.archived.add(id)
    const workspaces = state.tables && state.tables.workspaces && typeof state.tables.workspaces === 'object'
      ? state.tables.workspaces : {}
    for (const [workspaceId, ws] of Object.entries(workspaces)) {
      if (!ws || typeof ws !== 'object') continue
      const title = typeof ws.title === 'string' && ws.title.trim() ? ws.title.trim() : workspaceId
      const sessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds : []
      for (const sessionId of sessionIds) {
        if (typeof sessionId === 'string' && sessionId) result.bySession.set(sessionId, { id: workspaceId, title })
      }
    }
  } catch {
    /* workspace.json 不存在/暂时不可读：退回日志推断 */
  }
  return result
}

function projectionTitle(dshHome, sessionId) {
  if (!dshHome || !sessionId || !SAFE_ID.test(sessionId)) return ''
  const bases = [sessionId, `session-${sessionId}`]
  for (const base of bases) {
    const file = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${base}.json`)
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8')).record || {}
      const rows = record.rows || {}
      const direct = rows.title && rows.title.val
      if (typeof direct === 'string' && direct.trim()) return direct.trim()
      const snapshot = rows.titleSnapshot && rows.titleSnapshot.val
      if (snapshot && typeof snapshot.title === 'string' && snapshot.title.trim()) return snapshot.title.trim()
    } catch {
      /* 下一个候选 */
    }
  }
  return ''
}

export class DshMetadata {
  constructor({ dshHome } = {}) {
    this.dshHome = dshHome || ''
    this.workspace = { bySession: new Map(), archived: new Set(), mtimeMs: 0 }
    this._workspaceCheckedAt = 0
    this._titles = new Map()
  }

  refresh(force = false) {
    const file = this.dshHome ? path.join(this.dshHome, 'storages', 'workspace.json') : ''
    let st = null
    try { st = file ? fs.statSync(file) : null } catch { /* 可能不存在 */ }
    const mtime = st ? st.mtimeMs : -1
    if (force || mtime !== this._workspaceCheckedAt) {
      this._workspaceCheckedAt = mtime
      this.workspace = readWorkspaceState(this.dshHome)
      this.workspace.mtimeMs = mtime
    }
  }

  isArchived(sessionId) {
    return this.workspace.archived.has(sessionId)
  }

  workspaceOf(sessionId, cwd) {
    const hit = this.workspace.bySession.get(sessionId)
    if (hit && hit.title) return hit.title
    const base = String(cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()
    return base || ''
  }

  titleOf(sessionId, fallback = '') {
    if (!this.dshHome || !sessionId || !SAFE_ID.test(sessionId)) return fallback || ''
    const bases = [sessionId, `session-${sessionId}`]
    let cached = this._titles.get(sessionId)
    // stat 两次候选文件；只有 mtime 变化时才重新读 JSON
    for (const base of bases) {
      const file = path.join(this.dshHome, 'storages', 'session_projcache', 'sessions', `${base}.json`)
      let st
      try { st = fs.statSync(file) } catch { continue }
      if (!cached || cached.base !== base || cached.mtimeMs !== st.mtimeMs) {
        const title = projectionTitle(this.dshHome, base)
        cached = { base, mtimeMs: st.mtimeMs, title }
        this._titles.set(sessionId, cached)
      }
      if (cached.title) return cached.title
    }
    return fallback || ''
  }
}
