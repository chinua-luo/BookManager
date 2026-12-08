import test from 'node:test'
import assert from 'node:assert/strict'
import { createAppearanceOperations, fontImportMessage } from '../appearance-operations.mjs'
import { normalizeAppearance } from '../appearance-store.mjs'

test('theme, font, import, preview and removal use operation logs', async () => {
  const logs = []; let state = normalizeAppearance(null)
  const store = { load: async () => state, save: async value => state = normalizeAppearance(value), importFile: async () => ({ id: 'a' }), remove: async () => {} }
  const ops = createAppearanceOperations({ store, log: async value => logs.push(value), now: () => 123 })
  await ops.save({ ...state, theme: 'dark' }, 'theme')
  await ops.save({ ...state, font: { kind: 'system', name: 'Private Font' } }, 'font')
  await ops.save(state, 'font')
  await ops.importFile('/private/my-font.ttf')
  await ops.preview('zh', 'system', 'success'); await ops.preview('en', 'imported', 'failure')
  await ops.preview('../bad', 'system', 'failure')
  await ops.remove('a')
  assert.deepEqual(logs.map(item => item.event), ['appearance.theme.change', 'appearance.font.apply', 'appearance.font.apply', 'appearance.font.import', 'appearance.font.preview', 'appearance.font.preview', 'appearance.font.remove'])
  assert.equal(logs[5].result, 'failure'); assert.equal(logs[5].error, '字体加载失败')
  assert.doesNotMatch(JSON.stringify(logs), /private|my-font|Private Font/i)
})

test('import and save failures are recorded safely and remain failures', async () => {
  const logs = []; const bad = Object.assign(new Error('EACCES /private/my-font.ttf'), { code: 'EACCES' })
  const state = normalizeAppearance(null)
  const ops = createAppearanceOperations({ store: { load: async () => state, save: async () => { throw bad }, importFile: async () => { throw bad } }, log: async value => logs.push(value) })
  await assert.rejects(ops.importFile('/private/my-font.ttf'), bad)
  await assert.rejects(ops.save({ ...state, theme: 'dark' }, 'theme'), bad)
  assert.deepEqual(logs.map(item => [item.event, item.result, item.error]), [['appearance.font.import', 'failure', 'EACCES'], ['appearance.theme.change', 'failure', 'EACCES']])
  assert.doesNotMatch(JSON.stringify(logs), /private|my-font/)
  assert.match(fontImportMessage(bad), /权限/)
  assert.match(fontImportMessage(new Error('字体文件超过 64 MB')), /64 MB/)
})

test('unavailable logging never changes operation result', async () => {
  const ops = createAppearanceOperations({ store: { importFile: async () => 42 }, log: async () => { throw new Error('offline') } })
  assert.equal(await ops.importFile('x.ttf'), 42)
})
