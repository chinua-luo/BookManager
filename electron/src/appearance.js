const themes = [['default', '默认'], ['warm', '暖米'], ['green', '淡绿'], ['yellow', '淡黄'], ['paper', '纸白'], ['gray', '淡灰'], ['dark', '深色']]
const fallback = { theme: 'default', font: { kind: 'default' } }
const familyCSS = name => JSON.stringify(name) + ', "Segoe UI", Arial, sans-serif'

export function createAppearance({ api, modal, ask, report }) {
  let state = structuredClone(fallback), committed = structuredClone(fallback), ready
  let saveQueue = Promise.resolve(), generation = 0, unavailable = false
  let selectedId = null, previewId = null, previewGeneration = 0, fontLoadQueue = Promise.resolve()
  const pendingChanges = []
  const faces = new Map()
  const root = document.documentElement
  function releaseUnused() {
    for (const [id, entry] of faces) {
      if (id === selectedId || id === previewId) continue
      entry.cancelled = true
      if (entry.face) document.fonts.delete(entry.face)
      faces.delete(id)
    }
  }
  function setPreview(id) { previewGeneration++; previewId = id; releaseUnused(); return previewGeneration }
  async function importedFamily(id) {
    if (faces.has(id)) return faces.get(id).promise
    const entry = { cancelled: false, face: null, promise: null }
    entry.promise = fontLoadQueue.catch(() => {}).then(async () => {
      if (entry.cancelled) return null
      const bytes = await api.appearanceBytes(id)
      if (entry.cancelled) return null
      const array = new Uint8Array(bytes)
      const family = 'BookManagerImported' + id
      const face = new FontFace(family, array.buffer)
      await face.load()
      if (entry.cancelled) return null
      document.fonts.add(face)
      entry.face = face
      return family
    }).catch(error => { if (faces.get(id) === entry) faces.delete(id); if (entry.cancelled) return null; throw error })
    fontLoadQueue = entry.promise
    faces.set(id, entry)
    return entry.promise
  }
  async function apply() {
    const current = ++generation, desired = state
    if (desired.theme === 'default') delete root.dataset.theme
    else root.dataset.theme = desired.theme
    selectedId = desired.font.kind === 'imported' ? desired.font.id : null
    releaseUnused()
    let family = null
    try {
      if (selectedId) family = await importedFamily(selectedId)
      if (desired.font.kind === 'system') {
        const names = await api.systemFonts(false)
        if (names.includes(desired.font.name)) family = desired.font.name
      }
    } catch { /* Missing or corrupt fonts fall back without blocking the library. */ }
    if (current !== generation) return
    unavailable = desired.font.kind !== 'default' && !family
    if (family) root.style.setProperty('--appearance-font', familyCSS(family))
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
        committed = await api.appearanceSave(next)
      } finally {
        pendingChanges.splice(pendingChanges.indexOf(change), 1)
        await refreshState()
      }
    })
    saveQueue = operation
    await operation
  }
  function start() {
    if (!ready) ready = api.appearanceLoad().then(value => { committed = value || structuredClone(fallback); return refreshState() }).catch(() => { committed = structuredClone(fallback); return refreshState() })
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
    let tab = 'theme', group = 'library', query = '', imported = [], system = []
    const content = node('div', 'appearance-settings')
    const tabs = node('div', 'appearance-tabs')
    const panel = node('div', 'appearance-panel')
    content.append(tabs, panel)
    modal('主题', content, { wide: true, onDismiss: () => setPreview(null), buttons: [{ label: '关闭', action: close => close() }] })
    function renderTabs() {
      tabs.replaceChildren()
      for (const [id, label] of [['theme', '主题'], ['font', '字体']]) {
        const control = button(label, async () => { tab = id; await render(); tabs.querySelector('[aria-pressed="true"]')?.focus() })
        control.setAttribute('aria-pressed', String(tab === id)); tabs.append(control)
      }
    }
    async function render() {
      setPreview(null)
      renderTabs(); panel.replaceChildren()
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
      const groups = node('div', 'appearance-tabs')
      for (const [id, label] of [['library', '默认（我的字体库）'], ['system', '系统']]) {
        const control = button(label, async () => { group = id; query = ''; await render(); panel.querySelector('.appearance-tabs [aria-pressed="true"]')?.focus() })
        control.setAttribute('aria-pressed', String(group === id)); groups.append(control)
      }
      const controls = node('div', 'appearance-row')
      const search = node('input'); search.type = 'search'; search.placeholder = '搜索字体'; search.setAttribute('aria-label', '搜索字体'); search.value = query
      controls.append(search)
      if (group === 'library') controls.append(button('导入 TTF / OTF', async () => { const result = await api.appearanceImport(); if (result) { imported = await api.appearanceList(); renderList() } }))
      else controls.append(button('刷新字体', async () => { system = await api.systemFonts(true); renderList() }))
      const list = node('div', 'appearance-list')
      list.setAttribute('aria-label', '字体列表')
      const preview = node('p', 'appearance-example', '书籍与文字 ABC abc 123')
      const reset = button('恢复原始字体', async () => { try { await persist({ font: { kind: 'default' } }) } finally { renderList() } })
      const status = node('p', 'dialog-hint', unavailable ? '所选字体不可用，已使用原始字体。请选择其他字体或刷新系统列表。' : '')
      const layout = node('div', 'appearance-font-layout')
      const left = node('div', 'appearance-font-main')
      const right = node('div', 'appearance-font-preview')
      right.append(node('h3', '', '字体示例'), preview)
      left.append(groups, controls, reset, status, list)
      layout.append(left, right); panel.append(layout)
      imported = await api.appearanceList()
      if (group === 'system') system = await api.systemFonts(false)
      function renderList() {
        status.textContent = unavailable ? '所选字体不可用，已使用原始字体。请选择其他字体或刷新系统列表。' : ''
        list.replaceChildren()
        const entries = group === 'library' ? [{ name: '原始字体', original: true }, ...imported] : system.map(name => ({ name }))
        const matches = entries.filter(entry => entry.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
        if (!matches.length) list.append(node('p', 'dialog-hint', group === 'system' && !system.length ? '系统字体不可用，请刷新或使用原始字体。' : '没有匹配的字体。'))
        for (const entry of matches) {
          const row = node('div', 'appearance-row')
          const chosen = entry.original ? state.font.kind === 'default' : group === 'library' ? state.font.kind === 'imported' && state.font.id === entry.id : state.font.kind === 'system' && state.font.name === entry.name
          const select = button(entry.name + (chosen ? '（当前）' : ''), async () => {
            preview.style.removeProperty('font-family')
            const font = entry.original ? { kind: 'default' } : group === 'library' ? { kind: 'imported', id: entry.id } : { kind: 'system', name: entry.name }
            if (font.kind === 'imported') { const token = setPreview(font.id); const family = await importedFamily(font.id); if (!family || token !== previewGeneration) return }
            try { await persist({ font }) } finally { renderList(); list.querySelector('[aria-pressed="true"]')?.focus() }
          })
          select.className = 'appearance-font-choice'
          select.setAttribute('aria-pressed', String(chosen))
          if (group === 'system') select.style.fontFamily = familyCSS(entry.name)
          row.append(select)
          if (entry.id) {
            row.append(button('预览', async () => { const token = setPreview(entry.id); const family = await importedFamily(entry.id); if (family && token === previewGeneration) preview.style.fontFamily = familyCSS(family) }))
            row.append(button('删除', async () => {
              if (!await ask('删除字体', '确定删除“' + entry.name + '”吗？删除当前字体将恢复原始字体。', true)) return
              await saveQueue.catch(() => {})
              await api.appearanceRemove(entry.id)
              if (previewId === entry.id) setPreview(null)
              if (committed.font.kind === 'imported' && committed.font.id === entry.id) { committed = { ...committed, font: { kind: 'default' } }; await refreshState() }
              releaseUnused()
              imported = await api.appearanceList(); preview.style.removeProperty('font-family'); renderList(); list.querySelector('button')?.focus()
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
