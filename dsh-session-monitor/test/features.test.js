import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import http from 'node:http'
import { resolveSessionFile } from '../src/history.js'
import { createBridgeHandler } from '../bridge/dsh-plugin/index.js'
import { createSender } from '../src/send.js'

function frame(obj) {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(obj) + '\n'))
}

test('文件通道只允许下载本会话引用过的本地文件与附件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-file-'))
  try {
    const target = path.join(root, 'output', 'report.txt')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, 'hello transfer')
    const outside = path.join(root, 'outside.txt')
    fs.writeFileSync(outside, 'must not leak')
    const hex = 'a'.repeat(64)
    const attachment = { attachmentId: `sha256:${hex}`, name: 'upload.bin', bytes: 5 }
    const object = path.join(root, 'attachments', 'v1', 'file-objects', hex.slice(0, 2), hex)
    fs.mkdirSync(path.dirname(object), { recursive: true })
    fs.writeFileSync(object, 'bytes')
    const link = target.replace(/\\/g, '/')
    const session = path.join(root, 'sessions', 'ws', 'session-file1234', 'session.v4.jsonl.zstd')
    fs.mkdirSync(path.dirname(session), { recursive: true })
    fs.writeFileSync(session, Buffer.concat([
      frame({ type: 'session', version: 4, id: 'session-file1234', cwd: 'D:\\work', isSeeded: false, delegationDepth: 0 }),
      frame({ type: 'user/message', seq: 0, time: 1000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '文件在这' }, { type: 'file', attachment }] } }),
      frame({ type: 'assistant/message', seq: 1, time: 1001, data: { message: { role: 'assistant', content: [{ type: 'text', text: `结果见 [report](${link})` }] } } }),
    ]))
    const sessionsRoot = path.join(root, 'sessions')
    const okPath = resolveSessionFile({ source: 'dsh', sessionsRoot, sessionId: 'session-file1234', filePath: target })
    assert.equal(okPath.ok, true)
    assert.equal(fs.readFileSync(okPath.path, 'utf8'), 'hello transfer')
    const okLink = resolveSessionFile({ source: 'dsh', sessionsRoot, sessionId: 'session-file1234', filePath: link })
    assert.equal(okLink.ok, true)
    const deny = resolveSessionFile({ source: 'dsh', sessionsRoot, sessionId: 'session-file1234', filePath: outside })
    assert.equal(deny.ok, false)
    assert.equal(deny.code, 'FILE_NOT_REFERENCED')
    const okAtt = resolveSessionFile({ source: 'dsh', sessionsRoot, sessionId: 'session-file1234', attachmentId: `sha256:${hex}` })
    assert.equal(okAtt.ok, true)
    assert.equal(okAtt.name, 'upload.bin')
    const badAtt = resolveSessionFile({ source: 'dsh', sessionsRoot, sessionId: 'session-file1234', attachmentId: `sha256:${'b'.repeat(64)}` })
    assert.equal(badAtt.ok, false)
    assert.equal(badAtt.code, 'FILE_NOT_REFERENCED')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('DSH 桥新增模型目录与会话模型切换接口（Bearer 鉴权、参数校验）', async () => {
  let selected = null
  const ctx = {
    get: (name) => name === 'modelController' ? {
      catalog: async () => ({ groups: [{ id: 'ds', name: 'DeepSeek', models: [{ id: 'm1', name: 'M1', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }] } }] }] }),
    } : undefined,
    sessionController: {
      prompt: async () => {},
      selectModel: async (req) => { selected = req; return { selected: req } },
    },
  }
  const token = 'bridge-token-1234567890'
  const server = http.createServer((req, res) => { Promise.resolve(createBridgeHandler(ctx, token)(req, res)).catch(() => res.end()) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const unauth = await fetch(`${base}/models`)
    assert.equal(unauth.status, 401)
    const models = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${token}` } })
    const modelBody = await models.json()
    assert.equal(modelBody.ok, true)
    assert.equal(modelBody.catalog.groups[0].models[0].id, 'm1')
    const bad = await fetch(`${base}/select-model`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'bad id', provider: 'ds', model: 'm1' }) })
    assert.equal(bad.status, 400)
    const pick = await fetch(`${base}/select-model`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'session-model1234', provider: 'ds', model: 'm1', reasoningEffort: 'high' }) })
    const pickBody = await pick.json()
    assert.equal(pickBody.ok, true)
    assert.equal(pickBody.selected.model, 'm1')
    assert.deepEqual(selected, { sessionId: 'session-model1234', provider: 'ds', model: 'm1', reasoningEffort: 'high' })
  } finally {
    server.close()
  }
})

test('DSH 桥未运行时发送明确失败，不再走 headless 假成功', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-nobridge-'))
  try {
    const sender = createSender({ appDataDir: root, dshHome: root, env: {} })
    const result = await sender.send({ source: 'dsh', sessionId: 'session-abc123', text: 'hello' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'BRIDGE_UNAVAILABLE')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
