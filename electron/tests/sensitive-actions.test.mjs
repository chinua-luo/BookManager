import test from 'node:test'
import assert from 'node:assert/strict'
import { createMutationGate, createSensitiveActions, isTrustedSender } from '../sensitive-actions.mjs'
import { allowedBridgePath } from '../ipc-policy.mjs'

function fixture() {
  const calls = []
  const frame = { url: 'http://127.0.0.1:123/' }
  const win = { isDestroyed: () => false, webContents: { mainFrame: frame } }
  const event = { sender: win.webContents, senderFrame: frame }
  let allowed = true
  const service = createSensitiveActions({
    trusted: e => allowed && isTrustedSender(e, win, 'http://127.0.0.1:123'),
    select: async () => '/chosen', confirm: async () => true,
    post: async (path, payload) => { calls.push([path, payload]); return { ok: true } },
    read: async () => ({ name: 'Books', folderPath: 'Library / Books', folderCount: 1, itemCount: 2, uniqueSize: 30, mirrorCount: 2 })
  })
  return { calls, event, service, frame, deny: () => { allowed = false } }
}

test('six privileged actions use fixed backend paths, native selection and separate authority', async () => {
  const f = fixture()
  for (const action of ['delete-folder', 'delete-item', 'delete-underlying', 'replace', 'export']) await f.service(f.event, action, 5)
  await f.service(f.event, 'migrate')
  assert.deepEqual(f.calls, [
    ['/api/folders/5/delete', {}], ['/api/items/5/delete', {}],
    ['/api/items/5/delete-underlying', {}], ['/api/documents/5/replace', { path: '/chosen' }],
    ['/api/folders/5/export', { targetPath: '/chosen' }], ['/api/settings/data/migrate', { path: '/chosen' }]
  ])
  for (const [path] of f.calls) assert.equal(allowedBridgePath('POST', path), false)
  assert.equal(allowedBridgePath('POST', '/api/items/5/rename'), true)
})

test('confirmation names and locations come from the authenticated backend', async () => {
  let prompt
  const service = createSensitiveActions({
    trusted: () => true,
    read: async path => { assert.equal(path, '/api/internal/confirmation/items/7'); return { name: 'Actual book.pdf', folderPath: 'Library / Private', mirrorCount: 3 } },
    confirm: async (_title, text) => { prompt = text; return false },
    post: async () => { throw Error('should not post') }
  })
  assert.equal(await service({}, 'delete-underlying', 7), null)
  assert.match(prompt, /Actual book\.pdf/)
  assert.match(prompt, /Library \/ Private/)
  assert.match(prompt, /镜像：3 个/)
  assert.ok(prompt.includes('\n'))
})

test('single mirror deletion prompt reflects verified mirror count', async () => {
  let mirrorCount = 1
  let message = ''
  const service = createSensitiveActions({ trusted: () => true,
    read: async () => ({ name: 'Book', folderPath: 'Library', mirrorCount }),
    confirm: async (_title, text) => { message = text; return false }, post: async () => { throw Error('unexpected post') } })
  await service({}, 'delete-item', 1)
  assert.equal(message, '删除此唯一镜像？\n对象编号：1\n文件：Book\n书库路径：Library\n同一底层文档的镜像：1 个')
  mirrorCount = 3
  await service({}, 'delete-item', 1)
  assert.equal(message, '删除此镜像？\n对象编号：1\n文件：Book\n书库路径：Library\n同一底层文档的镜像：3 个')
  for (const invalid of [0, -1, null, '1', undefined]) {
    mirrorCount = invalid
    await assert.rejects(service({}, 'delete-item', 1), /Invalid mirror count/)
  }
})

test('folder deletion retains its exit cleanup warning', async () => {
  let message = ''
  const service = createSensitiveActions({ trusted: () => true,
    read: async () => ({ name: 'Book', folderPath: 'Library', folderCount: 0, itemCount: 1 }),
    confirm: async (_title, text) => { message = text; return false }, post: async () => {} })
  await service({}, 'delete-folder', 2)
  assert.match(message, /正常退出时永久清理/)
})

test('rejects other frames, origins, unknown actions and bad identifiers before posting', async () => {
  const f = fixture()
  await assert.rejects(f.service({ ...f.event, senderFrame: { url: f.frame.url } }, 'delete-item', 2))
  await assert.rejects(f.service(f.event, 'delete-item', '../../x'))
  await assert.rejects(f.service(f.event, 'migrate', '/forged'))
  await assert.rejects(f.service(f.event, 'bogus', 2))
  f.frame.url = 'https://evil.invalid/'
  await assert.rejects(f.service(f.event, 'delete-item', 2))
  assert.deepEqual(f.calls, [])
})

test('confirmation cancellation and concurrent requests never duplicate writes', async () => {
  let resolveConfirm
  const calls = []
  const service = createSensitiveActions({ trusted: () => true, read: async () => ({ name: 'Book', folderPath: 'Library', mirrorCount: 1 }), confirm: () => new Promise(resolve => { resolveConfirm = resolve }), post: async (...args) => { calls.push(args) } })
  const first = service({}, 'delete-underlying', 1)
  await assert.rejects(service({}, 'delete-item', 2), /正在进行/)
  await Promise.resolve()
  resolveConfirm(false)
  assert.equal(await first, null)
  assert.deepEqual(calls, [])
})

test('same-origin navigation invalidates outstanding confirmation', async () => {
  let revision = 0
  let called = false
  const service = createSensitiveActions({ trusted: () => true, generation: () => revision, read: async () => ({ name: 'Books', folderPath: 'Library', folderCount: 0, itemCount: 0 }), confirm: async () => { revision++; return true }, post: async () => { called = true } })
  await assert.rejects(service({}, 'delete-folder', 1), /Untrusted/)
  assert.equal(called, false)
})

test('cancel and navigation during native selection never post', async () => {
  const f = fixture()
  const cancel = createSensitiveActions({ trusted: () => true, select: async () => null, confirm: async () => true, post: async () => { throw Error('posted') } })
  assert.equal(await cancel(f.event, 'export', 1), null)
  const navigate = createSensitiveActions({ trusted: () => f.frame.url.startsWith('http:'), select: async () => { f.frame.url = 'https://evil.invalid/'; return '/selected' }, confirm: async () => true, post: async () => { throw Error('posted') } })
  await assert.rejects(navigate(f.event, 'replace', 1))
})
