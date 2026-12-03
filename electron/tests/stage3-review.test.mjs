import test from 'node:test'
import assert from 'node:assert/strict'
import { renderStage3Review } from '../src/stage3-review.js'
class Node {
  constructor(tag, document) { this.tag = tag; this.ownerDocument = document; this.children = []; this.listeners = {}; this.value = ''; this.textContent = ''; this.disabled = false; this.selected = false; this.attributes = {} }
  append(...nodes) { for (const n of nodes) { this.children.push(n); if (this.tag === 'select' && (n.selected || !this.value)) this.value = n.value } }
  replaceChildren(...nodes) { this.children = nodes }
  setAttribute(k, v) { this.attributes[k] = v }
  addEventListener(k, fn) { this.listeners[k] = fn }
  find(tag) { return this.tag === tag ? this : this.children.map(n => n.find(tag)).find(Boolean) }
  allText() { return [this.textContent, ...this.children.map(n => n.allText())].join(' ') }
}
const document = { createElement: tag => new Node(tag, document) }
const base = () => ({folders:[{id:1,name:'书库',children:[{id:2,name:'目标'}]}],targetId:2,tags:'标签',items:[{sequence:1,state:'pending'}],ignored:[{sequence:2,kind:'文本',reason:'不支持'}]})
function setup(view) { const root = document.createElement('div'), calls = []; renderStage3Review(root, view, data => calls.push(data)); return {root,calls,select:root.find('select'),button:root.find('button'),form:root.find('form')} }
test('confirmation chooses one existing target and preserves ignored item information', () => {
 const h = setup(base()); assert.match(h.root.allText(), /来源 2：文本，不支持/); assert.equal(h.button.disabled, false)
 h.select.value = '1'; h.form.listeners.submit({preventDefault(){}}); h.form.listeners.submit({preventDefault(){}})
 assert.deepEqual(h.calls,[{targetId:1,tags:'标签'}]); assert.equal(h.button.disabled,true); assert.equal(h.select.disabled,true)
})
test('stale, library change, empty, missing target and unresolved outcomes block confirmation', () => {
 for (const patch of [{stale:true},{libraryChanged:true},{items:[]},{targetId:99}, {items:[{sequence:1,state:'unknown'}]}, {items:[{sequence:1,state:'compensation'}]}, {items:[{sequence:1,state:'running'}]}]) {
  const h = setup({...base(), ...patch}); assert.equal(h.button.disabled,true); h.form.listeners.submit({preventDefault(){}}); assert.equal(h.calls.length,0)
 }
})
test('unknown and incomplete compensation are distinctly presented without automatic recovery', () => {
 const h = setup({...base(),items:[{sequence:1,state:'unknown'},{sequence:2,state:'compensation'},{sequence:3,state:'pending'}]})
 assert.match(h.root.allText(), /查询原请求状态/); assert.match(h.root.allText(), /补偿未完成/); assert.match(h.root.allText(), /未执行/)
 assert.equal(h.select.disabled,true); assert.equal(h.root.find('input').disabled,true)
})
