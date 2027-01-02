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
import { readDshHistory } from '../src/history.js'
import { sendDshAttachmentViaBridge } from '../src/send.js'
import { ReceiptStore } from '../src/receipts.js'
import { readDshBalance } from '../src/balance.js'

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
    } : name === 'llm' ? {
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, inputModalities: ['text', 'image'] }),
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
    const modelInfo = await fetch(`${base}/model-info?provider=ds&model=deepseek-flash`, { headers: { authorization: `Bearer ${token}` } })
    const modelInfoBody = await modelInfo.json()
    assert.equal(modelInfoBody.ok, true)
    assert.deepEqual(modelInfoBody.info.inputModalities, ['text', 'image'])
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

test('DSH 桥附件上传：原始流进入图片/文件上传服务，再用 receipt 提示目标会话', async () => {
  const calls = { uploads: [], prompts: [] }
  const fileUploads = {
    uploadImageStream: async (request) => {
      let bytes = 0
      for await (const chunk of request.data) bytes += chunk.length
      calls.uploads.push({ type: 'image', sessionId: request.sessionId, name: request.name, mediaType: request.mediaType, bytes })
      return { receiptId: 'receipt-image-1', image: { attachmentId: `sha256:${'c'.repeat(64)}`, mediaType: 'image/jpeg', bytes, width: 4, height: 3, name: request.name } }
    },
    uploadStream: async (request) => {
      let bytes = 0
      for await (const chunk of request.data) bytes += chunk.length
      calls.uploads.push({ type: 'file', sessionId: request.sessionId, name: request.name, bytes })
      return { receiptId: 'receipt-file-1', file: { attachmentId: `sha256:${'d'.repeat(64)}`, name: request.name, bytes } }
    },
  }
  const ctx = {
    get: (name) => name === 'fileUploads' ? fileUploads : undefined,
    sessionController: {
      prompt: async (request) => { calls.prompts.push(request) },
    },
  }
  const token = 'bridge-token-attachment-123456'
  const server = http.createServer((req, res) => { Promise.resolve(createBridgeHandler(ctx, token)(req, res)).catch(() => res.end()) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const unauth = await fetch(`${base}/send-attachment?sessionId=session-abc123&kind=file&name=a.txt`, { method: 'POST', body: 'hi' })
    assert.equal(unauth.status, 401)
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
    const imageUrl = new URL(`${base}/send-attachment`)
    for (const [k, v] of Object.entries({ sessionId: 'session-abc123', kind: 'image', name: 'photo.jpg', mediaType: 'image/jpeg', requestId: 'req-image-12345678', text: '看图' })) imageUrl.searchParams.set(k, v)
    const imageRes = await fetch(imageUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: jpeg,
    })
    const imageBody = await imageRes.json()
    assert.equal(imageRes.status, 200)
    assert.equal(imageBody.ok, true)
    assert.equal(imageBody.receiptId, 'receipt-image-1')
    assert.equal(calls.uploads[0].type, 'image')
    assert.equal(calls.uploads[0].bytes, jpeg.length)
    assert.equal(calls.prompts[0].sessionId, 'session-abc123')
    assert.equal(calls.prompts[0].content[0].text, '看图')
    assert.deepEqual(calls.prompts[0].content[1], { type: 'file', receiptId: 'receipt-image-1' })
    // 未支持图片类型必须拒绝，且不应调用上传服务
    const badUrl = new URL(`${base}/send-attachment`)
    for (const [k, v] of Object.entries({ sessionId: 'session-abc123', kind: 'image', name: 'photo.heic', mediaType: 'image/heic' })) badUrl.searchParams.set(k, v)
    const bad = await fetch(badUrl, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: 'not-an-image' })
    assert.equal(bad.status, 400)
    assert.equal((await bad.json()).code, 'UNSUPPORTED_IMAGE_TYPE')
    assert.equal(calls.uploads.length, 1)
    // 普通文件（可带空文字说明）
    const fileUrl = new URL(`${base}/send-attachment`)
    for (const [k, v] of Object.entries({ sessionId: 'session-abc123', kind: 'file', name: 'report.pdf', requestId: 'req-file-12345678' })) fileUrl.searchParams.set(k, v)
    const fileRes = await fetch(fileUrl, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: 'pdf-bytes' })
    const fileBody = await fileRes.json()
    assert.equal(fileBody.ok, true)
    assert.equal(fileBody.receiptId, 'receipt-file-1')
    assert.equal(calls.uploads[1].type, 'file')
    assert.equal(calls.prompts[1].content.length, 1)
    assert.deepEqual(calls.prompts[1].content[0], { type: 'file', receiptId: 'receipt-file-1' })
  } finally {
    server.close()
  }
})

test('DSH 桥多附件：按 DSM2 帧顺序上传图片和文件，再用多个 receipt 合并成一条 prompt', async () => {
  const calls = { uploads: [], prompts: [] }
  const fileUploads = {
    uploadImageStream: async (request) => {
      let bytes = 0
      for await (const chunk of request.data) bytes += chunk.length
      calls.uploads.push({ type: 'image', name: request.name, mediaType: request.mediaType, bytes })
      return { receiptId: 'receipt-img-a', image: { attachmentId: `sha256:${'1'.repeat(64)}`, name: request.name, bytes } }
    },
    uploadStream: async (request) => {
      let bytes = 0
      for await (const chunk of request.data) bytes += chunk.length
      calls.uploads.push({ type: 'file', name: request.name, bytes })
      return { receiptId: 'receipt-file-b', file: { attachmentId: `sha256:${'2'.repeat(64)}`, name: request.name, bytes } }
    },
  }
  const ctx = {
    get: (name) => name === 'fileUploads' ? fileUploads : undefined,
    sessionController: { prompt: async (request) => { calls.prompts.push(request) } },
  }
  const token = 'bridge-token-multi-1234567890'
  const server = http.createServer((req, res) => { Promise.resolve(createBridgeHandler(ctx, token)(req, res)).catch(() => res.end()) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const meta = {
      sessionId: 'session-abc123',
      requestId: 'req-multi-12345678',
      text: '这两张一起看',
      files: [
        { kind: 'image', name: 'a.jpg', mediaType: 'image/jpeg', bytes: 4 },
        { kind: 'file', name: 'b.txt', mediaType: '', bytes: 5 },
      ],
    }
    const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8')
    const header = Buffer.alloc(8)
    header.write('DSM2', 0, 'ascii')
    header.writeUInt32BE(metaBuf.length, 4)
    const body = Buffer.concat([header, metaBuf, Buffer.from('AAAA'), Buffer.from('BBBBB')])
    const res = await fetch(`${base}/send-attachments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body,
    })
    const result = await res.json()
    assert.equal(res.status, 200)
    assert.equal(result.ok, true)
    assert.deepEqual(result.receipts, ['receipt-img-a', 'receipt-file-b'])
    assert.equal(calls.uploads.length, 2)
    assert.deepEqual(calls.uploads[0], { type: 'image', name: 'a.jpg', mediaType: 'image/jpeg', bytes: 4 })
    assert.deepEqual(calls.uploads[1], { type: 'file', name: 'b.txt', bytes: 5 })
    assert.equal(calls.prompts.length, 1)
    assert.equal(calls.prompts[0].requestId, 'req-multi-12345678')
    assert.deepEqual(calls.prompts[0].content, [
      { type: 'text', text: '这两张一起看' },
      { type: 'file', receiptId: 'receipt-img-a' },
      { type: 'file', receiptId: 'receipt-file-b' },
    ])
    // 声明的文件字节数与实际不一致时必须拒绝，且不调用 prompt
    const badMeta = { ...meta, files: [{ kind: 'image', name: 'a.jpg', mediaType: 'image/jpeg', bytes: 9 }] }
    const badMetaBuf = Buffer.from(JSON.stringify(badMeta), 'utf8')
    const badHeader = Buffer.alloc(8)
    badHeader.write('DSM2', 0, 'ascii')
    badHeader.writeUInt32BE(badMetaBuf.length, 4)
    const bad = await fetch(`${base}/send-attachments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: Buffer.concat([badHeader, badMetaBuf, Buffer.from('AAAA')]),
    })
    assert.equal(bad.status, 400)
    assert.equal(calls.prompts.length, 1)
  } finally {
    server.close()
  }
})

test('图片附件历史：提取 image block，并只允许下载本会话引用的图片对象', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-image-'))
  try {
    const hex = 'e'.repeat(64)
    const image = { attachmentId: `sha256:${hex}`, mediaType: 'image/jpeg', bytes: 12, width: 64, height: 48, name: 'photo.jpg' }
    const object = path.join(root, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex)
    fs.mkdirSync(path.dirname(object), { recursive: true })
    fs.writeFileSync(object, 'jpeg-bytes!!')
    const session = path.join(root, 'sessions', 'ws', 'session-image1234', 'session.v4.jsonl.zstd')
    fs.mkdirSync(path.dirname(session), { recursive: true })
    fs.writeFileSync(session, Buffer.concat([
      frame({ type: 'session', version: 4, id: 'session-image1234', cwd: 'D:\\work' }),
      frame({ type: 'user/message', seq: 0, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '看这张图' }, { type: 'image', attachment: image }] } }),
    ]))
    const sessionsRoot = path.join(root, 'sessions')
    const hist = readDshHistory({ sessionsRoot, sessionId: 'session-image1234', limit: 10 })
    assert.equal(hist.ok, true)
    assert.equal(hist.messages[0].text, '看这张图')
    assert.equal(hist.messages[0].images.length, 1)
    assert.equal(hist.messages[0].images[0].name, 'photo.jpg')
    assert.equal(hist.messages[0].images[0].width, 64)
    const resolved = resolveSessionFile({ source: 'dsh', sessionsRoot, sessionId: 'session-image1234', attachmentId: `sha256:${hex}` })
    assert.equal(resolved.ok, true)
    assert.equal(resolved.kind, 'image')
    assert.equal(resolved.path, object)
    const deny = resolveSessionFile({ source: 'dsh', sessionsRoot, sessionId: 'session-image1234', attachmentId: `sha256:${'f'.repeat(64)}` })
    assert.equal(deny.ok, false)
    assert.equal(deny.code, 'FILE_NOT_REFERENCED')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('sendDshAttachmentViaBridge：原始字节流 + 查询元数据，桥接受后返回回执', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-stream-'))
  let captured = null
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1')
      captured = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), bytes: Buffer.concat(chunks).toString('utf8'), auth: req.headers.authorization }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: true, messageId: captured.query.requestId, attachment: { name: 'note.txt', bytes: 5 } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    fs.writeFileSync(path.join(root, 'monitor-bridge.json'), JSON.stringify({ port: server.address().port, token: 'bridge-secret-1234567890' }))
    fs.writeFileSync(path.join(root, 'payload.txt'), 'hello')
    const result = await sendDshAttachmentViaBridge({
      appDataDir: root,
      dshHome: root,
      env: {},
      sessionId: 'session-abc123',
      text: '说明',
      requestId: 'req-stream-12345678',
      kind: 'file',
      name: 'note.txt',
      mediaType: '',
      contentLength: 5,
      openStream: () => fs.createReadStream(path.join(root, 'payload.txt')),
    })
    assert.equal(result.ok, true)
    assert.equal(captured.method, 'POST')
    assert.equal(captured.path, '/send-attachment')
    assert.equal(captured.query.text, '说明')
    assert.equal(captured.bytes, 'hello')
    assert.equal(captured.auth, 'Bearer bridge-secret-1234567890')
  } finally {
    server.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('服务重启后遗留 pending 回执会被标为失败，避免同请求编号永久卡住', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-receipt-'))
  try {
    const file = path.join(root, 'receipts.json')
    const store = new ReceiptStore({ file })
    const receipt = store.create({ deviceId: 'dev-1', source: 'dsh', sessionId: 'session-abc123', requestId: 'req-stale-12345678', text: 'hi' })
    assert.equal(receipt.state, 'pending')
    store.failStalePending()
    const reloaded = new ReceiptStore({ file })
    const again = reloaded.get({ deviceId: 'dev-1', source: 'dsh', sessionId: 'session-abc123', requestId: 'req-stale-12345678' })
    assert.equal(again.state, 'failed')
    assert.match(again.error, /重启|中断/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('DeepSeek 余额：只读取 DSH 余额插件落盘读数；未安装时明确提示不可用', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-balance-'))
  try {
    const missing = readDshBalance({ dshHome: root, now: 1_000_000 })
    assert.equal(missing.ok, true)
    assert.equal(missing.available, false)
    assert.match(missing.line, /余额/)
    const dir = path.join(root, 'plugins', 'dsh-balance')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      reading: { kind: 'ok', amount: '¥7.23', total: 7.23, atMs: 1_000_000 - 3 * 60_000, note: null },
      samples: [],
    }))
    const ok = readDshBalance({ dshHome: root, now: 1_000_000 })
    assert.equal(ok.available, true)
    assert.equal(ok.amount, '¥7.23')
    assert.equal(ok.total, 7.23)
    assert.match(ok.line, /DeepSeek 余额 ¥7\.23/)
    assert.match(ok.line, /3 分钟前/)
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ reading: { kind: 'no-key', amount: null, total: null, atMs: 1_000_000, note: 'no key' }, samples: [] }))
    const noKey = readDshBalance({ dshHome: root, now: 1_000_000 })
    assert.equal(noKey.available, false)
    assert.match(noKey.line, /no key/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
