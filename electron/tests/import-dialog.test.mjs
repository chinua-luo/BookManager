import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { folderTargets, MAX_IMPORT_TARGETS } from '../src/folder-targets.js'
import { createImportController } from '../src/import-controller.js'
import { submitNameForm } from '../src/name-validation.js'
import { renderFilename } from '../src/filename-display.js'
import { businessError, notificationFromError } from '../user-errors.mjs'
import { assertAllowedBridgeRequest } from '../ipc-policy.mjs'

const renderer = await readFile(new URL('../src/main.js', import.meta.url), 'utf8')
const folders = [{ id: 1, name: 'Library', children: [{ id: 2, name: 'Math', children: [{ id: 3, name: 'Calculus', children: [] }] }] }]
const success = { requestId: 'request-1', entries: [{ folderId: 2, itemId: 1 }, { folderId: 3, itemId: 2 }], stats: { targetCount: 2, created: 2, existing: 0 }, automatic: [] }
function harness({ fail = null, metadataResult = { extracted: false }, metadataPromise = null, importPromise = null } = {}) {
  const dialogs = []; const sent = []; const saved = new Map(); let currentTree = structuredClone(folders)
  let focused; let askCount = 0
  class Node {
    classList = { add() {}, remove() {} }
    children = []; listeners = new Map(); attributes = new Map(); value = ''; disabled = false; isConnected = true; className = ''; checked = false
    append(...nodes) { this.children.push(...nodes); if (this.tag === 'select' && !this.value) this.value = nodes[0]?.text || '' }
    replaceChildren(...nodes) { this.children = [...nodes] }
    setAttribute(key, value) { this.attributes.set(key, value) }
    getAttribute(key) { return this.attributes.get(key) }
    removeAttribute(key) { this.attributes.delete(key) }
    addEventListener(key, value) { this.listeners.set(key, value) }
    querySelectorAll(selector) { const tags = selector.split(','); return this.children.flatMap(node => [...(tags.includes(node.tag) || (selector === '.primary' && node.className.includes('primary')) ? [node] : []), ...(node.querySelectorAll?.(selector) || [])]) }
    querySelector(selector) { return this.querySelectorAll(selector)[0] }
    focus() { if (!this.disabled) focused = this }
    async click() { if (!this.disabled) await this.listeners.get('click')?.({ stopPropagation() {} }) }
    async change(checked) { this.checked = checked; await this.listeners.get('change')?.({}) }
  }
  const document = { createElement: tag => Object.assign(new Node(), { tag }), createTextNode: textContent => ({ textContent }) }
  const element = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent })
  const api = {
    tree: async () => ({ folders: currentTree, libraryId: 'library' }),
    dropCandidate: async () => ({ nameParts: { mainTitle: 'Book', extension: '.txt' } }),
    dropMetadata: async () => metadataPromise || metadataResult,
    get: async path => { assertAllowedBridgeRequest('GET', path); return { state: 'pending' } },
    post: async (path, payload) => {
      assertAllowedBridgeRequest('POST', path, payload)
      if (path === '/api/name-candidate') return { nameParts: { mainTitle: 'Book', subtitle: '', extension: '.txt' } }
      if (path === '/api/name-metadata') return metadataPromise || metadataResult
      if (path === '/api/name-validate') return payload.nameParts.subtitle.includes(' - ') ? { valid: false, field: 'subtitle', message: '副标题名包含保留分隔符' } : { valid: true }
      sent.push({ path, payload })
      if (fail) throw businessError({ error_type: fail, msg: 'specific failure', level: 'error' })
      return importPromise || success
    }
  }
  const controller = createImportController({ api, storage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) }, libraryId: 'library', newId: () => 'request-1' })
  const modal = (_title, content, options) => {
    const primary = element('button', 'primary'); const panel = element('section'); panel.append(primary)
    const dialog = { content, options, panel, closed: false }
    dialog.close = () => { if (options.canDismiss && !options.canDismiss()) return; dialog.closed = true; options.onDismiss?.() }
    dialog.submit = () => options.buttons.find(button => button.primary).action(dialog.close)
    dialogs.push(dialog); return dialog
  }
  const start = renderer.indexOf('async function readImportTree(')
  const end = renderer.indexOf('\nasync function showItem(', start)
  assert.ok(start >= 0 && end > start)
  const make = new Function('window', 'document', 'Option', 'modal', 'element', 'submitNameForm', 'renderFilename', 'folderTargets', 'MAX_IMPORT_TARGETS', 'notice', 'ask', 'notificationFromError', 'businessError', `let tree = ${JSON.stringify(folders)}; let selectedFolderId = 2; let libraryId = 'library'; ${renderer.slice(start, end)}; return { nameDialog, chooseImportFolders }`)
  const functions = make({ bookManager: api }, document, class { constructor(text) { this.text = text } }, modal, element, submitNameForm, (node, value, spaced) => renderFilename(node, value, spaced, document), folderTargets, MAX_IMPORT_TARGETS, () => {}, async () => { askCount++; return true }, notificationFromError, businessError)
  return { ...functions, controller, dialogs, sent, saved, focused: () => focused, askCount: () => askCount, setTree: value => { currentTree = value } }
}

test('filename preview uses the selected language separator', async () => {
  const start = renderer.indexOf('function nameDisplay(')
  const end = renderer.indexOf('\n', start)
  const nameDisplay = new Function(`${renderer.slice(start, end)}; return nameDisplay`)()
  const fields = { seriesAbbr: 'ABC', number: '001', mainTitle: '主标题', subtitle: '副标题', edition: '2', authors: '作者', extension: '.pdf' }
  assert.equal(nameDisplay({ ...fields, editionLanguage: '中文' }), 'ABC001 主标题•副标题•第二版 _ 作者.pdf')
  assert.equal(nameDisplay({ ...fields, editionLanguage: '英文' }), 'ABC001 主标题 - 副标题 - 2nd Edition _ 作者.pdf')
  assert.equal(nameDisplay({ ...fields, edition: '1', editionLanguage: '中文' }), 'ABC001 主标题•副标题 _ 作者.pdf')
})

test('rename preview spaces Chinese bullet visually without modifying submitted name fields', async () => {
  const h = harness()
  void h.nameDialog('按规则重命名', { id: 5, nameParts: { mainTitle: '标题', subtitle: '副题', edition: '1', editionLanguage: '中文', extension: '.pdf' }, tags: [] })
  const form = h.dialogs[0].content
  const preview = form.children.find(node => node.className === 'name-preview span-2')
  assert.ok(preview.children.some(node => node.className === 'filename-separator' && node.textContent === '•'))
  assert.equal(preview.children.map(node => node.textContent).join(''), '标题•副题.pdf')
  const language = form.querySelectorAll('select')[0]
  language.value = '英文'; language.listeners.get('change')()
  assert.equal(preview.textContent, '标题 - 副题.pdf')
})

test('folder chooser presents one labelled checkbox and complete path per flat row', async () => {
  const h = harness()
  const chosen = h.chooseImportFolders([2])
  const selector = h.dialogs[0]
  assert.equal(selector.content.querySelectorAll('details,summary').length, 0)
  const rows = selector.content.querySelectorAll('label')
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map(row => row.children.map(node => node.tag)), [['input', 'span'], ['input', 'span'], ['input', 'span']])
  const paths = ['Library', 'Library / Math', 'Library / Math / Calculus']
  assert.deepEqual(rows.map(row => row.children[1].textContent), paths)
  assert.deepEqual(rows.map(row => row.title), paths)
  assert.deepEqual(rows.map(row => row.children[0].attributes.get('aria-label')), paths)
  await rows[2].children[0].change(true)
  assert.equal(rows[0].children[0].checked, false)
  await selector.submit()
  assert.deepEqual(await chosen, [2, 3])
})

test('metadata candidates remain visible without changing manual fields and apply individually', async () => {
  let deliver
  const metadataPromise = new Promise(resolve => { deliver = resolve })
  const h = harness({ metadataPromise })
  void h.nameDialog('导入文件', null, '/Book.txt', { importMode: true, controller: h.controller })
  await new Promise(resolve => setImmediate(resolve))
  const form = h.dialogs[0].content
  const inputs = form.querySelectorAll('input')
  inputs[2].value = '用户标题'; inputs[4].value = '7'; inputs[5].value = '用户作者'
  deliver({ extracted: true, message: '分析完成', nameParts: { mainTitle: '内容标题', edition: '3', authors: '内容作者', extension: '.evil' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(inputs[2].value, '用户标题'); assert.equal(inputs[4].value, '7'); assert.equal(inputs[5].value, '用户作者')
  const walk = node => [node, ...(node.children || []).flatMap(walk)]
  const nodes = walk(form)
  const candidates = nodes.find(node => node.className === 'metadata-candidates span-2')
  assert.equal(candidates.hidden, false)
  const rows = candidates.children.filter(node => node.className === 'metadata-candidate-row')
  assert.equal(rows.length, 3)
  assert.match(rows[0].children[0].textContent, /主标题名：内容标题/)
  assert.equal(rows[0].children[1].attributes.get('aria-label'), '应用主标题名候选：内容标题')
  await rows[0].children[1].click()
  assert.equal(inputs[2].value, '内容标题'); assert.equal(inputs[4].value, '7'); assert.equal(inputs[5].value, '用户作者')
  assert.equal(inputs[6].value, '.txt')
  await rows[1].children[1].click()
  assert.equal(inputs[4].value, '3')
  await h.dialogs[0].submit()
  assert.equal(h.sent[0].payload.nameParts.mainTitle, '内容标题')
  assert.equal(h.sent[0].payload.nameParts.edition, '3')
  assert.equal(h.sent[0].payload.nameParts.authors, '用户作者')
})

test('candidates arriving during submission are disabled and cannot change the submitted draft', async () => {
  let deliverMetadata, deliverImport
  const h = harness({ metadataPromise: new Promise(resolve => { deliverMetadata = resolve }), importPromise: new Promise(resolve => { deliverImport = resolve }) })
  void h.nameDialog('导入文件', null, '/Book.txt', { importMode: true, controller: h.controller })
  await new Promise(resolve => setImmediate(resolve))
  const form = h.dialogs[0].content
  const submission = h.dialogs[0].submit()
  await new Promise(resolve => setImmediate(resolve))
  deliverMetadata({ extracted: true, nameParts: { mainTitle: '迟到的候选' } })
  await new Promise(resolve => setImmediate(resolve))
  const walk = node => [node, ...(node.children || []).flatMap(walk)]
  const row = walk(form).find(node => node.className === 'metadata-candidate-row')
  assert.equal(row.children[1].disabled, true)
  row.children[1].listeners.get('click')()
  assert.equal(form.querySelectorAll('input')[2].value, 'Book')
  assert.equal(h.sent[0].payload.nameParts.mainTitle, 'Book')
  deliverImport(success)
  await submission
})

test('single-file drag uses the same visible candidates without automatic replacement', async () => {
  const h = harness({ metadataResult: { extracted: true, nameParts: { mainTitle: '拖入候选', authors: '作者' } } })
  void h.nameDialog('导入文件', null, 'Book.txt', { importMode: true, controller: h.controller, dropItem: { batchId: 'batch', itemId: 'item' } })
  await new Promise(resolve => setImmediate(resolve))
  const form = h.dialogs[0].content
  const walk = node => [node, ...(node.children || []).flatMap(walk)]
  const candidate = walk(form).find(node => node.className === 'metadata-candidates span-2')
  assert.equal(candidate.hidden, false)
  assert.equal(form.querySelectorAll('input')[2].value, 'Book')
  const row = candidate.children.find(node => node.className === 'metadata-candidate-row')
  assert.match(row.children[0].textContent, /拖入候选/)
})

test('late metadata is ignored after the dialog is closed', async () => {
  let deliver
  const h = harness({ metadataPromise: new Promise(resolve => { deliver = resolve }) })
  void h.nameDialog('导入文件', null, '/Book.txt', { importMode: true, controller: h.controller })
  await new Promise(resolve => setImmediate(resolve))
  const form = h.dialogs[0].content
  h.dialogs[0].close()
  deliver({ extracted: true, nameParts: { mainTitle: '迟到的标题' } })
  await new Promise(resolve => setImmediate(resolve))
  const walk = node => [node, ...(node.children || []).flatMap(walk)]
  assert.equal(walk(form).find(node => node.className === 'metadata-candidates span-2').hidden, true)
})

test('failed or absent extraction does not offer fallback values as identified data', async () => {
  const h = harness({ metadataResult: { extracted: false, message: '未识别', nameParts: { mainTitle: 'Book' } } })
  void h.nameDialog('导入文件', null, '/Book.txt', { importMode: true, controller: h.controller })
  await new Promise(resolve => setImmediate(resolve))
  const form = h.dialogs[0].content
  const walk = node => [node, ...(node.children || []).flatMap(walk)]
  assert.equal(walk(form).find(node => node.className === 'metadata-candidates span-2').hidden, true)
  assert.ok(walk(form).some(node => node.textContent === '未识别'))
})

test('production import form defaults to current folder, multi-selects child and preserves fields', async () => {
  const h = harness()
  const pending = h.nameDialog('导入文件', null, '/Book.txt', { importMode: true, controller: h.controller })
  await new Promise(resolve => setImmediate(resolve))
  const form = h.dialogs[0]
  const inputs = form.content.querySelectorAll('input')
  inputs[7].value = 'keep note'; inputs[8].value = 'keep tag'
  const choose = form.content.querySelectorAll('button').find(button => button.textContent === '选择文件夹')
  const choosing = choose.click(); await new Promise(resolve => setImmediate(resolve))
  const selector = h.dialogs[1]
  assert.equal(selector.options.nested, true)
  const boxes = selector.content.querySelectorAll('input')
  assert.deepEqual(boxes.map(box => box.checked), [false, true, false])
  await boxes[2].change(true)
  assert.equal(boxes[0].checked, false)
  await selector.submit(); await choosing
  assert.match(form.panel.querySelector('.primary').textContent, /2 个文件夹/)
  await form.submit()
  assert.equal(form.closed, true)
  assert.deepEqual((await pending).importResult, success)
  assert.deepEqual(h.sent[0].payload.folderIds, [2, 3])
  assert.equal(h.sent[0].payload.note, 'keep note')
  assert.deepEqual(h.sent[0].payload.tags, ['keep tag'])
})

test('cancelled chooser restores original targets; invalid name keeps form and target choice', async () => {
  const h = harness()
  void h.nameDialog('导入文件', null, '/Book.txt', { importMode: true, controller: h.controller })
  await new Promise(resolve => setImmediate(resolve))
  const form = h.dialogs[0]
  const choosing = form.content.querySelectorAll('button').find(button => button.textContent === '选择文件夹').click()
  await new Promise(resolve => setImmediate(resolve))
  const selector = h.dialogs[1]; await selector.content.querySelectorAll('input')[2].change(true)
  selector.options.buttons[0].action(selector.close); await choosing
  assert.match(form.panel.querySelector('.primary').textContent, /1 个文件夹/)
  const subtitle = form.content.querySelectorAll('input')[3]; subtitle.value = 'One - Two'
  await form.submit()
  assert.equal(form.closed, false)
  assert.equal(h.focused(), subtitle)
  assert.equal(h.sent.length, 0)
})

test('deleted target remains visible and blocks submission until replaced', async () => {
  const h = harness()
  void h.nameDialog('导入文件', null, '/Book.txt', { importMode: true, controller: h.controller })
  await new Promise(resolve => setImmediate(resolve))
  h.setTree([{ id: 1, name: 'Library', children: [] }])
  const form = h.dialogs[0]; await form.submit()
  assert.equal(form.closed, false)
  assert.equal(h.sent.length, 0)
  const text = node => [node.textContent || '', ...(node.children || []).map(text)].join(' ')
  assert.match(text(form.content), /已删除的文件夹/)
  assert.match(text(form.content), /目标文件夹已失效/)
})

test('known failure keeps editable form; unknown outcome freezes draft and guards dismissal', async () => {
  for (const fail of ['disk_full', 'backend']) {
    const h = harness({ fail })
    void h.nameDialog('导入文件', null, '/Book.txt', { importMode: true, controller: h.controller })
    await new Promise(resolve => setImmediate(resolve))
    const form = h.dialogs[0]; const note = form.content.querySelectorAll('input')[7]; note.value = 'retain'
    await form.submit()
    assert.equal(form.closed, false)
    assert.equal(note.value, 'retain')
    assert.equal(note.disabled, fail === 'backend')
    assert.equal(form.options.canDismiss(), fail !== 'backend')
    if (fail === 'backend') {
      assert.match(form.panel.querySelector('.primary').textContent, /确认结果/)
      form.close(); assert.equal(form.closed, false)
      await form.options.buttons[0].action(form.close)
      assert.equal(h.askCount(), 1)
      assert.equal(form.closed, true)
      assert.equal(h.saved.size, 1)
    }
  }
})
