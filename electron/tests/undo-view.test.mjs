import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { renderUndo } from '../src/undo-view.js'

test('undo detail appears separately and clears when unavailable', () => {
  const label = {}; const detail = {}; const button = { querySelector: () => label }
  renderUndo(button, detail, { available: true, summary: '编辑条目', busy: false })
  assert.equal(label.textContent, '撤销')
  assert.equal(detail.textContent, '编辑条目')
  assert.equal(button.disabled, false)
  renderUndo(button, detail, { available: false, summary: '旧记录', busy: false })
  assert.equal(detail.textContent, '')
  assert.equal(button.disabled, true)
  renderUndo(button, detail, { available: false, busy: true })
  assert.equal(label.textContent, '正在撤销…')
  assert.equal(detail.textContent, '')
})

test('detail uses absolute positioning without changing toolbar flow', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.match(html, /<button id="undo-button"[^>]*><span>撤销<\/span><small id="undo-detail"/)
  assert.match(css, /#undo-detail\s*\{[^}]*position:\s*absolute/)
  assert.match(css, /#undo-detail\s*\{[^}]*white-space:\s*nowrap/)
})
