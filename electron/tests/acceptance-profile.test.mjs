import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { configureAcceptanceProfile } from '../acceptance-profile.mjs'
import { acquireSingleInstance } from '../single-instance.mjs'

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'bookmanager-profile-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dirs = ['profile', 'library', 'project'].map(name => { const dir = path.join(root, name); mkdirSync(dir); return dir })
  return { dirs, env: { BOOKMANAGER_ACCEPTANCE_USER_DATA: dirs[0], BOOKMANAGER_DATA_HOME: dirs[1], BOOKMANAGER_PROJECT_DIR: dirs[2] } }
}
test('normal launch leaves Electron paths unchanged', () => {
  const calls = []; assert.equal(configureAcceptanceProfile({ setPath: (...args) => calls.push(args) }, {}, '/unused'), false); assert.deepEqual(calls, [])
})
test('acceptance profile precedes single instance lock', t => {
  const { dirs, env } = fixture(t), calls = []
  const app = { setPath: (...args) => calls.push(args), requestSingleInstanceLock: () => { calls.push(['lock']); return true }, on() {} }
  assert.equal(configureAcceptanceProfile(app, env, dirs[2]), true); acquireSingleInstance(app, () => null)
  assert.deepEqual(calls, [['userData',realpathSync(dirs[0])], ['sessionData',realpathSync(dirs[0])], ['lock']])
  const source = readFileSync(new URL('../main.mjs', import.meta.url), 'utf8')
  assert.ok(source.indexOf('configureAcceptanceProfile(app, process.env') < source.indexOf('const primaryInstance = acquireSingleInstance'))
  assert.ok(source.indexOf('configureAcceptanceProfile(app, process.env') < source.indexOf('app.whenReady()'))
})
test('roots and both directions of nested paths are rejected before setPath', t => {
  const { dirs, env } = fixture(t), calls = [], app = { setPath: (...args) => calls.push(args) }
  const root = path.parse(realpathSync(dirs[0])).root
  for (const key of ['BOOKMANAGER_ACCEPTANCE_USER_DATA', 'BOOKMANAGER_DATA_HOME', 'BOOKMANAGER_PROJECT_DIR']) {
    const values = { ...env, [key]: root }
    assert.throws(() => configureAcceptanceProfile(app, values, key === 'BOOKMANAGER_PROJECT_DIR' ? root : dirs[2]))
  }
  const child = path.join(dirs[1], 'nested'); mkdirSync(child)
  assert.throws(() => configureAcceptanceProfile(app, { ...env, BOOKMANAGER_ACCEPTANCE_USER_DATA: child }, dirs[2]))
  assert.throws(() => configureAcceptanceProfile(app, { ...env, BOOKMANAGER_ACCEPTANCE_USER_DATA: dirs[1], BOOKMANAGER_DATA_HOME: child }, dirs[2]))
  assert.deepEqual(calls, [])
})
test('incomplete, relative, overlapping or mismatched directories fail closed before setPath', t => {
  const { dirs, env } = fixture(t), calls = [], app = {setPath: (...args) => calls.push(args)}
  for (const values of [{...env, BOOKMANAGER_DATA_HOME: ''}, {...env, BOOKMANAGER_ACCEPTANCE_USER_DATA: 'relative'}, {...env, BOOKMANAGER_DATA_HOME: dirs[0]}, {...env, BOOKMANAGER_PROJECT_DIR: dirs[1]}, {...env, BOOKMANAGER_DATA_HOME: path.join(dirs[1], 'missing')}]) {
    assert.throws(() => configureAcceptanceProfile(app, values, dirs[2]))
  }
  assert.deepEqual(calls, [])
})
