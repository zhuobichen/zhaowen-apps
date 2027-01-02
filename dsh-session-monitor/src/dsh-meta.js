/**
 * DSH 的显示元数据：与 WebUI 侧栏/标题保持一致。
 *
 * - 工作区名称与归属：$DSH_HOME/storages/workspace.json
 *   tables.workspaces[wid].sessionIds 决定归属，title 是 WebUI 显示的组名
 *   （不是 cwd 的目录名，用户可以把工作区改名）；global.archivedSessionIds 是归档列表。
 * - 会话标题：$DSH_HOME/storages/session_projcache/sessions/<id>.json
 *   record.rows.title.val / titleSnapshot.val.title 是 WebUI 实际显示的标题；
 *   会话日志里的 session/title 事件可能滞后（例如导入的会话只有冷标题）。
 * - 待处理队列：同一份投影缓存里的 rows.inbox.val（next-turn / next-step）。
 */
import fs from 'node:fs'
import path from 'node:path'

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}$/

export function bareSessionId(id) {
  return String(id || '').replace(/^session-/, '')
}

export function withSessionPrefix(id) {
  const bare = bareSessionId(id)
  return bare ? `session-${bare}` : ''
}

export function dshHomeFromSessionsRoot(sessionsRoot) {
  if (!sessionsRoot) return ''
  return path.dirname(path.resolve(sessionsRoot))
}

export function readWorkspaceState(dshHome) {
  const result = { bySession: new Map(), archived: new Set(), workspaces: [], mtimeMs: 0 }
  if (!dshHome) return result
  const file = path.join(dshHome, 'storages', 'workspace.json')
  try {
    const st = fs.statSync(file)
    result.mtimeMs = st.mtimeMs
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    const archived = state.global && Array.isArray(state.global.archivedSessionIds) ? state.global.archivedSessionIds : []
    for (const id of archived) if (typeof id === 'string' && id) result.archived.add(bareSessionId(id))
    const workspaces = state.tables && state.tables.workspaces && typeof state.tables.workspaces === 'object'
      ? state.tables.workspaces : {}
    const order = state.global && Array.isArray(state.global.workspaceIds) ? state.global.workspaceIds : []
    const ids = [...order.filter((id) => workspaces[id]), ...Object.keys(workspaces).filter((id) => !order.includes(id))]
    for (const workspaceId of ids) {
      const ws = workspaces[workspaceId]
      if (!ws || typeof ws !== 'object') continue
      const title = typeof ws.title === 'string' && ws.title.trim() ? ws.title.trim() : workspaceId
      const sessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds.filter((id) => typeof id === 'string' && id) : []
      result.workspaces.push({ id: workspaceId, title, sessionIds })
      for (const sessionId of sessionIds) {
        result.bySession.set(bareSessionId(sessionId), { id: workspaceId, title })
      }
    }
  } catch {
    /* workspace.json 不存在/暂时不可读：退回日志推断 */
  }
  return result
}

function projectionPath(dshHome, base) {
  if (!dshHome || !base) return ''
  return path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${base}.json`)
}

function projectionRecord(dshHome, sessionId) {
  const bare = bareSessionId(sessionId)
  if (!dshHome || !bare || !SAFE_ID.test(bare)) return null
  for (const base of [bare, `session-${bare}`]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(projectionPath(dshHome, base), 'utf8'))
      if (parsed && parsed.record && typeof parsed.record === 'object') return parsed.record
    } catch {
      /* 下一个候选 */
    }
  }
  return null
}

function projectionTitle(dshHome, sessionId) {
  const record = projectionRecord(dshHome, sessionId)
  if (!record) return ''
  const rows = record.rows || {}
  const direct = rows.title && rows.title.val
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const snapshot = rows.titleSnapshot && rows.titleSnapshot.val
  if (snapshot && typeof snapshot.title === 'string' && snapshot.title.trim()) return snapshot.title.trim()
  return ''
}

function textFromContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

export class DshMetadata {
  constructor({ dshHome } = {}) {
    this.dshHome = dshHome || ''
    this.workspace = { bySession: new Map(), archived: new Set(), workspaces: [], mtimeMs: 0 }
    this._workspaceCheckedAt = 0
    this._titles = new Map()
  }

  refresh(force = false) {
    const file = this.dshHome ? path.join(this.dshHome, 'storages', 'workspace.json') : ''
    let st = null
    try {
      st = file ? fs.statSync(file) : null
    } catch {
      /* 可能不存在 */
    }
    const mtime = st ? st.mtimeMs : -1
    if (force || mtime !== this._workspaceCheckedAt) {
      this._workspaceCheckedAt = mtime
      this.workspace = readWorkspaceState(this.dshHome)
      this.workspace.mtimeMs = mtime
    }
  }

  isArchived(sessionId) {
    return this.workspace.archived.has(bareSessionId(sessionId))
  }

  workspaceOf(sessionId, cwd) {
    const hit = this.workspace.bySession.get(bareSessionId(sessionId))
    if (hit && hit.title) return hit.title
    const base = String(cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()
    return base || ''
  }

  /** 稳定的工作区编号：优先 DSH 的 workspaceId，否则用工作目录（同名工作区可区分） */
  workspaceIdOf(sessionId, cwd) {
    const hit = this.workspace.bySession.get(bareSessionId(sessionId))
    if (hit && hit.id) return hit.id
    const dir = String(cwd || '').trim()
    return dir ? 'cwd:' + dir : ''
  }

  /** 侧栏里能看到的所有未归档会话（按工作区顺序） */
  listWorkspaceSessions() {
    const out = []
    const seen = new Set()
    for (const ws of this.workspace.workspaces || []) {
      for (const raw of ws.sessionIds || []) {
        const bare = bareSessionId(raw)
        if (!bare || seen.has(bare)) continue
        if (this.workspace.archived.has(bare)) continue
        seen.add(bare)
        out.push({ sessionId: withSessionPrefix(raw), workspaceId: ws.id, workspace: ws.title })
      }
    }
    return out
  }

  titleOf(sessionId, fallback = '') {
    const bare = bareSessionId(sessionId)
    if (!this.dshHome || !bare || !SAFE_ID.test(bare)) return fallback || ''
    const bases = [bare, `session-${bare}`]
    let cached = this._titles.get(bare)
    // stat 两次候选文件；只有 mtime 变化时才重新读 JSON
    for (const base of bases) {
      const file = projectionPath(this.dshHome, base)
      let st
      try {
        st = fs.statSync(file)
      } catch {
        continue
      }
      if (!cached || cached.base !== base || cached.mtimeMs !== st.mtimeMs) {
        const title = projectionTitle(this.dshHome, base)
        cached = { base, mtimeMs: st.mtimeMs, title }
        this._titles.set(bare, cached)
      }
      if (cached.title) return cached.title
    }
    return fallback || ''
  }

  /** 投影缓存里的待处理收件箱（用户刚发出、还没落到 user/message 的消息） */
  inboxOf(sessionId) {
    const record = projectionRecord(this.dshHome, sessionId)
    const inbox = record && record.rows && record.rows.inbox && record.rows.inbox.val
    if (!inbox || typeof inbox !== 'object') return []
    const out = []
    const seen = new Set()
    const lists = [inbox['next-turn'], inbox['next-step'], inbox.nextTurn, inbox.nextStep]
    for (const list of lists) {
      if (!Array.isArray(list)) continue
      for (const msg of list) {
        if (!msg || typeof msg !== 'object' || msg.role !== 'user') continue
        const source = msg.source && typeof msg.source === 'object' ? msg.source : null
        if (source && source.kind && source.kind !== 'user' && source.kind !== 'user-rpc') continue
        const text = textFromContent(msg.content ?? msg.message?.content)
        if (!text) continue
        const msgId = typeof msg.id === 'string' ? msg.id : ''
        const key = msgId || text
        if (seen.has(key)) continue
        seen.add(key)
        out.push({
          role: 'user',
          text,
          at: 0,
          seq: 0,
          id: `pending:${msgId || out.length}`,
          msgId: msgId || null,
          rpcId: source && typeof source.rpcId === 'string' ? source.rpcId : null,
          pending: true,
        })
      }
    }
    return out
  }

  /** WebUI 当前会话模型（投影缓存 rows.modelSelection；pending 优先于 lastUsed）。 */
  modelSelectionOf(sessionId) {
    const record = projectionRecord(this.dshHome, sessionId)
    const row = record && record.rows && record.rows.modelSelection
    const val = row && row.val
    if (!val || typeof val !== 'object') return null
    const sel = val.pending ?? val.lastUsed ?? val.next ?? null
    if (!sel || typeof sel !== 'object' || typeof sel.provider !== 'string' || typeof sel.model !== 'string') return null
    return {
      provider: sel.provider,
      model: sel.model,
      ...(typeof sel.reasoningEffort === 'string' && sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
    }
  }
}
