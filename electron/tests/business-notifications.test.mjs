import assert from 'node:assert/strict'
import test from 'node:test'
import { createModalManager } from '../src/modal-manager.js'
import { safeImportErrors } from '../import-details.mjs'
import { dialogKeyAction, focusTrapTarget } from '../src/dialog-keyboard.js'
import { userError, businessError, notificationFromError, importSummary, crawlSummary, createFatalReporter } from '../user-errors.mjs'

function harness() {
  const ticks = []; const visible = new Set(); const events = []; let clock = 0
  const manager = createModalManager({ now: () => clock, defer: fn => ticks.push(fn), log: text => events.push(text) })
  return {
    manager, visible, events,
    tick() { const batch = ticks.splice(0); batch.forEach(fn => fn()) },
    time(value) { clock = value },
    entry(name, allowChild = false) { return { allowChild, show() { visible.add(name); assert.equal(visible.size, 1) }, hide() { visible.delete(name) }, dismiss() { visible.delete(name); events.push(`dismiss:${name}`) } } }
  }
}

test('dialogs drain FIFO on later event loops without reapplying dedup', () => {
  const h = harness()
  const close = h.manager.show(h.entry('first'))
  const closeSecond = h.manager.show(h.entry('second'), { key: 'failure', dedup: true })
  const closeThird = h.manager.show(h.entry('third'))
  assert.deepEqual([...h.visible], ['first'])
  close(); assert.equal(h.visible.size, 0)
  h.tick(); assert.deepEqual([...h.visible], ['second'])
  closeSecond(); h.tick(); assert.deepEqual([...h.visible], ['third'])
  closeThird(); h.tick(); assert.equal(h.visible.size, 0)
})

test('five rapid delete requests create one confirmation and cancel duplicates', () => {
  const h = harness()
  const close = h.manager.show(h.entry('delete'), { key: 'delete:42' })
  for (let i = 0; i < 4; i++) h.manager.show(h.entry(`duplicate${i}`), { key: 'delete:42' })
  assert.equal(h.events.filter(value => value.startsWith('dismiss:duplicate')).length, 4)
  close(); h.tick(); assert.equal(h.visible.size, 0)
})

test('same error is suppressed for three seconds and while still pending', () => {
  const h = harness()
  const close = h.manager.show(h.entry('one'), { key: 'import', dedup: true })
  h.time(5000); h.manager.show(h.entry('pending'), { key: 'import', dedup: true })
  assert.deepEqual([...h.visible], ['one'])
  close(); h.tick()
  const closeAgain = h.manager.show(h.entry('two'), { key: 'import', dedup: true })
  closeAgain(); h.tick(); h.time(7999)
  h.manager.show(h.entry('suppressed'), { key: 'import', dedup: true })
  assert.equal(h.visible.size, 0)
  h.time(8000); h.manager.show(h.entry('three'), { key: 'import', dedup: true })
  assert.deepEqual([...h.visible], ['three'])
})

test('child confirmation hides and restores form; errors wait behind confirmations', () => {
  const h = harness()
  const closeParent = h.manager.show(h.entry('form', true))
  const closeChild = h.manager.show(h.entry('confirm'), { nested: true })
  const closeError = h.manager.show(h.entry('error'), { nested: true })
  assert.deepEqual([...h.visible], ['confirm'])
  closeChild(); h.tick(); assert.deepEqual([...h.visible], ['form'])
  closeParent(); h.tick(); assert.deepEqual([...h.visible], ['error'])
  closeError(); h.tick()
})

test('reentrant dismissal waits for the next event loop and closing is idempotent', () => {
  const h = harness()
  const entry = h.entry('first'); const dismiss = entry.dismiss
  entry.dismiss = () => { dismiss(); h.manager.show(h.entry('callback')) }
  const close = h.manager.show(entry)
  close(); close(); assert.equal(h.visible.size, 0)
  h.tick(); assert.deepEqual([...h.visible], ['callback'])
})

test('raw exceptions and IPC decorations become readable business messages', () => {
  const raw = 'Traceback (most recent call last):\nRuntimeError: secret /Users/private/library.db'
  for (const context of ['/api/search', '/api/import/file', '/api/settings/cache/clear', '/api/settings/data/migrate', '/api/crawl']) {
    const encoded = businessError(raw, context)
    const notice = notificationFromError(new Error(`Error invoking remote method: Error: ${encoded.message}`))
    assert.ok(notice.msg.length > 10)
    assert.doesNotMatch(notice.msg, /Traceback|RuntimeError|secret|library.db/)
    assert.equal(notice.level, 'error')
  }
  assert.equal(userError('private network blocked').errorType, 'unsafe_address')
  assert.equal(userError('ENOSPC').errorType, 'disk_full')
  assert.equal(notificationFromError('BM_NOTICE:broken').title, '操作失败')
})

test('folder export failures map to curated Chinese titles', () => {
  const titles = {
    export_conflict: '导出目标已存在',
    export_target_invalid: '导出位置无效',
    export_source_missing: '导出源文件缺失',
    export_folder_missing: '文件夹不存在',
    export_failed: '导出失败'
  }
  for (const [errorType, title] of Object.entries(titles)) {
    const encoded = businessError({ error_type: errorType, msg: '导出目标已存在，请更换位置' }, '/api/folders/3/export')
    const notice = notificationFromError(new Error(`Error invoking remote method: Error: ${encoded.message}`))
    assert.equal(notice.title, title)
    assert.equal(notice.errorType, errorType)
    assert.equal(notice.level, 'error')
    assert.equal(notice.msg, '导出目标已存在，请更换位置')
  }
})

test('unstructured export failures fall back to an export hint without raw details', () => {
  const encoded = businessError('Traceback: secret /Users/hidden', '/api/folders/7/export')
  const notice = notificationFromError(new Error(`Error invoking remote method: Error: ${encoded.message}`))
  assert.equal(notice.title, '导出失败')
  assert.match(notice.msg, /导出位置/)
  assert.doesNotMatch(notice.msg, /Traceback|secret|hidden/)
  assert.equal(notice.errorType, 'operation_failed:/api/folders/7/export')
  assert.equal(userError('导出中断', '/api/folders/7/export').title, '导出失败')
})

test('ten-file import with five failures produces a single warning with no raw details', () => {
  const warning = importSummary({ fileCount: 5, errors: Array(5).fill('Traceback: secret') })
  assert.equal(warning.level, 'warning')
  assert.match(warning.msg, /共 10 个文件，成功导入 5 个，5 个/)
  assert.doesNotMatch(warning.msg, /Traceback|secret/)
  assert.equal(importSummary({ fileCount: 10, errors: [] }), null)
})

test('fatal errors suppress repeats for ten seconds using the same backend key', () => {
  let time = 0; const messages = []
  const report = createFatalReporter((...args) => messages.push(args), () => time)
  assert.equal(report('backend', '程序异常', '后端服务意外退出，请重启软件'), true)
  time = 9999; assert.equal(report('backend', '程序异常', '连接失败'), false)
  time = 10000; assert.equal(report('backend', '程序异常', '连接失败'), true)
  assert.equal(messages.length, 2)
})

// Exercise the production DOM adapter and promise helpers, including dismissal.
import { readFile } from 'node:fs/promises'
const renderer = await readFile(new URL('../src/main.js', import.meta.url), 'utf8')
function domHarness() {
  const h = harness()
  class Node {
    children = []; listeners = new Map(); hidden = false; isConnected = true; className = ''; disabled = false
    classList = { add() {}, remove() {} }
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node) } }
    remove() { this.isConnected = false; if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this) }
    setAttribute() {}
    addEventListener(type, fn) { const list = this.listeners.get(type) || []; list.push(fn); this.listeners.set(type, list) }
    querySelectorAll(selector) { return this.children.flatMap(node => [...(selector === 'button' && node.tag === 'button' ? [node] : []), ...node.querySelectorAll(selector)]) }
    querySelector(selector) { return this.querySelectorAll('button').find(node => selector === '.primary' ? node.className.includes('primary') : true) }
    focus() {}
    async click() { if (!this.disabled) for (const fn of this.listeners.get('click') || []) await fn({}) }
  }
  const document = { createElement(tag) { const node = new Node(); node.tag = tag; return node }, activeElement: null, listeners: new Map(), addEventListener(type, fn) { const list = this.listeners.get(type) || []; list.push(fn); this.listeners.set(type, list) }, removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter(value => value !== fn)) } }
  const root = new Node(); const failures = []
  const start = renderer.indexOf('function modal('); const end = renderer.indexOf('function tagValues(', start)
  const make = new Function('document', 'modalRoot', 'modalManager', 'element', 'error', 'dialogKeyAction', 'focusTrapTarget', `${renderer.slice(start, end)}; return { modal, ask, promptValue }`)
  const element = (tag, className, text) => { const node = document.createElement(tag); node.className = className; node.textContent = text; return node }
  const adapter = make(document, root, h.manager, element, issue => failures.push(issue), dialogKeyAction, focusTrapTarget)
  return { ...h, ...adapter, document, root, failures }
}

test('DOM confirmation duplicate resolves false and original confirm resolves true once', async () => {
  const h = domHarness()
  const first = h.ask('确认删除', '确定删除？', true)
  const duplicate = h.ask('确认删除', '确定删除？', true)
  assert.equal(await duplicate, false)
  const buttons = h.root.querySelectorAll('button')
  await buttons.find(button => button.textContent === '确认').click()
  assert.equal(await first, true)
  assert.equal(h.root.children.length, 0)
})

test('DOM prompt returns entered text and backdrop dismissal cancels', async () => {
  const h = domHarness()
  const result = h.promptValue('名称', '请输入', '新文件夹')
  await h.root.querySelector('.primary').click()
  assert.equal(await result, '新文件夹')
  h.tick()
  const cancelled = h.promptValue('名称', '请输入')
  const cover = h.root.children[0]
  for (const fn of cover.listeners.get('mousedown')) fn({ target: cover })
  assert.equal(await cancelled, null)
})

test('DOM async button errors are caught and rapid clicks cannot repeat mutations', async () => {
  const h = domHarness(); let finish; let calls = 0
  const wait = new Promise(resolve => { finish = resolve })
  const issue = new Error('save failed')
  const dialog = h.modal('设置', h.document.createElement('p'), { buttons: [{ label: '保存', primary: true, action: async () => { calls++; await wait; throw issue } }] })
  const button = dialog.panel.querySelector('.primary')
  const pending = button.click(); await button.click(); assert.equal(calls, 1)
  finish(); await pending
  assert.deepEqual(h.failures, [issue]); assert.equal(button.disabled, false)
})


test('crawl warnings aggregate raw failures and explicitly identify HTML fallback', () => {
  assert.equal(crawlSummary({ downloaded: 3 }), null)
  const partial = crawlSummary({ downloaded: 2, stats: { skipped_cross_origin: 3 }, messages: ['跳过 https://private: Traceback secret'] })
  assert.equal(partial.level, 'warning'); assert.match(partial.msg, /3 个/)
  assert.doesNotMatch(partial.msg, /private|Traceback|secret/)
  const mixed = crawlSummary({ downloaded: 1, stats: { skipped_duplicate: 2, skipped_quota: 1, failed: 1 } })
  assert.equal(mixed.level, 'warning'); assert.match(mixed.msg, /4 个/)
  const quotaWarning = crawlSummary({ downloaded: 1, messages: ['请求配额已用完，剩余一级页面未访问。'] })
  assert.equal(quotaWarning.level, 'warning')
  const fallback = crawlSummary({ downloaded: 1, messages: ['所有下载链接均失败，已保存源页面 HTML。'] })
  assert.equal(fallback.title, '未能下载文档'); assert.match(fallback.msg, /已保存源页面/)
  assert.equal(importSummary({ fileCount: 0, errors: ['broken'] }).level, 'error')
  assert.equal(notificationFromError(businessError('fetch failed', '/api/tree', true)).level, 'fatal')
  const blocked = notificationFromError(businessError({ error_type: 'unsafe_file_type', msg: '该文件类型不允许用系统默认程序打开，请使用预览或手动处理', level: 'error' }, '/api/items/1/open'))
  assert.equal(blocked.title, '文件类型受限'); assert.match(blocked.msg, /系统默认程序/)
})

import { startupFailure } from '../startup-checks.mjs'
import { EventEmitter } from 'node:events'
const main = await readFile(new URL('../main.mjs', import.meta.url), 'utf8')
function backendHarness() {
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
  const reports = []
  const source = main.slice(main.indexOf('function startBridge('), main.indexOf('async function responseJson('))
  const create = new Function('spawn', 'pythonCommand', 'reportFatal', 'startupFailure', `
    let bridge = null; let bridgeUrl = null; let quitting = false;
    const staticDir = '/tmp'; const projectDir = '/tmp'; const token = 'test-token';
    ${source}
    return { startBridge, quit() { quitting = true } }
  `)
  return { child, reports, ...create(() => child, () => ({ executable: 'python3', prefix: [] }), (...args) => reports.push(args), startupFailure) }
}

test('production backend lifecycle reports unexpected exit but suppresses normal shutdown', async () => {
  for (const normalShutdown of [false, true]) {
    const h = backendHarness(); const ready = h.startBridge()
    h.child.stdout.emit('data', Buffer.from('{"event":"ready","port":12345}\n'))
    await ready
    if (normalShutdown) h.quit()
    h.child.emit('exit', 1)
    assert.equal(h.reports.length, normalShutdown ? 0 : 1)
    if (!normalShutdown) assert.equal(h.reports[0][2], '后端服务意外退出，请重启软件')
  }
})

test('production backend lifecycle rejects missing Python without leaking details to dialogs', async () => {
  const h = backendHarness(); const ready = h.startBridge()
  h.child.emit('error', new Error('ENOENT python3'))
  await assert.rejects(ready, /ENOENT/)
  assert.equal(h.reports.length, 0)
})

test('production response boundary handles old and new error shapes and invalid JSON', async () => {
  const source = main.slice(main.indexOf('async function responseJson('), main.indexOf('async function readJson('))
  const responseJson = new Function('businessError', 'console', 'notificationFromError', 'safeImportErrors', `${source}; return responseJson`)(businessError, { error() {} }, notificationFromError, safeImportErrors)
  for (const [payload, status] of [[{ error: 'Traceback: secret' }, 400], [{ ok: false, msg: 'private network' }, 200]]) {
    await assert.rejects(responseJson(new Response(JSON.stringify(payload), { status }), '/api/crawl'), error => {
      assert.doesNotMatch(notificationFromError(error).msg, /Traceback|secret/)
      return true
    })
  }
  await assert.rejects(responseJson(new Response('invalid JSON'), '/api/search'), /BM_NOTICE/)
  assert.deepEqual(await responseJson(new Response('{"folderId":3}'), '/api/import/folder'), { folderId: 3 })
})


test('optional tag prompt distinguishes an empty submission from cancellation', async () => {
  const h = domHarness()
  const empty = h.promptValue('标签', '可留空', '', true)
  await h.root.querySelector('.primary').click()
  assert.equal(await empty, '')
  h.tick()
  const cancelled = h.promptValue('标签', '可留空', '', true)
  const cover = h.root.children[0]
  for (const fn of cover.listeners.get('mousedown')) fn({ target: cover })
  assert.equal(await cancelled, null)
})

test('backend preflight failures reject startup with the precise fatal reason', async () => {
  const h = backendHarness(); const ready = h.startBridge()
  h.child.stdout.emit('data', Buffer.from('{"event":"startup-error","error_type":"disk_full","log_path":"/tmp/log.jsonl"}\n'))
  await assert.rejects(ready, error => notificationFromError(error).errorType === 'disk_full')
  h.child.emit('exit', 1)
  assert.equal(h.reports.length, 0)
})

test('production response boundary unwraps success and preserves structured business warnings', async () => {
  const source = main.slice(main.indexOf('async function responseJson('), main.indexOf('async function readJson('))
  const responseJson = new Function('businessError', 'console', 'notificationFromError', 'safeImportErrors', `${source}; return responseJson`)(businessError, { error() {} }, notificationFromError, safeImportErrors)
  const body = { ok: true, level: 'success', error_type: '', msg: '', data: { folders: [{ id: 1 }] }, stats: {} }
  assert.deepEqual(await responseJson(new Response(JSON.stringify(body)), '/api/tree'), body.data)
  const warning = { ok: true, level: 'warning', error_type: 'import_partial', msg: '共 10 个文件，成功导入 5 个，5 个被跳过', data: { fileCount: 5 }, stats: { failed: 5 } }
  const result = await responseJson(new Response(JSON.stringify(warning)), '/api/import/folder')
  assert.equal(importSummary(result).msg, warning.msg)
  const directory = { ...warning, data: { fileCount: 0, errors: [{components:['/secret'],reason:'read_error'},{components:['good.xyz'],reason:'unsupported_format'}] } }
  const sanitized = await responseJson(new Response(JSON.stringify(directory)), '/api/import/folder')
  assert.deepEqual(sanitized.errors, [{components:['项目 1'],reason:'read_error'},{components:['good.xyz'],reason:'unsupported_format'}])
  assert.doesNotMatch(JSON.stringify(sanitized), /secret/)
  const failure = { ok: false, level: 'error', error_type: 'permission_denied', msg: '无法访问所需文件，请检查文件夹权限', data: null, stats: {} }
  await assert.rejects(responseJson(new Response(JSON.stringify(failure), { status: 400 }), '/api/tree'), error => notificationFromError(error).msg === failure.msg)
  for (const value of [null, [], 'bad envelope']) await assert.rejects(responseJson(new Response(JSON.stringify(value)), '/api/tree'), /BM_NOTICE/)
})


test('production modal refuses dismissal until the guarded import outcome is resolved', () => {
  const h = domHarness()
  let resolved = false; let dismissed = 0
  const dialog = h.modal('导入文件', h.document.createElement('div'), { canDismiss: () => resolved, onDismiss: () => { dismissed++ } })
  dialog.close()
  assert.equal(dismissed, 0)
  assert.equal(h.root.children.length, 1)
  resolved = true
  dialog.close()
  assert.equal(dismissed, 1)
  assert.equal(h.root.children.length, 0)
})

test('document-level modal keyboard closes on Escape and detaches the listener', () => {
  const h = domHarness()
  h.modal('设置', h.document.createElement('div'), { buttons: [{ label: '关闭', primary: true, action: close => close() }] })
  assert.equal(h.root.children.length, 1)
  const listeners = h.document.listeners.get('keydown') || []
  assert.equal(listeners.length, 1)
  const event = { key: 'Escape', target: {}, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  listeners[0](event)
  assert.equal(event.defaultPrevented, true)
  assert.equal(h.root.children.length, 0)
  assert.equal((h.document.listeners.get('keydown') || []).length, 0)
})

test('Enter submits the primary action except inside textareas and IME composition', async () => {
  const h = domHarness()
  let saves = 0
  h.modal('设置', h.document.createElement('div'), { buttons: [{ label: '保存', primary: true, action: async () => { saves++ } }] })
  const keydown = (h.document.listeners.get('keydown') || [])[0]
  const press = (target, extra = {}) => keydown({ key: 'Enter', target, defaultPrevented: false, preventDefault() {}, ...extra })
  press({ tagName: 'TEXTAREA' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saves, 0)
  press({ tagName: 'INPUT', readOnly: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saves, 0)
  press({ tagName: 'INPUT' }, { isComposing: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saves, 0)
  press({ tagName: 'INPUT' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saves, 1)
})

test('a hidden parent dialog ignores Escape while the nested dialog owns the keyboard', () => {
  const h = domHarness()
  h.modal('父窗口', h.document.createElement('div'), { buttons: [{ label: '关闭', primary: true, action: close => close() }] })
  h.modal('子窗口', h.document.createElement('div'), { nested: true, buttons: [{ label: '关闭', primary: true, action: close => close() }] })
  assert.equal(h.root.children.length, 2)
  const listeners = h.document.listeners.get('keydown') || []
  assert.equal(listeners.length, 2)
  const event = { key: 'Escape', target: {}, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  listeners[0](event)
  assert.equal(event.defaultPrevented, false)
  listeners[1](event)
  assert.equal(event.defaultPrevented, true)
  h.tick()
  assert.equal(h.root.children.length, 1)
  assert.equal((h.document.listeners.get('keydown') || []).length, 1)
})
