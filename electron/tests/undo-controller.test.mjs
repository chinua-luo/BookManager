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

test('expired refresh ignores late success and late failure without publishing', async () => {
  for (const outcome of ['success', 'failure']) {
    const d = deferred(), states = []; let active = true
    const c = createUndoController({ api: { get: () => d.promise }, library: () => 'lib', changed: state => states.push(state), refreshView: async () => {} })
    const running = c.refresh(() => active); assert.equal(states.length, 1); active = false
    if (outcome === 'success') { d.resolve({library_id:'lib', operation_id:'late'}); await running }
    else { d.reject(new Error('late')); await assert.rejects(running) }
    assert.equal(states.length, 1, outcome); assert.equal(states[0].available, false)
  }
})
test('refresh after expired operation still publishes and undo works normally', async () => {
  const states = []; let calls = 0
  const c = createUndoController({api:{get:async()=>({library_id:'lib',operation_id:'op'}),undo:async()=>{calls++}},library:()=> 'lib',changed:state=>states.push(state),refreshView:async()=>{}})
  await c.refresh(() => false); assert.equal(states.length, 0)
  await c.refresh(); assert.equal(states.at(-1).operation_id, 'op'); assert.equal(await c.undo(), true); assert.equal(calls,1); assert.equal(states.at(-1).available,true)
})
