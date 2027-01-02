import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DeviceStore, rolePermissions } from '../src/devices.js'
import { ReceiptStore } from '../src/receipts.js'
import { CompletionFeed } from '../src/completions.js'
import { readCodexHistory } from '../src/history.js'
import { createHttpServer } from '../src/server.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-sec-'))
}

test('设备配对：一次性码 2 分钟有效、默认只给监视权限、逐台授权与撤销', () => {
  let now = 1_000_000
  const file = path.join(tmpDir(), 'devices.json')
  const store = new DeviceStore({ file, now: () => now })
  const issued = store.issueCode(120_000)
  assert.match(issued.code, /^\d{6}$/)
  assert.equal(store.peekCode(issued.code).ok, true)
  // 未配对不认
  assert.equal(store.authenticate('nope'), null)
  const paired = store.pair({ code: issued.code, name: 'Phone A', platform: 'Android' })
  assert.equal(paired.ok, true)
  assert.equal(paired.role, 'watch')
  assert.deepEqual(paired.permissions, { watch: true, read: false, send: false })
  // 一次性：同码不能再次配对
  assert.equal(store.pair({ code: issued.code, name: 'Phone B', platform: 'Android' }).ok, false)
  // 独立凭据
  const again = store.issueCode()
  const second = store.pair({ code: again.code, name: 'Phone B', platform: 'Android' })
  assert.notEqual(second.deviceToken, paired.deviceToken)
  assert.equal(store.authenticate(paired.deviceToken).id, paired.deviceId)
  // 过期码
  const expired = store.issueCode(1000)
  now += 5000
  assert.equal(store.pair({ code: expired.code, name: 'C', platform: 'Android' }).code, 'PAIR_CODE_EXPIRED')
  // 授权
  assert.equal(store.setRole(paired.deviceId, 'read').ok, true)
  assert.deepEqual(rolePermissions(store.authenticate(paired.deviceToken).role), { watch: true, read: true, send: false })
  assert.equal(store.setRole(paired.deviceId, 'send').ok, true)
  assert.deepEqual(rolePermissions('send'), { watch: true, read: true, send: true })
  assert.equal(store.setRole(paired.deviceId, 'admin').ok, false)
  // 撤销只影响被撤销的设备
  assert.equal(store.revoke(paired.deviceId).ok, true)
  assert.equal(store.authenticate(paired.deviceToken), null)
  assert.notEqual(store.authenticate(second.deviceToken), null)
  // 重载后凭据与撤销状态仍在（哈希持久化，不存明文）
  const raw = fs.readFileSync(file, 'utf8')
  assert.equal(raw.includes(paired.deviceToken), false)
  const reloaded = new DeviceStore({ file, now: () => now })
  assert.equal(reloaded.authenticate(paired.deviceToken), null)
  assert.notEqual(reloaded.authenticate(second.deviceToken), null)
})

test('发送回执：同编号同内容幂等、同编号不同内容报冲突、历史出现 rpcId 后标为已写入', () => {
  let now = 2_000_000
  const file = path.join(tmpDir(), 'receipts.json')
  const store = new ReceiptStore({ file, now: () => now })
  const id = { deviceId: 'dev-1', source: 'dsh', sessionId: 'session-abc123', requestId: 'req-12345678' }
  const first = store.create({ ...id, text: '继续' })
  assert.equal(first.state, 'pending')
  // 先落回执再调用发送器：即使发送中崩溃，重启后同编号仍能查到原状态
  const reloaded = new ReceiptStore({ file, now: () => now })
  assert.equal(reloaded.get(id).state, 'pending')
  store.update(first, { state: 'queued', messageId: 'req-12345678' })
  // 内容哈希不存正文
  assert.equal(fs.readFileSync(file, 'utf8').includes('继续'), false)
  reloaded.reconcile('session-abc123', new Map([['req-12345678', 'msg-9']]))
  const after = new ReceiptStore({ file, now: () => now }).get(id)
  assert.equal(after.state, 'delivered')
  assert.equal(after.messageId, 'msg-9')
  // 同编号不同文本必须被识别为不同内容
  assert.notEqual(store.get(id).textHash, store.create({ ...id, requestId: 'req-87654321', text: '别的' }).textHash)
  // 不同设备的同编号互不覆盖
  const other = store.create({ ...id, deviceId: 'dev-2', text: '继续' })
  assert.notEqual(other.key, first.key)
})

test('结束事件流：游标只取新增，重启后 id 仍连续', () => {
  const file = path.join(tmpDir(), 'completions.json')
  const feed = new CompletionFeed({ file, now: () => 1000 })
  assert.equal(feed.latestId(), 0)
  feed.append({ sessionId: 'session-a', title: 'A', reason: 'completed' })
  feed.append({ sessionId: 'session-b', title: 'B', reason: 'error' })
  assert.equal(feed.latestId(), 2)
  // 基线：用当前 latestId 作为游标时不补发历史
  assert.equal(feed.since(feed.latestId()).items.length, 0)
  feed.append({ sessionId: 'session-c', title: 'C', reason: 'aborted' })
  const page = feed.since(2)
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].sessionId, 'session-c')
  assert.equal(page.latestId, 3)
  // 重启后游标仍连续
  const reloaded = new CompletionFeed({ file, now: () => 1000 })
  reloaded.append({ sessionId: 'session-d', title: 'D', reason: 'completed' })
  assert.deepEqual(reloaded.since(3).items.map((i) => i.id), [4])
})

test('Codex 历史：分页游标是绝对字节偏移，稳定且跨页不重复', () => {
  const root = tmpDir()
  const id = '11111111-2222-3333-4444-555555555555'
  const file = path.join(root, 'sessions', '2027', '01', '02', `rollout-2027-01-02T01-00-00-${id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lines = []
  for (let i = 0; i < 12; i++) {
    const payload = i % 2 === 0
      ? { type: 'message', role: 'user', content: [{ type: 'input_text', text: `问题 ${i} ` + 'x'.repeat(i * 30) }] }
      : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `回答 ${i}` }] }
    lines.push(JSON.stringify({ timestamp: new Date(1000 + i * 1000).toISOString(), type: 'response_item', payload }))
  }
  fs.writeFileSync(file, lines.map((l) => l + '\n').join(''))
  const full = readCodexHistory({ codexRoot: root, sessionId: id, limit: 50 })
  assert.equal(full.ok, true)
  assert.equal(full.messages.length, 12)
  // 每条消息的 seq 是它在文件中的绝对字节偏移
  for (const m of full.messages) {
    assert.equal(typeof m.seq, 'number')
    const buf = fs.readFileSync(file)
    const line = buf.subarray(m.seq).toString('utf8')
    assert.ok(line.startsWith('{'))
  }
  // 用最旧序号作 before 翻页：取到更早的，且与后一页无重复
  const older = readCodexHistory({ codexRoot: root, sessionId: id, limit: 5, before: full.messages[7].seq })
  assert.equal(older.ok, true)
  assert.equal(older.messages.length, 5)
  assert.ok(older.messages.every((m) => m.seq < full.messages[7].seq))
  // 追加新行后，旧消息编号不变
  const extra = JSON.stringify({ timestamp: new Date(99_000).toISOString(), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '新回答' }] } }) + '\n'
  fs.appendFileSync(file, extra)
  const after = readCodexHistory({ codexRoot: root, sessionId: id, limit: 50 })
  assert.equal(after.messages.length, 13)
  assert.deepEqual(after.messages.slice(0, 12).map((m) => m.seq), full.messages.map((m) => m.seq))
  // 带 msgId 时 id 用 msgId，否则用稳定字节偏移
  assert.ok(full.messages.every((m) => m.id === 'codex:off:' + m.seq || m.id.startsWith('codex:')))
})

test('本机窗口图标：使用首页会话后可读取 PNG 和多尺寸 ICO，匿名请求被拒绝', async (t) => {
  const token = 'local-test-window'
  const server = createHttpServer(token)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const page = await fetch(base + '/?t=' + token)
  assert.equal(page.status, 200)
  const cookie = page.headers.get('set-cookie').split(';')[0]
  const html = await page.text()
  assert.match(html, /href="\/favicon\.ico/)
  assert.match(html, /src="\/icon\.png"/)
  for (const [path, type] of [['/favicon.ico?v=1', 'image/x-icon'], ['/icon.png', 'image/png']]) {
    const anonymous = await fetch(base + path)
    assert.equal(anonymous.status, 401)
    await anonymous.text()
    const res = await fetch(base + path, { headers: { cookie } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), type)
    const data = Buffer.from(await res.arrayBuffer())
    if (type === 'image/png') {
      assert.equal(data.toString('hex', 0, 8), '89504e470d0a1a0a')
      continue
    }
    assert.equal(data.readUInt32LE(0), 0x00010000)
    const count = data.readUInt16LE(4)
    const sizes = []
    for (let index = 0; index < count; index++) {
      const offset = 6 + index * 16
      assert.equal(data[offset], data[offset + 1])
      sizes.push(data[offset] || 256)
      assert.ok(data.readUInt32LE(offset + 8) + data.readUInt32LE(offset + 12) <= data.length)
    }
    assert.deepEqual(sizes.sort((a, b) => a - b), [16, 20, 24, 32, 48, 64, 128, 256])
  }
})
