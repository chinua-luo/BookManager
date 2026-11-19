import test from 'node:test'
import assert from 'node:assert/strict'
import { createMutationGate } from '../sensitive-actions.mjs'

test('exclusive action waits for ongoing writes and blocks new mutations', async () => {
  const gate = createMutationGate()
  let releaseWrite
  let started = false
  const write = gate.normal(() => new Promise(resolve => { releaseWrite = resolve }))
  await Promise.resolve()
  const sensitive = gate.sensitive(async () => { started = true; return 'done' })
  await assert.rejects(gate.normal(async () => {}), /敏感操作/)
  assert.equal(started, false)
  assert.equal(await gate.normal(async () => 'cancel', { cancellation: true }), 'cancel')
  releaseWrite()
  await write
  assert.equal(await sensitive, 'done')
  assert.equal(await gate.normal(async () => 'ok'), 'ok')
})

test('failed or concurrent exclusive actions cannot strand the gate', async () => {
  const gate = createMutationGate()
  let release
  const first = gate.sensitive(() => new Promise(resolve => { release = resolve }))
  await assert.rejects(gate.sensitive(async () => {}), /敏感操作/)
  release()
  await first
  await assert.rejects(gate.sensitive(async () => { throw Error('failure') }), /failure/)
  assert.equal(await gate.normal(async () => 4), 4)
})
