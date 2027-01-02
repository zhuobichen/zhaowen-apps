/**
 * 设备配对与权限：每台手机换取独立凭据；先只给「监视」，再逐台授予阅读/发送。
 * 文件保存在 .data/devices.json（仅本机，不进仓库）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const ROLES = ['watch', 'read', 'send']
export const ROLE_LABELS = { watch: '监视（只看状态）', read: '可阅读（状态+历史）', send: '可发送（状态+历史+发消息）' }

export function rolePermissions(role) {
  return {
    watch: true,
    read: role === 'read' || role === 'send',
    send: role === 'send',
  }
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex')
}

export class DeviceStore {
  constructor({ file, now = () => Date.now() } = {}) {
    this.file = file
    this.now = now
    this.devices = []
    this.codes = new Map()
    this._load()
  }

  _load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.devices = Array.isArray(data && data.devices) ? data.devices : []
    } catch {
      this.devices = []
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify({ devices: this.devices }, null, 2))
    } catch (error) {
      console.error('[devices] save failed:', error && error.message)
    }
  }

  list() {
    return this.devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      role: d.role,
      permissions: rolePermissions(d.role),
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt || 0,
      revokedAt: d.revokedAt || null,
    }))
  }

  issueCode(ttlMs = 120_000) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
    const expiresAt = this.now() + ttlMs
    this.codes.set(code, { expiresAt, used: false })
    for (const [key, value] of this.codes) {
      if (this.now() > value.expiresAt + 60_000) this.codes.delete(key)
    }
    return { code, expiresAt, ttlMs }
  }

  peekCode(code) {
    const entry = this.codes.get(String(code || ''))
    if (!entry) return { ok: false, code: 'PAIR_CODE_INVALID', error: '配对码无效' }
    if (entry.used) return { ok: false, code: 'PAIR_CODE_USED', error: '配对码已使用' }
    if (this.now() > entry.expiresAt) {
      this.codes.delete(String(code))
      return { ok: false, code: 'PAIR_CODE_EXPIRED', error: '配对码已过期（2 分钟内有效）' }
    }
    return { ok: true }
  }

  pair({ code, name, platform }) {
    const checked = this.peekCode(code)
    if (!checked.ok) return checked
    const entry = this.codes.get(String(code))
    entry.used = true
    const token = crypto.randomBytes(24).toString('hex')
    const device = {
      id: `dev-${crypto.randomBytes(6).toString('hex')}`,
      name: String(name || '新设备').trim().slice(0, 60) || '新设备',
      platform: String(platform || '').trim().slice(0, 40),
      role: 'watch',
      tokenHash: hashToken(token),
      createdAt: this.now(),
      lastSeenAt: this.now(),
      revokedAt: null,
    }
    this.devices.push(device)
    this._save()
    return {
      ok: true,
      deviceId: device.id,
      deviceToken: token,
      role: device.role,
      permissions: rolePermissions(device.role),
    }
  }

  authenticate(token) {
    if (!token) return null
    const digest = hashToken(token)
    let found = null
    for (const device of this.devices) {
      if (device.revokedAt) continue
      const a = Buffer.from(String(device.tokenHash || ''), 'utf8')
      const b = Buffer.from(digest, 'utf8')
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) found = device
    }
    if (!found) return null
    found.lastSeenAt = this.now()
    return found
  }

  setRole(id, role) {
    if (!ROLES.includes(role)) return { ok: false, code: 'INVALID_ROLE', error: '未知的权限角色' }
    const device = this.devices.find((d) => d.id === id && !d.revokedAt)
    if (!device) return { ok: false, code: 'DEVICE_NOT_FOUND', error: '设备不存在或已撤销' }
    device.role = role
    this._save()
    return { ok: true, device: this.list().find((d) => d.id === id) }
  }

  revoke(id) {
    const device = this.devices.find((d) => d.id === id)
    if (!device) return { ok: false, code: 'DEVICE_NOT_FOUND', error: '设备不存在' }
    device.revokedAt = this.now()
    device.tokenHash = ''
    this._save()
    return { ok: true }
  }
}
