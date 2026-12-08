import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('Electron package version matches the latest README release', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  const latest = readme.match(/^### (\d+\.\d+\.\d+)：/m)
  assert.ok(latest, 'README must identify its current release')
  assert.equal(pkg.version, latest[1])
})
