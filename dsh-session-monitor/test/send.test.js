import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { validateSendRequest, sendDshViaBridge, createSender } from '../src/send.js'

test('发送请求只接受合法来源/ID/非空文本', () => {
  assert.equal(validateSendRequest({ source: 'dsh', sessionId: 'session-abc123', text: '你好' }).ok, true)
  assert.equal(validateSendRequest({ source: 'codex', sessionId: '11111111-2222-3333-4444-555555555555', text: 'hi' }).ok, true)
  assert.equal(validateSendRequest({ source: 'codex', sessionId: '../../etc', text: 'hi' }).ok, false)
  assert.equal(validateSendRequest({ source: 'dsh', sessionId: 'session-abc123', text: '   ' }).ok, false)
  assert.equal(validateSendRequest({ source: 'other', sessionId: 'x', text: 'hi' }).ok, false)
  assert.equal(validateSendRequest({ source: 'dsh', sessionId: 'session-abc123', text: 'x'.repeat(16001) }).ok, false)
})

test('DSH 本地桥：带 Bearer 令牌 POST，body 只含 sessionId/text', async () => {
  let received = null
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      received = { url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: true, messageId: 'm1' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-send-'))
  try {
    const port = server.address().port
    fs.writeFileSync(path.join(tmp, 'dsh-bridge.json'), JSON.stringify({ port, token: 'secret-token-1234567890' }))
    const r = await sendDshViaBridge({ appDataDir: tmp, dshHome: tmp, env: {}, sessionId: 'session-abc123', text: ' hello ' })
    assert.equal(r.ok, true)
    assert.equal(r.via, 'dsh-bridge')
    assert.equal(received.url, '/send')
    assert.equal(received.auth, 'Bearer secret-token-1234567890')
    assert.deepEqual(received.body, { sessionId: 'session-abc123', text: ' hello ' })
  } finally {
    server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('createSender：同一会话有发送中的请求时返回 SESSION_BUSY，不重复投递', async () => {
  let calls = 0
  const server = http.createServer((req, res) => {
    calls++
    req.resume()
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: true }))
    }, 80)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-send2-'))
  try {
    fs.writeFileSync(path.join(tmp, 'dsh-bridge.json'), JSON.stringify({ port: server.address().port, token: 'secret-token-1234567890' }))
    const sender = createSender({ appDataDir: tmp, dshHome: tmp, env: {} })
    const first = sender.send({ source: 'dsh', sessionId: 'session-abc123', text: 'first' })
    const second = await sender.send({ source: 'dsh', sessionId: 'session-abc123', text: 'second' })
    assert.equal(second.ok, false)
    assert.equal(second.code, 'SESSION_BUSY')
    assert.equal((await first).ok, true)
    assert.equal(calls, 1)
  } finally {
    server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
