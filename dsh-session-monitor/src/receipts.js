/**
 * 发送回执：按「设备+来源+会话+客户端请求编号」幂等。
 * 同编号重复到达返回原状态；同编号不同内容拒绝。回执只存哈希，不存正文。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex')
}

export class ReceiptStore {
  constructor({ file, now = () => Date.now() } = {}) {
    this.file = file
    this.now = now
    this.items = new Map()
    this._load()
  }

  _load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const list = Array.isArray(data && data.receipts) ? data.receipts : []
      for (const item of list) {
        if (item && item.key) this.items.set(item.key, item)
      }
    } catch {
      /* 空 */
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const list = [...this.items.values()]
      while (list.length > 2000) list.shift()
      this.items = new Map(list.map((item) => [item.key, item]))
      fs.writeFileSync(this.file, JSON.stringify({ receipts: list }, null, 2))
    } catch (error) {
      console.error('[receipts] save failed:', error && error.message)
    }
  }

  keyOf({ deviceId, source, sessionId, requestId }) {
    return [deviceId || 'local', source, sessionId, requestId].join('|')
  }

  get(params) {
    return this.items.get(this.keyOf(params)) || null
  }

  create({ deviceId, source, sessionId, requestId, text, textHash }) {
    const receipt = {
      key: this.keyOf({ deviceId, source, sessionId, requestId }),
      deviceId: deviceId || 'local',
      source,
      sessionId,
      requestId,
      textHash: typeof textHash === 'string' && textHash ? textHash : sha256(String(text || '').trim()),
      state: 'pending',
      messageId: null,
      via: null,
      error: '',
      createdAt: this.now(),
      updatedAt: this.now(),
    }
    this.items.set(receipt.key, receipt)
    this._save()
    return receipt
  }

  update(receipt, patch) {
    Object.assign(receipt, patch, { updatedAt: this.now() })
    this._save()
    return receipt
  }

  public(receipt) {
    return {
      requestId: receipt.requestId,
      state: receipt.state,
      messageId: receipt.messageId || null,
      via: receipt.via || null,
      error: receipt.error || '',
      createdAt: receipt.createdAt,
      updatedAt: receipt.updatedAt,
    }
  }

  /** 历史里出现与该请求 rpcId 对应的用户消息 → 标为已写入会话 */
  reconcile(sessionId, rpcIdMap) {
    let changed = false
    for (const receipt of this.items.values()) {
      if (receipt.sessionId !== sessionId) continue
      if (!rpcIdMap.has(receipt.requestId)) continue
      if (receipt.state === 'delivered') continue
      receipt.state = 'delivered'
      receipt.messageId = rpcIdMap.get(receipt.requestId) || receipt.messageId
      receipt.updatedAt = this.now()
      changed = true
    }
    if (changed) this._save()
  }
}
