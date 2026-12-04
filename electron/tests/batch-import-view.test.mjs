import test from 'node:test'
import assert from 'node:assert/strict'
import { createBatchImportView, showIgnoredSources, settleBatchImport } from '../src/batch-import-view.js'
import { readFileSync } from 'node:fs'
import { createDropImports } from '../drop-import.mjs'

class Node {
  constructor(tag, doc) { this.tag = tag; this.ownerDocument = doc; this.children = []; this.listeners = {}; this.value = ''; this.textContent = ''; this.disabled = false; this.attributes = {}; this.classList = { values: new Set(), toggle(name, force) { if (force) this.values.add(name); else this.values.delete(name) }, contains(name) { return this.values.has(name) } } }
  append(...nodes) { for (const node of nodes) { this.children.push(node); if (this.tag === 'select' && (node.selected || !this.value)) this.value = node.value } }
  replaceChildren(...nodes) { this.children = nodes }
  setAttribute(k, v) { this.attributes[k] = v }
  addEventListener(k, fn) { this.listeners[k] = fn }
  find(tag) { return this.tag === tag ? this : this.children.map(node => node.find(tag)).find(Boolean) }
  all(tag) { return [...(this.tag === tag ? [this] : []), ...this.children.flatMap(node => node.all(tag))] }
  allText() { return [this.textContent, ...this.children.map(node => node.allText())].join(' ') }
}
const document = { createElement: tag => new Node(tag, document) }
const source = () => ({ folders: [{ id: 1, name: '书库', children: [{ id: 2, name: '目标' }] }], targetId: 2, items: [{ itemId: 'a', displayName: '文件.pdf', kind: 'file' }, { itemId: 'b', displayName: '目录', kind: 'directory' }], ignored: [{ reason: 'unsupported' }] })
function setup(value = source()) {
  const root = document.createElement('div'), confirmed = [], cancelled = []
  const view = createBatchImportView(root, value, { onConfirm: data => confirmed.push(data), onCancel: () => cancelled.push(true) })
  const form = root.find('form'), buttons = root.all('button')
  return { root, view, confirmed, cancelled, form, confirm: buttons[0], cancel: buttons[1], select: root.find('select'), tags: root.find('input') }
}
function submit(h) { h.form.listeners.submit({ preventDefault() {} }) }

test('single-file ignored explanation preserves source order and hides raw paths', async () => {
  const calls = []
  const ignored = [
    { sourceIndex: 0, reason: 'invalid', path: '/private/source-one' },
    { sourceIndex: 2, reason: 'no_path', path: '/private/source-two' },
    { sourceIndex: 5, reason: 'unsupported', path: '/private/source-three' },
    { sourceIndex: -1, reason: '/private/unknown' }
  ]
  await showIgnoredSources(ignored, async (...args) => { calls.push(args); return false })
  assert.equal(calls.length, 1); assert.equal(calls[0][0], '忽略的来源')
  const text = calls[0][1]
  const labels = ['来源 1：无法处理此项目。', '来源 3：无法获取来源', '来源 6：不支持的来源类型。', '忽略的来源：无法处理此项目。']
  let previous = -1
  for (const label of labels) { const index = text.indexOf(label); assert.ok(index > previous, label); previous = index }
  assert.match(text, /选择文件夹方式重试/)
  assert.doesNotMatch(text, /private|source-one|source-two|source-three/)
  await showIgnoredSources([], async () => { assert.fail('no ignored items should not prompt') })
  // Verify the production single-file branch invokes the tested prompt before the existing form.
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  const branch = main.slice(main.indexOf("if (items.length === 1 && items[0].kind === 'file')"), main.indexOf("  const content = element('div', 'form-stack')", main.indexOf("if (items.length === 1 && items[0].kind === 'file')")))
  assert.ok(branch.indexOf('await showIgnoredSources(ignored, ask)') >= 0)
  assert.ok(branch.indexOf('await showIgnoredSources(ignored, ask)') < branch.indexOf("await nameDialog('导入文件'"))
})

test('partial folder displays each safe detail and retains the dialog', () => {
  const h=setup(); submit(h)
  h.view.setItem('a','running'); h.view.setItem('a','failed','unsupported_format')
  h.view.setItem('b','running'); h.view.setItem('b','partial',null,[{components:['子目录','a.xyz'],reason:'unsupported_format'},{components:['/private/secret'],reason:'read_error'},{components:['b'],reason:'invalid_document'}]); h.view.finish()
  const text=h.root.allText(); assert.match(text,/不支持的文件格式/); assert.match(text,/子目录 \/ a.xyz/); assert.match(text,/项目 2：无法读取/); assert.match(text,/b：文件内容无效/); assert.doesNotMatch(text,/\/private/); assert.equal(h.view.completionText(),null)
})
test('batch view uses the same safe per-source reason labels', () => {
  const data = source(); data.ignored = [{ sourceIndex: 0, reason: 'invalid', path: '/secret' }, { sourceIndex: 3, reason: 'no_path' }, { sourceIndex: 4, reason: 'unsupported' }, null]
  const text = setup(data).root.allText()
  assert.match(text, /来源 1：无法处理此项目/); assert.match(text, /来源 4：无法获取来源/); assert.match(text, /来源 5：不支持的来源类型/)
  assert.match(text, /忽略的来源：无法处理此项目/); assert.doesNotMatch(text, /secret/)
})

test('one confirmation freezes common target and labels', () => {
  const h = setup(); h.select.value = '1'; h.tags.value = '历史, 小说'; submit(h); submit(h)
  assert.deepEqual(h.confirmed, [{ targetId: 1, tags: '历史, 小说' }]); assert.equal(h.select.disabled, true); assert.equal(h.tags.disabled, true)
  assert.match(h.root.allText(), /已有镜像|逐项导入/)
})
test('empty, missing or blocked target does not confirm', () => {
  for (const options of [{...source(), items: []}, {...source(), targetId: 99}]) {
    const h = setup(options); submit(h); assert.equal(h.confirmed.length, 0)
  }
  const h = setup(); h.view.setBlocked('/tmp/private'); submit(h)
  assert.equal(h.confirmed.length, 0); assert.equal(h.root.allText().includes('/tmp/private'), false)
})
test('actual item states update totals and cancellation preserves success', () => {
  const h = setup(); submit(h)
  assert.equal(h.view.setItem('a', 'running'), true); assert.equal(h.view.setItem('a', 'success'), true)
  assert.equal(h.view.setItem('a', 'failed'), false); h.cancel.listeners.click(); h.cancel.listeners.click()
  assert.equal(h.cancelled.length, 1); assert.match(h.root.allText(), /已成功的项目会保留/)
  assert.equal(h.view.setItem('b', 'partial'), true); h.view.finish()
  assert.match(h.root.allText(), /成功 1，已有 0，失败 0，跳过 1，部分完成 1/)
  assert.match(h.root.allText(), /文件.pdf：成功/); assert.match(h.root.allText(), /目录：部分完成/)
  h.cancel.listeners.click(); assert.equal(h.cancelled.length, 2)
})
test('existing failure and skipped remain distinct', () => {
  const data = source(); data.items.push({itemId:'c',displayName:'第三项'}, {itemId:'d',displayName:'第四项'})
  const h = setup(data); submit(h)
  h.view.setItem('a','existing'); h.view.setItem('b','failed'); h.view.setItem('c','skipped'); h.view.setItem('d','success'); h.view.finish()
  assert.match(h.root.allText(), /成功 1，已有 1，失败 1，跳过 2/)
  assert.equal(h.view.setItem('d','failed'), false); assert.equal(h.view.setItem('unknown','success'), false)
})
test('failed cancellation allows retry without exposing exception', () => {
  const h = setup(); submit(h); h.cancel.listeners.click(); assert.equal(h.cancel.disabled, true)
  h.view.cancelFailed('/Users/private/failure'); assert.equal(h.cancel.disabled, false)
  assert.match(h.root.allText(), /取消请求未能完成/); assert.doesNotMatch(h.root.allText(), /Users|private/)
  h.cancel.listeners.click(); assert.equal(h.cancelled.length, 2); assert.match(h.root.allText(), /已成功的项目会保留/)
})
test('mock asynchronous executor reports real outcomes and preserves success on stop', async () => {
  const root = document.createElement('div'); let view, stop = false, release, finishExecution
  const gate = new Promise(resolve => { release = resolve })
  const done = new Promise(resolve => { finishExecution = resolve })
  view = createBatchImportView(root, source(), {
    onConfirm: async () => {
      view.setItem('a', 'running'); await Promise.resolve(); view.setItem('a', 'success')
      await gate
      view.setItem('b', stop ? 'skipped' : 'success'); view.finish(); finishExecution()
    },
    onCancel: () => { stop = true; release() }
  })
  root.find('form').listeners.submit({ preventDefault() {} }); await Promise.resolve()
  root.all('button')[1].listeners.click(); await Promise.resolve(); await done
  assert.match(root.allText(), /文件.pdf：成功/); assert.match(root.allText(), /目录：跳过/)
  assert.match(root.allText(), /成功 1，已有 0，失败 0，跳过 2/)
})
test('unstarted and unknown items are never reported as success', () => {
  const h = setup(); submit(h); assert.equal(h.view.setItem('a', 'invented'), false); h.view.setItem('b', 'skipped'); h.view.finish()
  assert.match(h.root.allText(), /文件.pdf：未执行/); assert.match(h.root.allText(), /目录：跳过/); assert.match(h.root.allText(), /成功 0/)
})
test('ignored source numbering uses original interleaved indices only', () => {
  const data = source(); data.ignored = [{reason:'no_path', sourceIndex:1}, {reason:'unsupported', sourceIndex:4}, {reason:'invalid'}]
  const h = setup(data); assert.match(h.root.allText(), /来源 2：/); assert.match(h.root.allText(), /来源 5：/)
  assert.match(h.root.allText(), /忽略的来源：/); assert.doesNotMatch(h.root.allText(), /来源 1：|来源 3：/)
})
test('folder targets show names only, never injected path metadata', () => {
  const data = source(); data.folders = [{id:1,name:'书库',path:'/Users/private/book',children:[{id:2,name:'/Users/private/library',path:'C:\\private\\folder'}]}]
  const h = setup(data); assert.doesNotMatch(h.root.allText(), /Users|private|library/); assert.match(h.root.allText(), /书库/)
})
test('macOS backslash basename is allowed but absolute paths are hidden', () => {
  const data = source(); data.items[0].displayName = '读书\\笔记.pdf'; data.items[1].displayName = '\\\\server\\share'
  const h = setup(data); assert.match(h.root.allText(), /读书\\笔记.pdf/); assert.doesNotMatch(h.root.allText(), /server|share/)
})
test('uncertain result is distinct and cannot be overwritten', () => {
  const h = setup(); submit(h); h.view.setItem('a','running'); h.view.setItem('a','unknown'); h.view.setItem('b','skipped'); h.view.finish()
  assert.match(h.root.allText(), /文件.pdf：结果未知，请检查后重试/); assert.match(h.root.allText(), /结果未知 1/); assert.equal(h.view.setItem('a','failed'), false)
})
test('finish cannot freeze an in-flight item', () => {
  const h = setup(); submit(h); h.view.setItem('a','running'); assert.equal(h.view.finish(), false)
  assert.match(h.root.allText(), /正在导入/); assert.equal(h.view.setItem('a','success'), true)
  assert.equal(h.view.finish(), true); assert.match(h.root.allText(), /文件.pdf：成功/)
})
test('display names and ignored reasons never echo path or raw exception', () => {
  const data = source(); data.items[0].displayName = '/Users/test/private.pdf'; data.items[1].displayName = 'C:\\private\\secret'
  data.ignored = [{reason:'/Users/test/secret'}, {reason:'no_path'}, {reason:'__proto__'}]
  const h = setup(data); assert.doesNotMatch(h.root.allText(), /Users|private|secret/); assert.match(h.root.allText(), /选择文件或选择文件夹/)
  assert.match(h.root.allText(), /项目 1：未执行/)
})

test('completed partial warns about possible side effects outside the folder', () => {
  const h=setup(); submit(h); h.view.setItem('a','partial'); h.view.setItem('b','skipped'); h.view.finish()
  assert.match(h.root.allText(), /可能仍有残留或其他位置的变动/)
})

test('only clean success and existing close after refresh and report once', async () => {
  for (const states of [['success', 'success'], ['existing', 'existing'], ['success', 'existing']]) {
    const h = setup({...source(), ignored: []}); submit(h)
    h.view.setItem('a', states[0]); h.view.setItem('b', states[1])
    const events = []
    await settleBatchImport({view:h.view, refresh:async () => { events.push('refresh'); return true }, endRunning:() => events.push('end'), cancelled:() => false, close:() => events.push('close-release'), notify:text => events.push(text)})
    assert.deepEqual(events.slice(0,3), ['refresh','end','close-release'])
    assert.match(events[3], /批量导入完成：成功 [012]，已有 [012]/)
  }
})
test('unclean outcomes, cancellation, ignored and side effects remain visible', async () => {
  for (const condition of ['failed','partial','unknown','skipped','pending','ignored','cancelled','cancel-failed','blocked','article']) {
    const h = setup({...source(), ignored: condition === 'ignored' ? [{reason:'invalid'}] : []}); submit(h)
    h.view.setItem('a','success')
    if (!['pending'].includes(condition)) h.view.setItem('b', ['failed','partial','unknown','skipped'].includes(condition) ? condition : 'existing')
    if (condition === 'cancelled' || condition === 'cancel-failed') { h.cancel.listeners.click(); if (condition === 'cancel-failed') h.view.cancelFailed() }
    if (condition === 'blocked') h.view.setBlocked()
    if (condition === 'article') h.view.setSideEffects()
    let closed = 0, messages = []
    await settleBatchImport({view:h.view, refresh:async () => true, endRunning:() => {}, cancelled:() => condition === 'cancelled', close:() => closed++, notify:text => messages.push(text)})
    assert.equal(closed, 0, condition); assert.equal(messages.length, 0, condition)
    if (condition === 'article') assert.match(h.root.allText(), /其他位置.*Articles/)
  }
})
test('refresh failure retains dialog, never exposes error, and reports refresh issue', async () => {
  for (const refresh of [async () => false, async () => { throw new Error('/private') }]) {
    const h = setup({...source(), ignored: []}); submit(h); h.view.setItem('a','success'); h.view.setItem('b','existing')
    const events = []
    await settleBatchImport({view:h.view, refresh, endRunning:() => events.push('end'), cancelled:() => false, close:() => events.push('close'), notify:text => events.push(text)})
    assert.equal(events.length, 2); assert.equal(events[0], 'end'); assert.match(events[1], /刷新失败/); assert.doesNotMatch(events[1], /private/); assert.match(h.root.allText(), /文件.pdf：成功/)
  }
})
test('unexpected interruption preserves success and marks running unknown', () => {
  const h=setup({...source(), ignored: []}); submit(h); h.view.setItem('a','success'); h.view.setItem('b','running'); h.view.markUncertain(); h.view.finish()
  assert.match(h.root.allText(), /文件.pdf：成功/); assert.match(h.root.allText(), /结果未知/); assert.equal(h.view.completionText(), null)
})

// Exercise the real renderer importDropped function with the real view/controller,
// replacing only platform I/O and modal DOM. No Electron or library is started.
function rendererHarness({ results = [{state:'success'}, {state:'existing'}], refresh = async () => true } = {}) {
  const sourceCode = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  const body = sourceCode.slice(sourceCode.indexOf('async function importDropped(drop) {'), sourceCode.indexOf("window.bookManager.onDropImport(drop =>"))
  let root, closed = 0, released = 0, messages = [], calls = 0
  const bridge = { preflightDrop: async () => ({ legacy: true }), dropExecute: async () => results[calls++], dropRelease: async () => { released++ }, dropCancel: async () => {} }
  const modal = (_title, content, opts) => { root = content; return { close() { if (opts.canDismiss()) { closed++; opts.onDismiss() } } } }
  const load = new Function('window','element','modal','createBatchImportView','settleBatchImport','readImportTree','findFolder','refresh','message','tree',
    'const libraryId="lib", selectedFolderId=2; ' + body + '; return importDropped')
  const importDropped = load({ bookManager: bridge }, () => document.createElement('div'), modal, createBatchImportView,
    options => settleBatchImport({...options, timeoutMs: 5}), async () => {}, () => true, refresh, text => messages.push(text), source().folders)
  return { importDropped, get root() { return root }, get closed() { return closed }, get released() { return released }, messages }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 15))
test('production batch callback closes only clean refreshed results and releases', async () => {
  const h = rendererHarness(); await h.importDropped({...source(), batchId:'batch', folderId:2, ignored:[]})
  h.root.find('form').listeners.submit({preventDefault(){}}); await tick()
  assert.equal(h.closed, 1); assert.equal(h.released, 1); assert.match(h.messages[0], /成功 1，已有 1/)
})
test('production batch callback times out and preserves results; late refresh cannot close', async () => {
  let release, guard
  const h = rendererHarness({refresh: (_id, isActive) => { guard = isActive; return new Promise(resolve => { release = resolve }) }})
  await h.importDropped({...source(), batchId:'batch', folderId:2, ignored:[]}); h.root.find('form').listeners.submit({preventDefault(){}})
  await tick(); assert.equal(h.closed, 0); assert.equal(h.root.find('form').classList.contains('batch-finished'), true)
  assert.match(h.root.allText(), /文件.pdf：成功/); assert.match(h.root.allText(), /刷新超时/); assert.match(h.messages[0], /刷新超时/); assert.equal(guard(), false)
  release(true); await tick(); assert.equal(h.closed, 0); assert.equal(h.released, 0)
})
test('production batch explains confirmed empty folder without treating cancel skip as empty', async () => {
  const h = rendererHarness({results:[{state:'skipped',reason:'empty_folder'}, {state:'skipped'}]})
  await h.importDropped({...source(), batchId:'batch', folderId:2, ignored:[]}); h.root.find('form').listeners.submit({preventDefault(){}}); await tick()
  assert.equal(h.closed, 0); assert.match(h.root.allText(), /没有可导入文件/); assert.equal((h.root.allText().match(/没有可导入文件/g) || []).length, 1)
  assert.match(h.root.allText(), /成功 0，已有 0/); assert.equal(h.root.find('form').classList.contains('batch-finished'), true)
})

test('real folder executor and view distinguish rejection, mixed, empty and residuals', async () => {
  const error = {components:['book.xyz'],reason:'unsupported_format'}
  const cases = [
    {dto:{folderId:null,folderCount:0,fileCount:0,errors:[error]}, state:'failed', label:/失败：没有成功导入文件/, count:/失败 1/},
    {dto:{folderId:7,folderCount:1,fileCount:1,errors:[error]}, state:'partial', label:/目录：部分完成/, count:/部分完成 1/},
    {dto:{folderId:null,folderCount:0,fileCount:0,errors:[],skippedEmpty:true}, state:'skipped', label:/已跳过：文件夹内没有可导入文件/, count:/跳过 1/},
    {dto:{folderId:7,folderCount:1,fileCount:0,errors:[error]}, state:'failed', label:/可能仍有残留/, count:/失败 1/},
    {dto:{errors:[error]}, state:'partial', label:/目录：部分完成/, count:/部分完成 1/},
    {dto:{fileCount:'0',errors:[error]}, state:'partial', label:/目录：部分完成/, count:/部分完成 1/},
    {exception:'cleanup_failed', state:'unknown', label:/结果未知/, count:/结果未知 1/},
    {exception:'import_cancelled', state:'partial', label:/目录：部分完成/, count:/部分完成 1/},
    {exception:'import_unknown', state:'unknown', label:/结果未知/, count:/结果未知 1/}
  ]
  for (const c of cases) {
    const api = createDropImports({stat:async()=>({isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false}),read:async()=>({libraryId:'lib',folders:[{id:2}]}),post:async()=>{if(c.exception)throw Object.assign(new Error('/secret'),{code:c.exception});return c.dto}})
    const batch = await api.register([{kind:'file',path:'/private/目录'}]); const item=batch.items[0]
    const h=setup({folders:[{id:2,name:'目标'}],targetId:2,items:[item],ignored:[]}); submit(h); h.view.setItem(item.itemId,'running')
    let result; try { result=await api.execute(batch.batchId,item.itemId,{libraryId:'lib',folderIds:[2],tags:[]}) } catch { result={state:'unknown'} }
    assert.equal(result.state,c.state); h.view.setItem(item.itemId,result.state,result.reason,result.errors); h.view.finish()
    const text=h.root.allText(); assert.match(text,c.label); assert.match(text,c.count); assert.match(text,/可能.*残留/); assert.doesNotMatch(text,/\/private|\/secret/); assert.equal(h.view.completionText(),null)
    if (c.dto?.errors?.length) assert.match(text,/book.xyz：不支持的文件格式/)
  }
})

test('production refresh ignores tree completion after its batch deadline', async () => {
  const code = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  const definition = code.slice(code.indexOf('async function refresh(select ='), code.indexOf('async function openDefault', code.indexOf('async function refresh(select =')))
  let release, active = true, changed = 0
  const window = { bookManager: { tree: () => new Promise(resolve => { release = resolve }) } }
  const factory = new Function('window','refreshRequests','undoController','folderTree','renderTree','findFolder','selectFolder',
    'let selectedFolderId=2, libraryId="lib", tree=[]; ' + definition + '; return refresh')
  const refresh = factory(window, { begin: () => 1, isCurrent: () => true }, { refresh: async () => {} }, { replaceChildren: () => changed++ }, () => [], () => true, async () => true)
  const pending = refresh(undefined, () => active); active = false; release({libraryId:'lib',folders:[]})
  assert.equal(await pending, false); assert.equal(changed, 0)
})
