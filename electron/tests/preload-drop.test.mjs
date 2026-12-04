import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function harness () {
  const listeners = new Map(), calls = [], callbacks = []
  const node = id => ({ dataset: id ? { folderId: String(id) } : {}, classList: { values: new Set(), add(x) { this.values.add(x) }, remove(x) { this.values.delete(x) }, contains(x) { return this.values.has(x) } } })
  const current = node(1), second = node(2), third = node(3), panel = node()
  const state = { current, modal: false, reject: false }
  const element = (folder = null, excluded = false, workspace = true, preview = false) => ({ closest(selector) {
    if (selector.startsWith('input')) return excluded || (preview && selector.includes('.preview-panel')) ? this : null
    if (selector === '.workspace') return workspace ? this : null
    if (selector === '#folder-tree details > summary') return null
    return folder
  } })
  const document = { getElementById: () => ({ hidden: !state.modal }), querySelector: selector => selector.startsWith('#folder-tree') ? state.current : panel, documentElement: { contains: target => target.inside === true } }
  const window = { innerWidth: 800, innerHeight: 600, addEventListener: (name, fn) => listeners.set(name, fn) }
  const ipcRenderer = { invoke: async (...args) => { calls.push(args); if (state.reject) throw Error('private failure'); return { batchId: 'batch', items: [], ignored: [] } }, on() {} }
  const contextBridge = { exposeInMainWorld: (_name, api) => api.onDropImport(data => callbacks.push(data)) }
  vm.runInNewContext(readFileSync(new URL('../preload.cjs', import.meta.url), 'utf8'), { window, document, require: () => ({ contextBridge, ipcRenderer, webUtils: { getPathForFile: f => f.path } }) })
  const emit = (type, target, extras = {}) => { const e = { target, clientX: 100, clientY: 100, preventDefault() { this.prevented = true }, dataTransfer: { types: ['Files'], items: [{ kind: 'file', getAsFile: () => ({ path: '/private/source' }) }] }, ...extras }; listeners.get(type)(e); return e }
  return { emit, state, element, current, second, third, panel, calls, callbacks, node }
}
const active = node => node.classList.contains('drop-target')

test('workspace blank uses displayed current folder, roots and explicit folders use hit id', async () => {
  const h = harness()
  h.emit('dragover', h.element()); assert.ok(active(h.current)); assert.ok(active(h.panel))
  h.emit('drop', h.element()); await new Promise(setImmediate)
  assert.equal(h.callbacks[0].folderId, 1); assert.equal(active(h.current), false); assert.equal(active(h.panel), false)
  h.emit('dragover', h.element(h.second)); assert.ok(active(h.second)); assert.equal(active(h.current), false)
  h.emit('drop', h.element(h.second)); await new Promise(setImmediate); assert.equal(h.callbacks[1].folderId, 2)
  h.emit('drop', h.element(h.current)); await new Promise(setImmediate); assert.equal(h.callbacks[2].folderId, 1)
})

test('summary triangle and indentation target their direct button consistently with drop', async () => {
  const h = harness()
  const summary = button => ({ querySelector: selector => { assert.equal(selector, ':scope > button[data-folder-id]'); return button } })
  const row = (button, insideButton = false) => ({ closest(selector) {
    if (selector.startsWith('input')) return null
    if (selector === '.workspace') return this
    if (selector === '#folder-tree details > summary') return summary(button)
    return insideButton ? button : null
  } })
  for (const [target, button, id] of [[row(h.second), h.second, 2], [row(h.third), h.third, 3], [row(h.second, true), h.second, 2]]) {
    h.emit('dragover', target); assert.ok(active(button)); assert.equal(active(h.current), false); assert.equal(active(h.panel), false)
    h.emit('drop', target); await new Promise(setImmediate); assert.equal(h.callbacks.at(-1).folderId, id); assert.equal(active(button), false)
  }
  h.emit('dragover', h.element()); assert.ok(active(h.current)); assert.ok(active(h.panel))
  h.emit('drop', h.element()); await new Promise(setImmediate); assert.equal(h.callbacks.at(-1).folderId, 1)
})

test('switches folder rows, clears on end, window leave, blur and DOM replacement', () => {
  const h = harness(); h.emit('dragenter', h.element(h.second)); h.emit('dragleave', h.element(h.second), { relatedTarget: { inside: true } }); assert.ok(active(h.second))
  h.emit('dragover', h.element(h.third)); assert.equal(active(h.second), false); assert.ok(active(h.third))
  h.emit('dragleave', h.element(h.third), { relatedTarget: null, clientX: 0 }); assert.equal(active(h.third), false)
  h.emit('dragover', h.element()); const old = h.current; h.state.current = h.node(9); h.emit('dragover', h.element()); assert.equal(active(old), false); assert.ok(active(h.state.current))
  h.emit('dragend', h.element()); assert.equal(active(h.state.current), false); assert.equal(active(h.panel), false)
  h.emit('dragover', h.element()); h.emit('blur', h.element()); assert.equal(active(h.state.current), false)
})

test('controls, modal, nonworkspace and non-file drag never highlight or register', () => {
  const h = harness(); h.emit('dragover', h.element(), { dataTransfer: { types: ['text/plain'] } }); assert.equal(active(h.current), false)
  h.emit('dragover', h.element(null, true)); h.emit('drop', h.element(null, true)); assert.equal(h.calls.length, 0)
  h.state.modal = true; h.emit('dragover', h.element()); h.emit('drop', h.element()); assert.equal(h.calls.length, 0); assert.equal(active(h.current), false)
  h.state.modal = false; h.emit('drop', h.element(null, false, false)); assert.equal(h.calls.length, 0)
})

test('preview panel and descendants clear highlight and never register drops', async () => {
  const h = harness()
  for (const target of [h.element(null, false, true, true), h.element(h.second, false, true, true)]) {
    h.emit('dragover', h.element()); assert.ok(active(h.current)); assert.ok(active(h.panel))
    h.emit('dragenter', target); assert.equal(active(h.current), false); assert.equal(active(h.panel), false); assert.equal(active(h.second), false)
    h.emit('dragover', target); h.emit('drop', target); await new Promise(setImmediate)
    assert.equal(h.calls.length, 0); assert.equal(h.callbacks.length, 0)
  }
})

test('registration failure clears highlighting and reports only safe invalid outcome', async () => {
  const h = harness(); h.state.reject = true; h.emit('dragover', h.element(h.second)); h.emit('drop', h.element(h.second)); await new Promise(setImmediate)
  assert.equal(active(h.second), false); assert.equal(h.callbacks[0].folderId, 2); assert.equal(h.callbacks[0].ignored[0].reason, 'invalid'); assert.equal(JSON.stringify(h.callbacks[0]).includes('private failure'), false)
})

test('production markup and CSS expose both folder targets and visible highlights', () => {
  const preload = readFileSync(new URL('../preload.cjs', import.meta.url), 'utf8')
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.match(preload, /#folder-tree button\[data-folder-id\], #content-list \.folder-row\[data-folder-id\]/)
  assert.match(main, /content-row folder-row[^\n]+button\.dataset\.folderId = String\(folder\.id\)/)
  assert.match(css, /#content-list \.folder-row\.drop-target/); assert.match(css, /\.content-panel\.drop-target/)
  assert.match(css, /#folder-tree ul \{ margin: 0;/); assert.match(css, /summary \{ display: flex; align-items: stretch;/)
  assert.match(css, /summary \{ margin-left: -17px; padding-left: 17px;/)
  assert.match(css, /\.dialog-button:disabled \{ opacity: 0\.55; cursor: wait; \}\s*\.batch-finished \.dialog-button:disabled \{ cursor: default; \}/)
})

test('invalid dropped file is forwarded as ignored input and clears highlight', async () => {
  const h = harness(); h.emit('dragover', h.element()); h.emit('drop', h.element(), { dataTransfer: { items: [{ kind: 'file', getAsFile: () => { throw Error('bad') } }] } }); await new Promise(setImmediate)
  assert.equal(h.calls[0][1][0].path, ''); assert.equal(active(h.current), false)
})
