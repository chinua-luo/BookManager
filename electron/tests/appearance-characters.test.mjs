import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { UI_HAN_CHARACTERS } from '../src/appearance-characters.js'

const root = fileURLToPath(new URL('../../', import.meta.url))

test('sample covers Chinese characters in application source', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).trim().split('\n')
  const missing = new Set()
  for (const file of files) {
    if (!(file.startsWith('bookmanager/') || file.startsWith('electron/src/') || (file.startsWith('electron/') && file.split('/').length === 2))) continue
    if (!/\.(py|js|mjs|html)$/.test(file)) continue
    for (const char of readFileSync(path.join(root, file), 'utf8')) {
      if (/^[\u3400-\u9fff\uf900-\ufaff]$/.test(char) && !UI_HAN_CHARACTERS.includes(char)) missing.add(char)
    }
  }
  assert.deepEqual([...missing], [])
})
