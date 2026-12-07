import assert from 'node:assert/strict'
import test from 'node:test'
import { renderFilename } from '../src/filename-display.js'

function node() {
  return {
    children: [], _text: '', className: '',
    set textContent(value) { this._text = value; this.children = [] },
    get textContent() { return this.children.length ? this.children.map(child => child.textContent).join('') : this._text },
    replaceChildren(...children) { this._text = ''; this.children = children },
  }
}
const doc = { createElement: () => node(), createTextNode: textContent => ({ textContent }) }

test('Chinese filename styling keeps exactly the original text', () => {
  const title = node()
  const raw = 'ABC001 主标题•副标题•第二版 _ 作者.pdf'
  renderFilename(title, raw, true, doc)
  assert.equal(title.textContent, raw)
  assert.deepEqual(title.children.filter(child => child.className === 'filename-separator').map(child => child.textContent), ['•', '•'])
  const repeated = raw + '     ' + raw
  renderFilename(title, repeated, true, doc)
  assert.equal(title.textContent, repeated)
  assert.equal(title.children.filter(child => child.className === 'filename-separator').length, 4)
})

test('markup in a filename is retained as literal text', () => {
  const title = node()
  const raw = '<img src=x onerror=alert(1)>•副标题.pdf'
  renderFilename(title, raw, true, doc)
  assert.equal(title.textContent, raw)
  assert.equal(title.children[0].textContent, '<img src=x onerror=alert(1)>')
})

test('English and plain titles remain unmodified and remove previous styling', () => {
  const title = node()
  renderFilename(title, '中文•副标题.pdf', true, doc)
  renderFilename(title, 'English•literal - Subtitle.pdf', false, doc)
  assert.equal(title.textContent, 'English•literal - Subtitle.pdf')
  assert.equal(title.children.length, 0)
  renderFilename(title, 'plain.pdf', true, doc)
  assert.equal(title.textContent, 'plain.pdf')
})
