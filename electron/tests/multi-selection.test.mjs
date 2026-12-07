import test from 'node:test'
import assert from 'node:assert/strict'
import { createMultiSelection } from '../src/multi-selection.js'
import { createBatchAction } from '../batch-action.mjs'
import { createMutationGate } from '../sensitive-actions.mjs'
import { allowedBridgePath } from '../ipc-policy.mjs'

test('selection toggles by typed identity, isolates scopes and enforces limit', () => {
  const s = createMultiSelection(2)
  s.set('content', { kind: 'file', id: 1 })
  assert.equal(s.toggle('content', { kind: 'folder', id: 1 }), true)
  assert.equal(s.values('content').length, 2)
  assert.equal(s.toggle('content', { kind: 'file', id: 2 }), false)
  assert.equal(s.values('tree').length, 0)
  s.toggle('content', { kind: 'folder', id: 1 })
  assert.deepEqual(s.values('content'), [{ kind: 'file', id: 1 }])
  s.set('tree', { kind: 'folder', id: 3 }); s.clear('content')
  assert.equal(s.values('tree').length, 1)
  s.retain('tree', object => object.id !== 3)
  assert.equal(s.values('tree').length, 0)
})

test('context keeps selected group or replaces it for an unselected row', () => {
  const s = createMultiSelection()
  s.set('content', { kind: 'file', id: 1 })
  s.toggle('content', { kind: 'folder', id: 2 })
  assert.equal(s.context('content', { kind: 'file', id: 1 }).length, 2)
  assert.deepEqual(s.context('content', { kind: 'file', id: 3 }), [{ kind: 'file', id: 3 }])
})

test('batch confirmation copies payload and blocks generic endpoint access', async () => {
  const calls = []
  const req = { action: 'delete', library_id: 'library', objects: [{ kind: 'file', id: 1 }], target_id: null }
  const invoke = createBatchAction({ trusted: () => true, generation: () => 1, gate: createMutationGate(),
    post: async (url, payload) => { calls.push([url, payload]); return url.endsWith('preview') ? { fingerprint: 'abc', folderCount: 0, fileCount: 1, nestedFolderCount: 0, nestedFileCount: 0 } : { files: 1 } },
    confirm: async () => { req.objects[0].id = 99; return true } })
  assert.deepEqual(await invoke({}, req), { files: 1 })
  assert.equal(calls[1][1].objects[0].id, 1)
  assert.equal(calls[1][1].fingerprint, 'abc')
  assert.equal(allowedBridgePath('POST', '/api/internal/batch/execute'), false)
})

test('batch deletion warns about later permanent orphan cleanup', async () => {
  let message = ''
  const invoke = createBatchAction({ trusted: () => true, generation: () => 1, gate: createMutationGate(),
    post: async () => ({ fingerprint: 'abc', folderCount: 0, fileCount: 1, nestedFolderCount: 0, nestedFileCount: 0 }),
    confirm: async (_title, text) => { message = text; return false } })
  await invoke({}, { action: 'delete', library_id: 'l', objects: [{ kind: 'file', id: 1 }], target_id: null })
  assert.match(message, /正常退出时永久清理/)
})

test('batch mirror confirmation states that it is undoable', async () => {
  let message = ''
  const invoke = createBatchAction({ trusted: () => true, generation: () => 1, gate: createMutationGate(),
    post: async () => ({ fingerprint: 'abc', folderCount: 0, fileCount: 1, nestedFolderCount: 0, nestedFileCount: 0 }),
    confirm: async (_title, text) => { message = text; return false } })
  await invoke({}, { action: 'mirror', library_id: 'l', objects: [{ kind: 'file', id: 1 }], target_id: 2 })
  assert.match(message, /可撤销本次镜像/)
  assert.doesNotMatch(message, /不可撤销/)
})

test('batch rejects bad input, cancellation and navigation during confirmation', async () => {
  let posts = 0, revision = 1, allowed = false
  const invoke = createBatchAction({ trusted: () => true, generation: () => revision, gate: createMutationGate(),
    post: async () => { posts++; return { fingerprint: 'abc', folderCount: 0, fileCount: 1, nestedFolderCount: 0, nestedFileCount: 0 } },
    confirm: async () => { if (allowed) revision++; return allowed } })
  const req = { action: 'delete', library_id: 'l', objects: [{ kind: 'file', id: 1 }], target_id: null }
  assert.throws(() => invoke({}, { ...req, objects: [req.objects[0], req.objects[0]] }), /Duplicate/)
  assert.equal(await invoke({}, req), null)
  allowed = true
  await assert.rejects(invoke({}, req), /Untrusted/)
  assert.equal(posts, 2)
})
