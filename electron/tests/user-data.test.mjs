import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { configureProjectUserData } from '../user-data.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookmanager-user-data-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'legacy'), project = path.join(root, 'project')
  fs.mkdirSync(source); fs.mkdirSync(project)
  const calls = [], app = { getPath: () => source, setPath: (...args) => calls.push(args) }
  return { root, source, project, calls, app }
}

test('copies durable settings and fonts once while retaining original files', t => {
  const f = fixture(t)
  fs.mkdirSync(path.join(f.source, 'appearance', 'fonts'), { recursive: true })
  fs.writeFileSync(path.join(f.source, 'appearance', 'settings.json'), '{"theme":"dark"}')
  fs.writeFileSync(path.join(f.source, 'appearance', 'fonts', 'a.font'), 'font')
  fs.writeFileSync(path.join(f.source, '.instance-id'), 'identity')
  fs.mkdirSync(path.join(f.source, 'Cache')); fs.writeFileSync(path.join(f.source, 'Cache', 'x'), 'cache')
  fs.symlinkSync('/tmp', path.join(f.source, 'link'))
  const { target } = configureProjectUserData(f.app, f.project)
  assert.equal(fs.readFileSync(path.join(target, 'appearance', 'fonts', 'a.font'), 'utf8'), 'font')
  assert.equal(fs.readFileSync(path.join(target, '.instance-id'), 'utf8'), 'identity')
  assert.equal(fs.readFileSync(path.join(f.source, 'appearance', 'fonts', 'a.font'), 'utf8'), 'font')
  assert.equal(fs.existsSync(path.join(target, 'Cache')), false); assert.equal(fs.existsSync(path.join(target, 'link')), false)
  fs.writeFileSync(path.join(target, 'appearance', 'settings.json'), 'new')
  configureProjectUserData(f.app, f.project)
  assert.equal(fs.readFileSync(path.join(target, 'appearance', 'settings.json'), 'utf8'), 'new')
  assert.deepEqual(f.calls.slice(0, 2), [['userData', target], ['sessionData', target]])
})

test('rejects unverified existing target or overlapping source without changing paths', t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.project, '.bookmanager-electron-data'))
  assert.throws(() => configureProjectUserData(f.app, f.project), /Unverified/)
  assert.deepEqual(f.calls, [])
  const other = path.join(f.root, 'other'); fs.mkdirSync(other)
  const nested = path.join(other, 'source'); fs.mkdirSync(nested)
  const f2 = { getPath: () => nested, setPath: (...args) => f.calls.push(args) }
  assert.throws(() => configureProjectUserData(f2, other), /Overlapping/)
  assert.deepEqual(f.calls, [])
  assert.equal(fs.existsSync(path.join(other, '.bookmanager-electron-data')), false)
})

test('critical symlinks and broken target links fail without replacing data', t => {
  const f = fixture(t); fs.symlinkSync('/missing-fonts', path.join(f.source, 'appearance'))
  assert.throws(() => configureProjectUserData(f.app, f.project), /Unsafe durable/)
  assert.equal(fs.lstatSync(path.join(f.source, 'appearance')).isSymbolicLink(), true)
  assert.equal(fs.existsSync(path.join(f.project, '.bookmanager-electron-data')), false)
  fs.symlinkSync('/missing', path.join(f.project, '.bookmanager-electron-data'))
  assert.throws(() => configureProjectUserData(f.app, f.project), /Unverified/)
  assert.equal(fs.lstatSync(path.join(f.project, '.bookmanager-electron-data')).isSymbolicLink(), true)
})

test('a fresh profile initializes once without a legacy directory', t => {
  const f = fixture(t); f.app.getPath = () => path.join(f.root, 'missing')
  const { target } = configureProjectUserData(f.app, f.project)
  assert.equal(fs.readFileSync(path.join(target, '.migration-complete'), 'utf8'), '1\n')
})
