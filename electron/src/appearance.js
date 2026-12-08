import { UI_HAN_CHARACTERS } from './appearance-characters.js'

const themes = [['default', '默认'], ['warm', '暖米'], ['green', '淡绿'], ['yellow', '淡黄'], ['paper', '纸白'], ['gray', '淡灰'], ['dark', '深色']]
const fallback = { theme: 'default', font: { kind: 'default' }, fontEnglish: { kind: 'default' } }
const familyCSS = name => JSON.stringify(name) + ', "Segoe UI", Arial, sans-serif'

export function createAppearance({ api, modal, ask, report }) {
  let state = structuredClone(fallback), committed = structuredClone(fallback), ready
  let saveQueue = Promise.resolve(), generation = 0, unavailable = { zh: false, en: false }
  let selectedKeys = new Set(), draftKeys = new Set(), previewId = null, previewGeneration = 0, fontLoadQueue = Promise.resolve()
  const pendingChanges = []
  const faces = new Map()
  const root = document.documentElement
  function releaseUnused() {
    for (const [id, entry] of faces) {
      if (selectedKeys.has(id) || draftKeys.has(id) || id === previewId) continue
      entry.cancelled = true
      if (entry.face) document.fonts.delete(entry.face)
      faces.delete(id)
    }
  }
  function setPreview(id) { previewGeneration++; previewId = id ? 'preview:' + id : null; releaseUnused(); return previewGeneration }
  async function importedFamily(id, scope = 'preview') {
    const key = scope + ':' + id
    if (faces.has(key)) return faces.get(key).promise
    const entry = { cancelled: false, face: null, promise: null }
    entry.promise = fontLoadQueue.catch(() => {}).then(async () => {
      if (entry.cancelled) return null
      const bytes = await api.appearanceBytes(id)
      if (entry.cancelled) return null
      const array = new Uint8Array(bytes)
      const family = 'BookManagerImported' + scope + id
      const unicodeRange = scope === 'en' ? 'U+0000-024F, U+1E00-1EFF' : scope === 'zh' ? 'U+2E80-2FFF, U+3000-303F, U+3400-9FFF, U+F900-FAFF, U+20000-323AF' : 'U+0-10FFFF'
      const face = new FontFace(family, array.buffer, { unicodeRange })
      await face.load()
      if (entry.cancelled) return null
      document.fonts.add(face)
      entry.face = face
      return family
    }).catch(error => { if (faces.get(key) === entry) faces.delete(key); if (entry.cancelled) return null; throw error })
    fontLoadQueue = entry.promise
    faces.set(key, entry)
    return entry.promise
  }
  let systemSerial = 0
  async function systemFamily(name, scope) {
    const key = scope + ':system:' + name
    if (faces.has(key)) return faces.get(key).promise
    const entry = { cancelled: false, face: null, promise: null }
    entry.promise = fontLoadQueue.catch(() => {}).then(async () => {
      if (entry.cancelled) return null
      if (!(await api.systemFonts(false)).includes(name)) { if (faces.get(key) === entry) faces.delete(key); return null }
      const family = 'BookManagerSystem' + scope + (++systemSerial)
      const unicodeRange = scope === 'en' ? 'U+0000-024F, U+1E00-1EFF' : 'U+2E80-2FFF, U+3000-303F, U+3400-9FFF, U+F900-FAFF, U+20000-323AF'
      const resolved = api.resolveSystemFont ? await api.resolveSystemFont(name) : []
      if (entry.cancelled) return null
      const candidates = [...new Set([...resolved, name].filter(value => typeof value === 'string' && value.length > 0 && value.length <= 256))]
      const source = candidates.map(value => 'local(' + JSON.stringify(value) + ')').join(', ')
      const face = new FontFace(family, source, { unicodeRange })
      await face.load()
      if (entry.cancelled) return null
      document.fonts.add(face); entry.face = face
      return family
    }).catch(error => { if (faces.get(key) === entry) faces.delete(key); if (entry.cancelled) return null; throw error })
    fontLoadQueue = entry.promise; faces.set(key, entry)
    return entry.promise
  }
  async function apply() {
    const current = ++generation, desired = state
    if (desired.theme === 'default') delete root.dataset.theme
    else root.dataset.theme = desired.theme
    const choices = [['zh', desired.font], ['en', desired.fontEnglish || desired.font]]
    selectedKeys = new Set(choices.flatMap(([scope, font]) => font.kind === 'imported' ? [scope + ':' + font.id] : font.kind === 'system' ? [scope + ':system:' + font.name] : []))
    releaseUnused()
    const families = await Promise.all(choices.map(async ([scope, font]) => {
      try { return font.kind === 'imported' ? await importedFamily(font.id, scope) : font.kind === 'system' ? await systemFamily(font.name, scope) : null }
      catch { return null }
    }))
    if (current !== generation) return
    unavailable = Object.fromEntries(choices.map(([scope, font], index) => [scope, font.kind !== 'default' && !families[index]]))
    const available = families.filter(Boolean)
    if (available.length) root.style.setProperty('--appearance-font', available.map(JSON.stringify).join(', ') + ', "Segoe UI", Arial, sans-serif')
    else root.style.removeProperty('--appearance-font')
  }
  function refreshState() {
    state = pendingChanges.reduce((value, change) => ({ ...value, ...change }), committed)
    return apply()
  }
  async function persist(patch) {
    const change = structuredClone(patch)
    pendingChanges.push(change)
    void refreshState()
    const operation = saveQueue.catch(() => {}).then(async () => {
      try {
        const next = { ...committed, ...change }
        committed = await api.appearanceSave(next, Object.hasOwn(change, 'theme') ? 'theme' : 'font')
      } finally {
        pendingChanges.splice(pendingChanges.indexOf(change), 1)
        await refreshState()
      }
    })
    saveQueue = operation
    await operation
  }
  function start() {
    if (!ready) ready = api.appearanceLoad().then(value => { committed = value ? { ...value, fontEnglish: value.fontEnglish || { ...value.font } } : structuredClone(fallback); return refreshState() }).catch(() => { committed = structuredClone(fallback); return refreshState() })
    return ready
  }
  function node(tag, className, text) {
    const result = document.createElement(tag)
    if (className) result.className = className
    if (text !== undefined) result.textContent = text
    return result
  }
  function button(text, handler) {
    const result = node('button', 'dialog-button', text)
    result.type = 'button'
    result.addEventListener('click', () => Promise.resolve().then(handler).catch(report))
    return result
  }
  async function open() {
    await start()
    let tab = 'theme', group = 'library', language = 'zh', query = '', imported = [], system = [], localized = {}
    let draft = { font: structuredClone(state.font), fontEnglish: structuredClone(state.fontEnglish || state.font) }
    let previewEpoch = 0, closed = false
    const content = node('div', 'appearance-settings')
    const tabs = node('div', 'appearance-tabs')
    const panel = node('div', 'appearance-panel')
    content.append(tabs, panel)
    let applyDraft = async () => {}
    const applyButton = button('应用', async () => { applyButton.disabled = true; try { await applyDraft() } finally { applyButton.disabled = false } })
    applyButton.className = 'dialog-button appearance-apply'
    applyButton.hidden = true
    modal('主题', content, { wide: true, footerLeft: applyButton, onDismiss: () => { closed = true; previewEpoch++; draftKeys.clear(); setPreview(null) }, buttons: [{ label: '关闭', action: close => close() }] })
    function renderTabs() {
      tabs.replaceChildren()
      for (const [id, label] of [['theme', '主题'], ['font', '字体']]) {
        const control = button(label, async () => { tab = id; await render(); tabs.querySelector('[aria-pressed="true"]')?.focus() })
        control.setAttribute('aria-pressed', String(tab === id)); tabs.append(control)
      }
    }
    async function render() {
      setPreview(null)
      renderTabs(); panel.replaceChildren(); applyButton.hidden = tab !== 'font'
      if (tab === 'theme') {
        const grid = node('div', 'appearance-grid')
        for (const [id, label] of themes) {
          const control = button(label, async () => { try { await persist({ theme: id }) } finally { await render(); panel.querySelector('[data-swatch="' + state.theme + '"]')?.focus() } })
          control.dataset.swatch = id
          control.setAttribute('aria-pressed', String(state.theme === id))
          grid.append(control)
        }
        const reset = button('恢复默认主题', async () => { try { await persist({ theme: 'default' }) } finally { await render(); panel.querySelector('[data-swatch="' + state.theme + '"]')?.focus() } })
        const preview = node('p', 'appearance-example', '阅读与管理，从舒适的界面开始。 Aa 文字示例 123')
        const pdf = node('p', 'dialog-hint', 'PDF 页面：原始颜色。跟随主题暂不可用：当前阅读组件尚未验证可安全更改页面配色，图片和批注可能受影响。')
        const disabled = button('PDF 跟随主题（不可用）', () => {})
        disabled.disabled = true
        panel.append(grid, preview, reset, pdf, disabled); return
      }
      const languages = node('div', 'appearance-tabs appearance-language-tabs')
      for (const [id, label] of [['zh', '中文字体'], ['en', '英文字体']]) {
        const control = button(label, async () => { language = id; await render(); panel.querySelector('.appearance-language-tabs [aria-pressed=\"true\"]')?.focus() })
        control.setAttribute('aria-pressed', String(language === id)); languages.append(control)
      }
      const fontKey = language === 'zh' ? 'font' : 'fontEnglish'
      const groups = node('div', 'appearance-tabs appearance-font-groups')
      for (const [id, label] of [['library', '默认（我的字体库）'], ['system', '系统']]) {
        const control = button(label, async () => { group = id; query = ''; await render(); panel.querySelector('.appearance-font-groups [aria-pressed="true"]')?.focus() })
        control.setAttribute('aria-pressed', String(group === id)); groups.append(control)
      }
      const controls = node('div', 'appearance-row appearance-font-controls')
      const search = node('input'); search.type = 'search'; search.placeholder = '搜索字体'; search.setAttribute('aria-label', '搜索字体'); search.value = query
      controls.append(search)
      if (group === 'library') controls.append(button('导入 TTF / OTF', async () => { const result = await api.appearanceImport(); if (result) { imported = await api.appearanceList(); renderList() } }))
      else controls.append(button('刷新字体', async () => { system = await api.systemFonts(true); localized = api.systemFontLabels ? await api.systemFontLabels(true) : {}; renderList() }))
      const list = node('div', 'appearance-list')
      list.setAttribute('aria-label', '字体列表')
      const preview = node('div', 'appearance-example')
      preview.append(node('p', '', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'), node('p', '', 'abcdefghijklmnopqrstuvwxyz'), node('p', '', '0123456789'), node('p', '', UI_HAN_CHARACTERS))
      const reset = button('恢复原始字体', async () => { draft[fontKey] = { kind: 'default' }; if (await updatePreview()) void api.appearancePreview?.(fontKey === 'font' ? 'zh' : 'en', 'default', 'success').catch(() => {}); renderList() })
      applyDraft = async () => {
        const snapshot = structuredClone(draft)
        try {
          if (!await updatePreview('font') || !await updatePreview('fontEnglish') || closed || JSON.stringify(snapshot) !== JSON.stringify(draft)) return
        } catch (error) { void api.appearanceApplyFailure?.().catch(() => {}); throw error }
        await persist(snapshot); renderList()
      }
      const status = node('p', 'dialog-hint', '')
      async function updatePreview(requiredKey = null) {
        const epoch = ++previewEpoch
        const choices = [['zh', 'font', draft.font], ['en', 'fontEnglish', draft.fontEnglish]]
        draftKeys = new Set(choices.flatMap(([scope, , font]) => font.kind === 'imported' ? [scope + ':' + font.id] : font.kind === 'system' ? [scope + ':system:' + font.name] : []))
        releaseUnused()
        const families = await Promise.all(choices.map(async ([scope, , font]) => {
          try { return font.kind === 'imported' ? await importedFamily(font.id, scope) : font.kind === 'system' ? await systemFamily(font.name, scope) : null }
          catch { return null }
        }))
        if (closed || epoch !== previewEpoch) return false
        const index = choices.findIndex(([, key]) => key === requiredKey)
        if (index >= 0 && choices[index][2].kind !== 'default' && !families[index]) throw new Error((requiredKey === 'font' ? '中文' : '英文') + '字体无法加载，请选择其他字体或刷新系统列表。')
        const available = families.filter(Boolean)
        preview.style.fontFamily = available.length ? available.map(JSON.stringify).join(', ') + ', "Segoe UI", Arial, sans-serif' : '"Segoe UI", Arial, sans-serif'
        return true
      }
      const layout = node('div', 'appearance-font-layout')
      const left = node('div', 'appearance-font-main')
      const right = node('div', 'appearance-font-preview')
      right.append(node('h3', '', '字体示例'), preview)
      left.append(languages, groups, controls, reset, status, list)
      layout.append(left, right); panel.append(layout)
      imported = await api.appearanceList()
      if (group === 'system') { system = await api.systemFonts(false); localized = api.systemFontLabels ? await api.systemFontLabels(false) : {} }
      await updatePreview()
      function renderList() {
        const missing = [['zh', '中文'], ['en', '英文']].filter(([scope]) => unavailable[scope]).map(([, label]) => label)
        status.textContent = missing.length ? missing.join('、') + '字体不可用，已使用原始字体。请选择其他字体或刷新系统列表。' : ''
        list.replaceChildren()
        const entries = group === 'library' ? [{ name: '原始字体', original: true }, ...imported] : system.map(name => ({ name, label: localized[name] || name }))
        const matches = entries.filter(entry => (entry.name + ' ' + (entry.label || '')).toLocaleLowerCase().includes(query.toLocaleLowerCase()))
        if (!matches.length) list.append(node('p', 'dialog-hint', group === 'system' && !system.length ? '系统字体不可用，请刷新或使用原始字体。' : '没有匹配的字体。'))
        for (const entry of matches) {
          const row = node('div', 'appearance-row')
          const active = draft[fontKey]
          const chosen = entry.original ? active.kind === 'default' : group === 'library' ? active.kind === 'imported' && active.id === entry.id : active.kind === 'system' && active.name === entry.name
          const select = button((entry.label || entry.name) + (chosen ? '（已选择）' : ''), async () => {
            const previous = draft[fontKey]
            const choice = entry.original ? { kind: 'default' } : group === 'library' ? { kind: 'imported', id: entry.id } : { kind: 'system', name: entry.name }
            draft[fontKey] = choice
            try {
              const shown = await updatePreview(fontKey)
              if (shown) void api.appearancePreview?.(fontKey === 'font' ? 'zh' : 'en', choice.kind, 'success').catch(() => {})
            } catch (error) {
              void api.appearancePreview?.(fontKey === 'font' ? 'zh' : 'en', choice.kind, 'failure').catch(() => {})
              if (draft[fontKey] === choice) { draft[fontKey] = previous; await updatePreview() }
              throw error
            }
            renderList(); list.querySelector('[aria-pressed="true"]')?.focus()
          })
          select.className = 'appearance-font-choice'
          select.setAttribute('aria-pressed', String(chosen))
          if (group === 'system') select.style.fontFamily = familyCSS(entry.name)
          row.append(select)
          if (entry.id) {
            row.append(button('删除', async () => {
              if (!await ask('删除字体', '确定删除“' + entry.name + '”吗？删除当前字体将恢复原始字体。', true)) return
              await saveQueue.catch(() => {})
              await api.appearanceRemove(entry.id)
              if (previewId === 'preview:' + entry.id) setPreview(null)
              for (const key of ['font', 'fontEnglish']) { if (committed[key]?.kind === 'imported' && committed[key].id === entry.id) committed = { ...committed, [key]: { kind: 'default' } } }
              for (const key of ['font', 'fontEnglish']) { if (draft[key]?.kind === 'imported' && draft[key].id === entry.id) draft[key] = { kind: 'default' } }
              await refreshState(); await updatePreview()
              releaseUnused()
              imported = await api.appearanceList(); renderList(); list.querySelector('button')?.focus()
            }))
          }
          list.append(row)
        }
      }
      search.addEventListener('input', () => { query = search.value; renderList() })
      renderList()
    }
    await render()
  }
  return { start, open }
}
