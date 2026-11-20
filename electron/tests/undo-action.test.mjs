import assert from 'node:assert/strict'
import test from 'node:test'
import { createUndoAction } from '../undo-action.mjs'
import { createMutationGate } from '../sensitive-actions.mjs'
import { assertAllowedBridgeRequest } from '../ipc-policy.mjs'

const request = { library_id: 'library-1', operation_id: 'operation-1' }
test('undo status is readable but generic undo POST is denied', () => {
  assert.doesNotThrow(() => assertAllowedBridgeRequest('GET', '/api/undo'))
  assert.throws(() => assertAllowedBridgeRequest('POST', '/api/undo', request))
})
test('dedicated undo checks sender and identifiers and forwards exact request', async () => {
  const calls = []
  const undo = createUndoAction({ trusted: event => event === 'trusted', generation: () => 0,
    gate: createMutationGate(), post: (...args) => { calls.push(args); return { done: true } } })
  assert.throws(() => undo('other', request), /Untrusted/)
  for (const invalid of [null, {}, { ...request, extra: 1 }, { ...request, operation_id: 1 }, { ...request, library_id: ' ' }]) {
    assert.throws(() => undo('trusted', invalid), /Invalid/)
  }
  assert.deepEqual(await undo('trusted', request), { done: true })
  assert.deepEqual(calls, [['/api/undo', request]])
})
test('queued undo rejects navigation or changed sender before posting', async () => {
  for (const change of ['navigation', 'sender']) {
    const gate = createMutationGate()
    let release, revision = 0, trusted = true, posted = false
    const active = gate.normal(() => new Promise(resolve => { release = resolve }))
    await Promise.resolve()
    const undo = createUndoAction({ trusted: () => trusted, generation: () => revision, gate,
      post: () => { posted = true } })
    const pending = undo({}, request)
    if (change === 'navigation') revision++
    else trusted = false
    release()
    await active
    await assert.rejects(pending, /Untrusted/)
    assert.equal(posted, false)
  }
})
