import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('folder labels inherit app font and appearance modal has stable scrollable layout', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.match(css, /#folder-tree button \{[^}]*font-family: inherit;/)
  assert.match(css, /\.content-row \{[^}]*font-family: inherit;/)
  assert.match(css, /\.modal:has\(\.appearance-settings\) \{ height:min\(680px, 90vh\);/)
  assert.match(css, /\.appearance-list \{[^}]*overflow-y:auto;/)
})

test('apply control occupies the same footer row as close', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  const appearance = readFileSync(new URL('../src/appearance.js', import.meta.url), 'utf8')
  assert.match(css, /\.modal-footer > \.appearance-apply \{ margin-right:auto; \}/)
  assert.ok(main.includes('if (options.footerLeft) footer.append(options.footerLeft)'))
  assert.ok(appearance.includes('footerLeft: applyButton'))
})

test('font search input and action share aligned themed control styles', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  const source = readFileSync(new URL('../src/appearance.js', import.meta.url), 'utf8')
  assert.match(source, /appearance-row appearance-font-controls/)
  assert.match(css, /\.appearance-font-controls \{ align-items:stretch; \}/)
  assert.match(css, /\.appearance-font-controls input\[type="search"\] \{[^}]*min-height:36px;[^}]*font:inherit;[^}]*line-height:1\.4;/)
  assert.match(css, /\.appearance-settings \.appearance-font-controls button \{ min-height:36px; line-height:1\.4;/)
})

test('folder summary and empty search apply matching themed surface and foreground', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.ok(css.includes('.preview-surface:has(> .folder-summary), :root[data-theme] .search-results { background:var(--theme-surface); color:var(--theme-text); }'))
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  assert.ok(main.includes("holder.className = 'search-results'"))
  assert.ok(main.includes("list.className = 'result-list'"))
  assert.ok(main.includes("list.textContent = '没有匹配结果。'"))
  const linear = n => { n /= 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4 }
  const luminance = hex => [1, 3, 5].map(i => linear(parseInt(hex.slice(i, i + 2), 16))).reduce((v, n, i) => v + n * [0.2126, 0.7152, 0.0722][i], 0)
  for (const theme of ['warm', 'green', 'yellow', 'paper', 'gray', 'dark']) {
    const rule = css.split(':root[data-theme="' + theme + '"] {')[1].split('}')[0]
    const color = key => rule.split('--theme-' + key + ':')[1].split(';')[0].trim()
    for (const background of ['surface', 'hover']) for (const foreground of ['text', 'muted']) {
      const a = luminance(color(background)), b = luminance(color(foreground))
      assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5, theme + ' ' + foreground + ' on ' + background)
    }
  }
})
