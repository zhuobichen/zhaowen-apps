/**
 * 会话结束事件流（可分页游标）：手机断线重连后按 since 补齐漏掉的完成通知，
 * 首次配对只取基线不补发历史。
 */
import fs from 'node:fs'
import path from 'node:path'

export class CompletionFeed {
  constructor({ file, now = () => Date.now() } = {}) {
    this.file = file
    this.now = now
    this.items = []
    this.nextId = 1
    this._load()
  }

  _load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.items = Array.isArray(data && data.items) ? data.items : []
      const maxId = this.items.reduce((m, item) => Math.max(m, Number(item.id) || 0), 0)
      this.nextId = Math.max(Number(data && data.nextId) || 1, maxId + 1)
    } catch {
      this.items = []
      this.nextId = 1
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify({ nextId: this.nextId, items: this.items.slice(-500) }, null, 2))
    } catch (error) {
      console.error('[completions] save failed:', error && error.message)
    }
  }

  append(item) {
    const record = {
      id: this.nextId++,
      at: this.now(),
      source: item.source || 'dsh',
      sessionId: item.sessionId,
      title: item.title || '未命名会话',
      workspace: item.workspace || '',
      endedAt: item.endedAt || 0,
      durationMs: item.durationMs ?? null,
      reason: item.reason || 'completed',
      turn: item.turn ?? null,
    }
    this.items.push(record)
    if (this.items.length > 500) this.items = this.items.slice(-500)
    this._save()
    return record
  }

  latestId() {
    return this.items.length ? Number(this.items[this.items.length - 1].id) : this.nextId - 1
  }

  since(sinceId) {
    const cursor = Number(sinceId)
    const items = Number.isFinite(cursor) ? this.items.filter((item) => Number(item.id) > cursor) : []
    return { items, latestId: this.latestId() }
  }
}
