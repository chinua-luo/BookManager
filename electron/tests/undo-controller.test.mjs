import assert from 'node:assert/strict'
import test from 'node:test'
import { createUndoController } from '../src/undo-controller.js'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('stale refresh cannot overwrite newer undo status', async () => {
  const first = deferred(); const second = deferred(); let count = 0; const states = []
  const controller = createUndoController({ api: { get: () => (++count === 1 ? first.promise : second.promise) }, library: () => 'lib', changed: value => states.push(value), refreshView: async () => {} })
  const one = controller.refresh(); const two = controller.refresh()
  second.resolve({ library_id: 'lib', operation_id: 'new', summary: 'new' }); await two
  first.resolve({ library_id: 'lib', operation_id: 'old', summary: 'old' }); await one
  assert.equal(states.at(-1).operation_id, 'new')
})

test('undo binds exact token and rejects duplicate while busy', async () => {
  const pending = deferred(); const calls = []; const states = []
  const api = { get: async () => ({ library_id: 'lib', operation_id: 'op', summary: 'delete' }), undo: value => { calls.push(value); return pending.promise } }
  const controller = createUndoController({ api, library: () => 'lib', changed: state => states.push(state), refreshView: async () => {} })
  await controller.refresh()
  const operation = controller.undo()
  assert.equal(await controller.undo(), false)
  pending.resolve(); assert.equal(await operation, true)
  assert.deepEqual(calls, [{ library_id: 'lib', operation_id: 'op' }])
  assert.equal(states.at(-1).busy, false)
})

test('failed undo refreshes state and propagates failure', async () => {
  let refreshed = 0; const failure = new Error('conflict')
  const api = { get: async () => ({ library_id: 'lib', operation_id: 'op' }), undo: async () => { throw failure } }
  const controller = createUndoController({ api, library: () => 'lib', changed: () => {}, refreshView: async () => { refreshed++ } })
  await controller.refresh()
  await assert.rejects(controller.undo(), failure)
  assert.equal(refreshed, 1)
})
