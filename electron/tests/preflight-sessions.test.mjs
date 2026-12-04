import test from 'node:test'
import assert from 'node:assert/strict'
import { createPreflightSessions } from '../preflight-sessions.mjs'

test('only main supplies sources and opaque session is required for every action', async () => {
  const calls = []
  const sessions = createPreflightSessions({ newId: () => 'id1', post: async (...args) => calls.push(args), read: async path => ({ path, state: 'done' }) })
  assert.equal(await sessions.register(['/secret/file.txt']), 'id1')
  assert.deepEqual(calls.slice(0, 2).map(x => x[0]), ['/api/internal/preflight/register', '/api/internal/preflight/start'])
  assert.equal((await sessions.progress('id1')).state, 'done')
  await assert.rejects(sessions.progress('unknown'))
  await sessions.cancel('id1'); await sessions.release('id1')
  await assert.rejects(sessions.progress('id1'))
})

test('navigation cleanup while registration waits releases late registration', async () => {
  let unblock
  const calls = []
  const sessions = createPreflightSessions({ newId: () => 'id2', post: async (url) => { calls.push(url); if (url.endsWith('/register')) await new Promise(r => { unblock = r }) }, read: async () => ({}) })
  const pending = sessions.register(['/secret/file.txt'])
  sessions.clear(); unblock()
  await assert.rejects(pending)
  assert.equal(calls.includes('/api/internal/preflight/start'), false)
  assert.ok(calls.includes('/api/internal/preflight/release'))
})
