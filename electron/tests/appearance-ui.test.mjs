import test from 'node:test'
import assert from 'node:assert/strict'
import { createAppearance } from '../src/appearance.js'

class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.attributes = {}; this.dataset = {}; this.style = { values: {}, setProperty(k, v) { this.values[k] = v }, removeProperty(k) { delete this.values[k] } }; this.value = ''; this.textContent = '' }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.children = nodes }
  setAttribute(name, value) { this.attributes[name] = value }
  addEventListener(name, fn) { this.listeners[name] = fn }
  focus() { globalThis.document.activeElement = this }
  all() { return [this, ...this.children.flatMap(child => child.all())] }
  querySelector(selector) {
    if (selector.includes('aria-pressed')) return this.all().find(n => n.attributes['aria-pressed'] === 'true') || null
    if (selector.includes('data-swatch')) { const value = selector.match(/data-swatch="([^"]+)"/)?.[1]; return this.all().find(n => n.dataset.swatch === value) || null }
    if (selector === 'button') return this.all().find(n => n.tag === 'button') || null
    return null
  }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5))
async function click(node) { assert.ok(node); node.listeners.click(); await settle() }
function setup(initial = { theme: 'default', font: { kind: 'default' } }) {
  const root = new FakeNode('html')
  const registered = new Set(), removed = []
  globalThis.document = { documentElement: root, createElement: tag => new FakeNode(tag), fonts: { add(face) { registered.add(face) }, delete(face) { removed.push(face); registered.delete(face) } } }
  const saved = [], errors = []; let content, dismiss
  const api = {
    appearanceLoad: async () => initial,
    appearanceSave: async value => { saved.push(value); return value },
    appearanceList: async () => [{ id: 'a'.repeat(32), name: '示例.ttf' }],
    appearanceBytes: async () => new Uint8Array([1, 2]),
    appearanceRemove: async id => { api.removed = id },
    appearanceImport: async () => null,
    systemFonts: async () => ['Arial']
  }
  globalThis.FontFace = class { constructor(family, source, descriptors) { this.family = family; this.source = source; this.descriptors = descriptors } async load() {} }
  const ui = createAppearance({ api, modal: (_title, node, options) => { content = node; if (options.footerLeft) node.append(options.footerLeft); dismiss = options.onDismiss }, ask: async () => true, report: error => errors.push(error) })
  const find = text => content.all().find(n => n.tag === 'button' && n.textContent === text)
  return { ui, root, api, saved, errors, find, registered, removed, close: () => dismiss(), get content() { return content } }
}
test('theme selection applies, persists, exposes unavailable PDF and retains focus', async () => {
  const h = setup(); await h.ui.open()
  assert.ok(h.content.all().some(n => n.textContent.includes('PDF 页面：原始颜色')))
  assert.equal(h.find('PDF 跟随主题（不可用）').disabled, true)
  await click(h.find('深色'))
  assert.equal(h.root.dataset.theme, 'dark'); assert.equal(h.saved.at(-1).theme, 'dark')
  assert.equal(globalThis.document.activeElement.textContent, '深色')
  await click(h.find('恢复默认主题')); assert.equal(h.root.dataset.theme, undefined)
  assert.deepEqual(h.errors, [])
})
test('font layout has separate preview and unboxed scrollable choices', async () => {
  const h = setup(); await h.ui.open(); assert.equal(h.find('应用').hidden, true); await click(h.find('字体'))
  assert.equal(h.find('应用').hidden, false); assert.ok(!h.find('应用').className.includes('primary'))
  const all = h.content.all()
  const layout = all.find(n => n.className === 'appearance-font-layout')
  assert.equal(layout.children[0].className, 'appearance-font-main')
  assert.equal(layout.children[1].className, 'appearance-font-preview')
  for (const text of ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz', '0123456789']) assert.ok(layout.children[1].all().some(n => n.textContent === text))
  assert.ok(layout.children[1].all().some(n => n.textContent.includes('书') && n.textContent.includes('字') && n.textContent.length > 500))
  assert.equal(h.find('原始字体（已选择）').className, 'appearance-font-choice')
  await click(h.find('系统'))
  assert.equal(h.find('Arial').className, 'appearance-font-choice')
})

test('Chinese and English selections coexist with separate unicode ranges', async () => {
  const h = setup(); await h.ui.open(); await click(h.find('字体'))
  await click(h.find('示例.ttf'))
  await click(h.find('英文字体')); await click(h.find('系统')); await click(h.find('Arial'))
  assert.equal(h.saved.length, 0)
  assert.equal(h.root.style.values['--appearance-font'], undefined)
  await click(h.find('应用'))
  assert.equal(h.saved.at(-1).font.kind, 'imported')
  assert.deepEqual(h.saved.at(-1).fontEnglish, { kind: 'system', name: 'Arial' })
  const faces = [...h.registered]
  assert.ok(faces.some(face => face.family.includes('Importedzh') && face.descriptors.unicodeRange.includes('U+3400-9FFF')))
  assert.ok(faces.some(face => face.family.includes('Systemen') && face.descriptors.unicodeRange.includes('U+0000-024F')))
  await click(h.find('恢复原始字体'))
  await click(h.find('应用'))
  assert.equal(h.saved.at(-1).font.kind, 'imported')
  assert.equal(h.saved.at(-1).fontEnglish.kind, 'default')
})

test('preview changes only sample and closing discards uncommitted choices', async () => {
  const h = setup(); await h.ui.open(); await click(h.find('字体')); await click(h.find('系统'))
  await click(h.find('Arial'))
  const preview = h.content.all().find(node => node.className === 'appearance-example')
  assert.match(preview.style.fontFamily, /BookManagerSystemzh/)
  assert.equal(h.root.style.values['--appearance-font'], undefined)
  assert.equal(h.saved.length, 0)
  h.close()
  assert.equal(h.registered.size, 0)
  assert.equal(h.root.style.values['--appearance-font'], undefined)
  assert.equal(h.saved.length, 0)
})

test('failed font apply keeps global font and staged selection', async () => {
  const h = setup(); h.api.appearanceSave = async () => { throw new Error('disk full') }
  await h.ui.open(); await click(h.find('字体')); await click(h.find('系统')); await click(h.find('Arial'))
  await click(h.find('应用'))
  assert.equal(h.root.style.values['--appearance-font'], undefined)
  assert.ok(h.find('Arial（已选择）'))
  assert.equal(h.errors.length, 1)
  h.close()
})

test('unavailable warning identifies the failed language', async () => {
  const h = setup({ theme: 'default', font: { kind: 'default' }, fontEnglish: { kind: 'system', name: 'Missing Font' } })
  await h.ui.open(); await click(h.find('字体'))
  assert.ok(h.content.all().some(node => node.textContent.startsWith('英文字体不可用')))
  assert.equal(h.root.style.values['--appearance-font'], undefined)
})

test('localized font names are searchable by Chinese or original ID', async () => {
  const h = setup(); h.api.systemFonts = async () => ['Kaiti SC']
  h.api.systemFontLabels = async () => ({ 'Kaiti SC': '楷体-简' })
  await h.ui.open(); await click(h.find('字体')); await click(h.find('系统'))
  assert.ok(h.find('楷体-简'))
  const search = h.content.all().find(n => n.tag === 'input')
  search.value = 'Kaiti'; search.listeners.input(); assert.ok(h.find('楷体-简'))
  search.value = '楷体'; search.listeners.input(); assert.ok(h.find('楷体-简'))
  await click(h.find('楷体-简'))
  assert.equal(h.saved.length, 0)
  await click(h.find('应用'))
  assert.equal(h.saved.at(-1).font.name, 'Kaiti SC')
})

test('system font loads concrete face before family fallback', async () => {
  const h = setup()
  h.api.resolveSystemFont = async family => family === 'Arial' ? ['ArialMT', 'Arial Regular'] : []
  await h.ui.open(); await click(h.find('字体')); await click(h.find('系统')); await click(h.find('Arial'))
  const face = [...h.registered].find(item => item.family.includes('Systemzh'))
  assert.ok(face)
  assert.equal(face.source, 'local("ArialMT"), local("Arial Regular"), local("Arial")')
  assert.equal(h.saved.length, 0)
  await click(h.find('应用'))
  assert.equal(h.saved.at(-1).font.name, 'Arial')
})

test('failed system font selection preserves prior choice and reports language', async () => {
  const h = setup()
  globalThis.FontFace = class { async load() { throw new Error('not available') } }
  await h.ui.open(); await click(h.find('字体')); await click(h.find('系统')); await click(h.find('Arial'))
  assert.equal(h.saved.length, 0)
  assert.match(h.errors[0].message, /中文字体无法加载/)
  assert.equal(h.root.style.values['--appearance-font'], undefined)
})

test('font search, system selection, imported deletion and reset', async () => {
  const h = setup(); await h.ui.open(); await click(h.find('字体'))
  assert.ok(h.find('原始字体（已选择）'))
  const search = h.content.all().find(n => n.tag === 'input'); search.value = '不存在'; search.listeners.input(); assert.equal(h.find('示例.ttf'), undefined)
  search.value = ''; search.listeners.input(); assert.ok(h.find('示例.ttf'))
  await click(h.find('系统')); assert.ok(h.find('Arial'))
  await click(h.find('Arial')); await click(h.find('应用')); assert.equal(h.saved.at(-1).font.name, 'Arial')
  assert.match(h.root.style.values['--appearance-font'], /Arial/)
  await click(h.find('默认（我的字体库）')); await click(h.find('示例.ttf')); await click(h.find('应用'))
  assert.equal(h.saved.at(-1).font.kind, 'imported')
  await click(h.find('删除')); assert.equal(h.api.removed, 'a'.repeat(32))
  assert.equal(h.root.style.values['--appearance-font'], undefined)
  assert.equal(h.registered.size, 0); assert.ok(h.removed.length >= 1)
  assert.deepEqual(h.errors, [])
})
test('failed write rolls back while a later independent change succeeds', async () => {
  const h = setup(); let rejectFirst; const writes = []
  h.api.appearanceSave = value => {
    writes.push(structuredClone(value))
    if (writes.length === 1) return new Promise((_resolve, reject) => { rejectFirst = reject })
    return Promise.resolve(value)
  }
  await h.ui.open()
  await click(h.find('深色'))
  assert.equal(h.root.dataset.theme, 'dark')
  await click(h.find('字体')); await click(h.find('系统')); await click(h.find('Arial')); await click(h.find('应用'))
  rejectFirst(new Error('disk full')); await settle(); await settle()
  assert.equal(h.root.dataset.theme, undefined)
  assert.deepEqual(writes.at(-1), { theme: 'default', font: { kind: 'system', name: 'Arial' }, fontEnglish: { kind: 'default' } })
  assert.match(h.root.style.values['--appearance-font'], /Arial/)
  assert.equal(h.errors.length, 1)
})
test('later failed theme write restores both applied and selected theme', async () => {
  const h = setup(); let resolveFirst, rejectSecond, calls = 0
  h.api.appearanceSave = value => {
    calls++
    if (calls === 1) return new Promise(resolve => { resolveFirst = () => resolve(value) })
    return new Promise((_resolve, reject) => { rejectSecond = reject })
  }
  await h.ui.open()
  const dark = h.find('深色'), green = h.find('淡绿')
  dark.listeners.click(); green.listeners.click(); await settle()
  resolveFirst(); await settle(); assert.equal(h.root.dataset.theme, 'green')
  rejectSecond(new Error('write failed')); await settle(); await settle()
  assert.equal(h.root.dataset.theme, 'dark')
  assert.equal(h.find('深色').attributes['aria-pressed'], 'true')
  assert.equal(h.find('淡绿').attributes['aria-pressed'], 'false')
  assert.equal(h.errors.length, 1)
})
test('preview ownership is bounded and deletion or dismissal releases FontFace', async () => {
  const h = setup()
  const a = 'a'.repeat(32), b = 'b'.repeat(32), c = 'c'.repeat(32)
  h.api.appearanceList = async () => [{ id: a, name: 'A' }, { id: b, name: 'B' }, { id: c, name: 'C' }]
  await h.ui.open(); await click(h.find('字体'))
  await click(h.find('A')); assert.equal(h.registered.size, 1)
  await click(h.find('B')); assert.equal(h.registered.size, 1); assert.equal(h.removed.length, 1)
  await click(h.find('C')); assert.equal(h.registered.size, 1); assert.equal(h.removed.length, 2)
  h.close(); assert.equal(h.registered.size, 0); assert.equal(h.removed.length, 3)
})
test('rapid previews serialize loads and discard superseded pending requests', async () => {
  const h = setup(), ids = ['a', 'b', 'c'].map(ch => ch.repeat(32)), calls = []
  let release
  h.api.appearanceList = async () => ids.map((id, i) => ({ id, name: 'Font ' + i }))
  h.api.appearanceBytes = id => { calls.push(id); return calls.length === 1 ? new Promise(resolve => { release = resolve }) : Promise.resolve(new Uint8Array([1])) }
  await h.ui.open(); await click(h.find('字体'))
  const previews = ['Font 0', 'Font 1', 'Font 2'].map(name => h.find(name))
  previews[0].listeners.click(); await settle(); previews[1].listeners.click(); previews[2].listeners.click(); await settle()
  assert.deepEqual(calls, [ids[0]])
  release(new Uint8Array([1])); await settle(); await settle()
  assert.deepEqual(calls, [ids[0], ids[2]])
  assert.equal(h.registered.size, 1); h.close(); assert.equal(h.registered.size, 0)
})
test('missing system font gracefully falls back and settings failure does not block', async () => {
  const h = setup({ theme: 'warm', font: { kind: 'system', name: 'Missing' } })
  await h.ui.start(); assert.equal(h.root.dataset.theme, 'warm'); assert.equal(h.root.style.values['--appearance-font'], undefined)
  const h2 = setup(); h2.api.appearanceLoad = async () => { throw new Error('denied') }
  await h2.ui.start(); await h2.ui.open(); assert.ok(h2.find('默认'))
})
