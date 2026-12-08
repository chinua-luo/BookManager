import { viewerLoader } from './viewer-loader.js'
import { createBatchImportView, showIgnoredSources, settleBatchImport } from './batch-import-view.js'
import { createDropFileController } from './drop-file-controller.js'
import { createDjvuPreview, isDjvuExtension } from './djvu-preview.js'
import { bindFileActivation, cancelFilePreview } from './file-activation.js'
import { createPreviewCoordinator } from './preview-coordinator.js'
import { crawlRequestPayload, recursiveEnabled } from './recursive-crawl.mjs'
import { createModalManager } from './modal-manager.js'
import { businessError, notificationFromError, importSummary, crawlSummary } from '../user-errors.mjs'
import { submitNameForm } from './name-validation.js'
import { renderFilename } from './filename-display.js'
import { createImportController, importSummaryText } from './import-controller.js'
import { folderTargets, MAX_IMPORT_TARGETS } from './folder-targets.js'
import { exportSuccessMessage } from './folder-export.js'
import { createRequestSequence } from './request-sequence.js'
import { createPaginationState, LOAD_MORE_THRESHOLD_PX, mergePage, nextPageOffset, PAGE_SIZE, paginationCountText, shouldLoadMore } from './pagination.js'
import { normalizeProgress, PROGRESS_POLL_INTERVAL_MS, progressText, shouldStopPolling } from './import-progress.js'
import { isNavigationKey, nextRowIndex } from './selection.js'
import { createMultiSelection } from './multi-selection.js'
import { dialogKeyAction, focusTrapTarget, isContextMenuKey } from './dialog-keyboard.js'
import { createUndoController } from './undo-controller.js'
import { renderUndo } from './undo-view.js'
import { importErrorLines } from '../import-details.mjs'
import { acceleratorFromKeyboardEvent, shortcutAction } from './shortcut-capture.js'
import { createPreviewResourceManager, waitForLayout } from './preview-lifecycle.js'
import { textPreviewNotice, textPreviewRequest } from './text-preview.js'
import { nextSearchChunk, searchMoreLabel, searchResultUnits } from './search-result-view.js'
import { createAppearance } from './appearance.js'
import './style.css'

const $ = selector => document.querySelector(selector)
const folderTree = $('#folder-tree'); const contentList = $('#content-list')
const contentTitle = $('#content-title'); const contentCount = $('#content-count')
const previewTitle = $('#preview-title'); const preview = $('#preview'); const status = $('#status')
const appMenu = $('#app-menu'); const contextElement = $('#context-menu'); const modalRoot = $('#modal-root')
const openMenuSummary = $('#open-menu-summary')
const undoButton = $('#undo-button')
const undoController = createUndoController({
  api: window.bookManager,
  library: () => libraryId,
  refreshView: () => refresh(),
  changed: state => {
    renderUndo(undoButton, $('#undo-detail'), state)
  },
})
const workspace = $('.workspace'); const workspaceSplitter = $('#workspace-splitter')
const textExtensions = new Set(['.txt', '.md', '.py', '.json', '.xml', '.html', '.htm', '.css', '.js', '.csv', '.log'])
let libraryId = null; let importController = null
let tree = []; let selectedFolderId = null; let selectedItem = null; let contextTarget = null; let shortcuts = {}; let doubleClickDelayMs = 600
const sortModes = new Map()
const expandedFolderIds = new Set()
const folderRequests = createRequestSequence()
const pageRequests = createRequestSequence()
const refreshRequests = createRequestSequence()
const selections = createMultiSelection()
const rowItems = new WeakMap()
const rowFolders = new WeakMap()
let pagination = createPaginationState()
let scrollLoadFrame = 0
let contextReturnFocus = null

function setSidebarWidth(requestedWidth, persist = false) {
  const bounds = workspace.getBoundingClientRect()
  const minSidebar = Math.min(240, Math.max(120, bounds.width - 287))
  const maxSidebar = Math.max(minSidebar, bounds.width - 287)
  const width = Math.round(Math.max(minSidebar, Math.min(maxSidebar, requestedWidth)))
  workspace.style.setProperty('--sidebar-width', `${width}px`)
  workspaceSplitter.setAttribute('aria-valuemin', String(minSidebar))
  workspaceSplitter.setAttribute('aria-valuemax', String(maxSidebar))
  workspaceSplitter.setAttribute('aria-valuenow', String(width))
  if (persist) localStorage.setItem('bookmanager.sidebarWidth', String(width))
}

const savedSidebarWidth = Number(localStorage.getItem('bookmanager.sidebarWidth'))
if (Number.isFinite(savedSidebarWidth) && savedSidebarWidth > 0) requestAnimationFrame(() => setSidebarWidth(savedSidebarWidth))
workspaceSplitter.addEventListener('pointerdown', event => {
  if (event.button !== 0) return
  event.preventDefault(); workspace.classList.add('resizing'); workspaceSplitter.setPointerCapture(event.pointerId)
  const move = pointer => setSidebarWidth(pointer.clientX - workspace.getBoundingClientRect().left)
  const end = pointer => {
    setSidebarWidth(pointer.clientX - workspace.getBoundingClientRect().left, true); workspace.classList.remove('resizing')
    if (workspaceSplitter.hasPointerCapture(pointer.pointerId)) workspaceSplitter.releasePointerCapture(pointer.pointerId)
    workspaceSplitter.removeEventListener('pointermove', move); workspaceSplitter.removeEventListener('pointerup', end); workspaceSplitter.removeEventListener('pointercancel', cancel)
  }
  const cancel = () => { workspace.classList.remove('resizing'); workspaceSplitter.removeEventListener('pointermove', move); workspaceSplitter.removeEventListener('pointerup', end); workspaceSplitter.removeEventListener('pointercancel', cancel) }
  workspaceSplitter.addEventListener('pointermove', move); workspaceSplitter.addEventListener('pointerup', end); workspaceSplitter.addEventListener('pointercancel', cancel)
})
workspaceSplitter.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
  event.preventDefault(); const current = workspaceSplitter.getBoundingClientRect().left - workspace.getBoundingClientRect().left
  setSidebarWidth(current + (event.key === 'ArrowLeft' ? -16 : 16), true)
})
window.addEventListener('resize', () => {
  const current = workspaceSplitter.getBoundingClientRect().left - workspace.getBoundingClientRect().left
  setSidebarWidth(current)
})

const viewerHost = document.createElement('div'); viewerHost.className = 'viewer-host'; preview.append(viewerHost)
viewerHost.hidden = true
let viewer = null
let viewerPromise = null
const viewerOptions = { rendererMode: 'replace', locale: 'zh-CN', theme: 'light', toolbar: false, search: false, fit: 'width', pdf: { defaultNavigationVisible: false, thumbnails: false } }
function ensureViewer() {
  if (viewer) return Promise.resolve(viewer)
  if (!viewerPromise) {
    viewerPromise = viewerLoader.load().then(({ mountViewer, renderers }) => {
      viewer = mountViewer(viewerHost, { options: { ...viewerOptions, renderers } })
      return viewer
    }).catch(issue => { viewerPromise = null; throw issue })
  }
  return viewerPromise
}
const djvuHost = document.createElement('div'); djvuHost.className = 'djvu-viewer-host'; djvuHost.hidden = true; preview.append(djvuHost)
const djvuPreview = createDjvuPreview(djvuHost)
const previewResources = createPreviewResourceManager({
  unloadViewer: reason => {
    try {
      const api = viewer?.getApi?.()
      if (!api?.unload) return Promise.resolve()
      return Promise.resolve(api.unload(reason)).catch(issue => console.warn('释放预览资源失败:', issue))
    } catch (issue) { console.warn('释放预览资源失败:', issue); return Promise.resolve() }
  }
})

function message(value) { status.textContent = value }
const modalManager = createModalManager()
function notice({ title, msg, errorType, level = 'error' }) {
  message(msg)
  if (level === 'fatal') return
  modal(title, element('p', 'dialog-hint', msg), { level, key: errorType, dedup: true, nested: true, buttons: [{ label: '确定', primary: true, action: close => close() }] })
}
function error(errorValue) { console.error(errorValue); notice(notificationFromError(errorValue)); void undoController.refresh().catch(issue => console.error(issue)) }
function element(tag, className = '', text = '') { const node = document.createElement(tag); if (className) node.className = className; node.textContent = String(text); return node }
function size(value) { const units = ['B', 'KB', 'MB', 'GB']; let number = Number(value) || 0; for (const unit of units) { if (number < 1024 || unit === 'GB') return unit === 'B' ? `${number} B` : `${number.toFixed(1)} ${unit}`; number /= 1024 } }
function closeMenus() { appMenu.querySelectorAll('details').forEach(menu => { menu.open = false }) }
function findFolder(id, nodes = tree, parents = []) { for (const folder of nodes) { if (folder.id === id) return { folder, parents }; const found = findFolder(id, folder.children || [], [...parents, folder]); if (found) return found } return null }
function currentSort(id) { const found = findFolder(id); for (const node of [...(found?.parents || []), found?.folder].reverse()) if (node && sortModes.has(node.id)) return sortModes.get(node.id); return '标准' }
function sortedItems(items, folderId) { const series = currentSort(folderId) === '序列'; return [...items].sort((left, right) => { const a = left.nameParts || {}; const b = right.nameParts || {}; if (!series) return (a.mainTitle || left.listName).localeCompare(b.mainTitle || right.listName, 'en', { sensitivity: 'base' }); const ak = [a.seriesAbbr || '', /^\d+$/.test(a.number || '') ? Number(a.number) : Number.MAX_SAFE_INTEGER, a.mainTitle || '']; const bk = [b.seriesAbbr || '', /^\d+$/.test(b.number || '') ? Number(b.number) : Number.MAX_SAFE_INTEGER, b.mainTitle || '']; return ak[0].localeCompare(bk[0]) || ak[1] - bk[1] || ak[2].localeCompare(bk[2]) }) }

function setPreviewTitle(title, spaced = false) {
  previewTitle.replaceChildren()
  const track = document.createElement('span'); track.className = 'preview-title-track'; renderFilename(track, title, spaced)
  previewTitle.append(track)
  requestAnimationFrame(() => {
    if (track.scrollWidth <= previewTitle.clientWidth) return
    renderFilename(track, `${title}     ${title}`, spaced)
    requestAnimationFrame(() => {
      track.style.setProperty('--marquee-shift', `${Math.ceil(track.scrollWidth / 2)}px`)
      track.style.setProperty('--marquee-duration', `${Math.max(10, title.length * 0.28)}s`)
      track.classList.add('marquee')
    })
  })
}
function clearPreview() { previewResources.release(); viewerHost.hidden = true; djvuHost.hidden = true; [...preview.children].forEach(node => { if (node !== viewerHost && node !== djvuHost) node.remove() }) }
function showPreviewNode(node) { clearPreview(); previewResources.begin('html'); preview.append(node) }
function showViewerHost() { clearPreview(); previewResources.begin('viewer'); viewerHost.hidden = false }
function showDjvuHost() { clearPreview(); previewResources.begin('djvu'); djvuHost.hidden = false }

function waitForViewerLayout(isCurrent) {
  return waitForLayout({ isCurrent, measure: () => viewerHost.getBoundingClientRect(), timeoutMs: 5000 })
}

const previewCoordinator = createPreviewCoordinator({
  keyOf: item => `${item.documentId}:${String(item.extension).toLowerCase()}`,
  load: async (item, isCurrent) => {
    const extension = item.extension.toLowerCase()
    if (textExtensions.has(extension)) {
      const controller = previewResources.beginText()
      const request = textPreviewRequest(item.size)
      let content
      try {
        const url = await window.bookManager.documentUrl(item.documentId)
        const response = await fetch(url, { signal: controller.signal, ...request.init })
        if (!response.ok) throw new Error('预览失败')
        content = await response.text()
      } finally { previewResources.settleText(controller) }
      if (!isCurrent()) return
      const textPreview = document.createElement('pre'); textPreview.className = 'text-preview'; textPreview.textContent = content
      const notice = textPreviewNotice(request.range)
      if (!notice) { showPreviewNode(textPreview); return }
      const shell = document.createElement('div'); shell.className = 'text-preview-shell'
      shell.append(textPreview, element('p', 'preview-truncated', notice)); showPreviewNode(shell)
      return
    }
    if (isDjvuExtension(extension)) {
      showDjvuHost()
      const url = await window.bookManager.documentUrl(item.documentId)
      if (isCurrent()) await djvuPreview.load(url, item.displayName)
      return
    }
    showViewerHost()
    const layoutReady = await waitForViewerLayout(isCurrent)
    if (!isCurrent()) return
    if (!layoutReady) throw new Error('预览区域未能在限定时间内就绪')
    const url = await window.bookManager.documentUrl(item.documentId)
    if (!isCurrent()) return
    const activeViewer = await ensureViewer()
    if (!isCurrent()) return
    await previewResources.settle()
    await activeViewer.load({ url, filename: item.displayName, size: item.size })
    if (isCurrent() && viewerHost.getBoundingClientRect().width > 0) {
      await activeViewer.fitToView({ mode: 'width', resize: 'until-interaction' })
    }
  }
})

function folderSummary(payload) { previewCoordinator.invalidate(); setPreviewTitle(payload.folder.name); const section = element('section', 'folder-summary'); const details = document.createElement('dl'); for (const [label, value] of [['子文件夹', payload.stats.folderCount], ['内部文件', payload.stats.itemCount], ['底层唯一文件', payload.stats.uniqueDocumentCount], ['占用空间', size(payload.stats.uniqueSize)]]) details.append(element('dt', '', label), element('dd', '', value)); section.append(element('h2', '', '文件夹信息'), details); showPreviewNode(section) }

function modal(title, content, options = {}) {
  modalRoot.hidden = false
  const cover = document.createElement('div'); cover.className = `modal-backdrop${options.nested ? ' nested' : ''}`
  const panel = document.createElement('section'); panel.className = `modal${options.wide ? ' wide' : ''}${options.level ? ` modal-${options.level}` : ''}`
  const header = document.createElement('header'); header.textContent = title
  const body = document.createElement('div'); body.className = 'modal-body'; body.append(content)
  const footer = document.createElement('footer'); footer.className = 'modal-footer'
  if (options.footerLeft) footer.append(options.footerLeft)
  let release = () => {}
  const close = () => { if (!options.canDismiss || options.canDismiss()) release() }
  panel.setAttribute('role', options.level === 'error' || options.level === 'warning' ? 'alertdialog' : 'dialog')
  panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', title)
  let busy = false
  for (const item of options.buttons || []) { const button = document.createElement('button'); button.type = 'button'; button.className = `dialog-button${item.primary ? ' primary' : ''}${item.danger ? ' danger' : ''}`; button.textContent = item.label; button.addEventListener('click', async () => {
    if (busy) return
    busy = true
    const controls = [...footer.querySelectorAll('button')]; controls.forEach(control => { control.disabled = true })
    try { await item.action(close) } catch (issue) { error(issue) }
    finally { busy = false; controls.forEach(control => { control.disabled = false }) }
  }); footer.append(button) }
  const primary = footer.querySelector('.primary')
  const onKeyDown = event => {
    if (cover.hidden || event.defaultPrevented) return
    const action = dialogKeyAction({ key: event.key, target: event.target, isComposing: event.isComposing, shiftKey: event.shiftKey, busy })
    if (!action) return
    if (action === 'submit') { event.preventDefault(); primary?.click(); return }
    if (action === 'close') { event.preventDefault(); close(); return }
    const controls = [...panel.querySelectorAll('input,button,textarea,select,[tabindex]')].filter(control => !control.disabled && control.tabIndex !== -1)
    const next = focusTrapTarget(controls.length, controls.indexOf(document.activeElement), event.shiftKey)
    if (next >= 0) { event.preventDefault(); controls[next]?.focus() }
  }
  document.addEventListener('keydown', onKeyDown, true)
  header.addEventListener('pointerdown', event => {
    if (event.button !== 0) return
    const bounds = panel.getBoundingClientRect(); const startX = event.clientX; const startY = event.clientY; const originX = bounds.left; const originY = bounds.top
    panel.style.position = 'fixed'; panel.style.left = `${originX}px`; panel.style.top = `${originY}px`; panel.classList.add('dragging'); header.setPointerCapture(event.pointerId)
    const move = pointer => { const maxX = Math.max(8, window.innerWidth - panel.offsetWidth - 8); const maxY = Math.max(8, window.innerHeight - panel.offsetHeight - 8); panel.style.left = `${Math.max(8, Math.min(maxX, originX + pointer.clientX - startX))}px`; panel.style.top = `${Math.max(8, Math.min(maxY, originY + pointer.clientY - startY))}px` }
    const end = () => { panel.classList.remove('dragging'); header.removeEventListener('pointermove', move); header.removeEventListener('pointerup', end); header.removeEventListener('pointercancel', end) }
    header.addEventListener('pointermove', move); header.addEventListener('pointerup', end); header.addEventListener('pointercancel', end)
  })
  cover.addEventListener('mousedown', event => { if (event.target === cover && !busy) close() })
  panel.append(header, body, footer); cover.append(panel); cover.hidden = true; modalRoot.append(cover)
  const previousFocus = document.activeElement
  release = modalManager.show({
    allowChild: !options.level && !options.key,
    show: () => { modalRoot.hidden = false; cover.hidden = false; cover.inert = false; (panel.querySelector('input,button,textarea,select') || panel).focus() },
    hide: () => { cover.hidden = true; cover.inert = true },
    dismiss: () => { document.removeEventListener('keydown', onKeyDown, true); cover.remove(); modalRoot.hidden = ![...modalRoot.children].some(child => !child.hidden); options.onDismiss?.(); if (previousFocus?.isConnected) previousFocus.focus() }
  }, { key: options.key, dedup: options.dedup, nested: options.nested })
  return { close, panel, body, cover }
}
function ask(title, text, danger = false) { return new Promise(resolve => modal(title, element('p', 'dialog-hint', text), { key: `confirm:${title}:${text}`, nested: true, onDismiss: () => resolve(false), buttons: [{ label: '取消', action: close => { resolve(false); close() } }, { label: '确认', primary: !danger, danger, action: close => { resolve(true); close() } }] })) }
function promptValue(title, label, initial = '', allowEmpty = false) { return new Promise(resolve => { const form = document.createElement('form'); form.className = 'form-stack'; const field = document.createElement('label'); field.textContent = label; const input = document.createElement('input'); input.value = initial; field.append(input); form.append(field); const dialog = modal(title, form, { onDismiss: () => resolve(null), buttons: [{ label: '取消', action: close => { close(); resolve(null) } }, { label: '确定', primary: true, action: close => { const value = input.value.trim(); resolve(value || (allowEmpty ? '' : null)); close() } }] }); form.addEventListener('submit', event => { event.preventDefault(); dialog.panel.querySelector('.primary').click() }); input.focus() }) }
function tagValues(input) { return input.value.split(',').map(value => value.trim()).filter(Boolean) }
async function openTagPicker(input) {
  const result = await window.bookManager.get('/api/tags'); const selected = new Map(tagValues(input).map(value => [value.toLocaleLowerCase(), value]))
  const content = document.createElement('div'); content.className = 'form-stack'; const hint = document.createElement('p'); hint.className = 'dialog-hint'; hint.textContent = '点击标签可选择或取消；也可以直接在命名窗口输入标签。'; const selectedPills = document.createElement('div'); selectedPills.className = 'tag-pills'; const newTag = document.createElement('input'); newTag.placeholder = '输入新标签'; const addTag = document.createElement('button'); addTag.type = 'button'; addTag.className = 'dialog-button'; addTag.textContent = '添加标签'; const newTagRow = document.createElement('div'); newTagRow.className = 'tag-input-row'; newTagRow.append(newTag, addTag); content.append(hint, selectedPills, newTagRow)
  const refreshSelected = () => { selectedPills.replaceChildren(); if (!selected.size) { selectedPills.textContent = '尚未选择标签。'; return } for (const [key, value] of selected) { const button = document.createElement('button'); button.type = 'button'; button.className = 'selected'; button.textContent = value; button.addEventListener('click', () => { selected.delete(key); refreshSelected() }); selectedPills.append(button) } }
  const addTypedTag = () => { const value = newTag.value.trim(); if (!value) return; selected.set(value.toLocaleLowerCase(), value); newTag.value = ''; refreshSelected() }; addTag.addEventListener('click', addTypedTag); newTag.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); addTypedTag() } }); refreshSelected()
  for (const [label, values] of [['常用标签', result.common || []], ['一般标签', result.general || []]]) {
    const section = document.createElement('section'); section.className = 'tag-picker-section'; const heading = document.createElement('h3'); heading.textContent = label; const pills = document.createElement('div'); pills.className = 'tag-pills'
    if (!values.length) pills.textContent = '没有标签。'
    values.forEach(entry => { const button = document.createElement('button'); button.type = 'button'; button.textContent = `${entry.name} (${entry.count})`; const refresh = () => button.classList.toggle('selected', selected.has(entry.name.toLocaleLowerCase())); refresh(); button.addEventListener('click', () => { const key = entry.name.toLocaleLowerCase(); if (selected.has(key)) selected.delete(key); else selected.set(key, entry.name); refresh(); refreshSelected() }); pills.append(button) }); section.append(heading, pills); content.append(section)
  }
  modal('选择标签', content, { nested: true, buttons: [{ label: '取消', action: close => close() }, { label: '确定', primary: true, action: close => { input.value = [...selected.values()].join(', '); input.dispatchEvent(new Event('input', { bubbles: true })); close() } }] })
}

function closeContext() { contextTarget = null; contextElement.hidden = true; contextElement.replaceChildren(); const returnFocus = contextReturnFocus; contextReturnFocus = null; if (returnFocus?.isConnected) returnFocus.focus() }
function editableControl(target) { return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement }
const inputHistory = new WeakMap()
function rememberInput(input) {
  const history = inputHistory.get(input) || { values: [], index: -1 }
  if (history.values[history.index] !== input.value) {
    history.values.splice(history.index + 1)
    history.values.push(input.value)
    if (history.values.length > 80) history.values.shift()
    history.index = history.values.length - 1
  }
  inputHistory.set(input, history)
}
function restoreInputHistory(input, direction) {
  const history = inputHistory.get(input); if (!history) return
  const next = Math.max(0, Math.min(history.values.length - 1, history.index + direction)); if (next === history.index) return
  history.index = next; input.value = history.values[next]; input.setSelectionRange(input.value.length, input.value.length); input.dispatchEvent(new Event('input', { bubbles: true }))
}
document.addEventListener('focusin', event => { if (editableControl(event.target)) rememberInput(event.target) }, true)
document.addEventListener('input', event => { if (editableControl(event.target)) rememberInput(event.target) }, true)
document.addEventListener('keydown', event => {
  if (!(event.metaKey || event.ctrlKey) || !editableControl(event.target)) return
  const key = event.key.toLowerCase(); if (!['c', 'x', 'v', 'z', 'a'].includes(key)) return
  const input = event.target; const start = input.selectionStart ?? 0; const end = input.selectionEnd ?? start
  if ((key === 'x' || key === 'v') && input.readOnly) return
  event.preventDefault(); event.stopPropagation()
  if (key === 'a') { input.select(); return }
  if (key === 'z') { restoreInputHistory(input, event.shiftKey ? 1 : -1); return }
  if (key === 'c') { void window.bookManager.clipboardWriteText(input.value.slice(start, end)); return }
  if (key === 'x') { void window.bookManager.clipboardWriteText(input.value.slice(start, end)); input.setRangeText('', start, end, 'start'); input.dispatchEvent(new Event('input', { bubbles: true })); return }
  window.bookManager.clipboardReadText().then(text => { input.setRangeText(text, start, end, 'end'); input.dispatchEvent(new Event('input', { bubbles: true })) }).catch(error)
}, true)
function contextButton(label, action, parent = contextElement) { const button = document.createElement('button'); button.type = 'button'; button.textContent = label; button.dataset.action = action; button.setAttribute('role', 'menuitem'); parent.append(button); return button }
function showContext(target, clientX, clientY, focusFirst = false) {
  contextTarget = target; contextElement.replaceChildren(); contextElement.setAttribute('role', 'menu'); contextElement.setAttribute('aria-label', target.kind === 'folder' ? '文件夹操作' : '文件操作')
  if (target.kind === 'batch') {
    contextElement.setAttribute('aria-label', '批量操作')
    contextButton('移动选中的 ' + target.objects.length + ' 项…', 'batch-move')
    if (target.objects.every(object => object.kind === 'file')) contextButton('镜像到文件夹…', 'batch-mirror')
    contextButton('删除选中的 ' + target.objects.length + ' 项…', 'batch-delete')
  } else if (target.kind === 'folder') {
    contextButton('打开文件夹', 'folder-open'); contextButton('新建子文件夹', 'folder-create'); contextButton('重命名文件夹', 'folder-rename'); contextButton('移动', 'folder-move'); contextButton('导出文件夹…', 'folder-export')
    const sortButton = contextButton('排序方式', '')
    const sortMenu = document.createElement('div'); sortMenu.className = 'context-submenu'; sortMenu.hidden = true; sortMenu.style.top = '154px'; sortMenu.setAttribute('role', 'menu')
    contextButton(currentSort(target.folder.id) === '标准' ? '标准（当前）' : '标准', 'sort-standard', sortMenu)
    contextButton(currentSort(target.folder.id) === '序列' ? '序列（当前）' : '序列', 'sort-series', sortMenu)
    sortButton.setAttribute('aria-haspopup', 'menu'); sortButton.setAttribute('aria-expanded', 'false')
    sortButton.addEventListener('click', event => { event.stopPropagation(); sortMenu.hidden = !sortMenu.hidden; sortButton.setAttribute('aria-expanded', String(!sortMenu.hidden)) })
    contextElement.append(sortMenu); contextButton('删除文件夹', 'folder-delete')
  } else {
    contextButton('用系统默认方式打开', 'file-open'); contextButton('打开底层位置', 'file-location'); contextButton('复制文件名', 'file-copy'); contextButton('删除', 'file-delete'); contextButton('删除底层文件', 'file-delete-underlying'); contextButton('重命名', 'file-rename'); contextButton('移动', 'file-move'); contextButton('镜像到文件夹', 'file-mirror'); contextButton('替换底层文件', 'file-replace')
  }
  contextElement.style.left = `${Math.min(clientX, window.innerWidth - 210)}px`; contextElement.style.top = `${Math.min(clientY, window.innerHeight - 340)}px`; contextElement.hidden = false
  if (focusFirst) contextElement.querySelector('button')?.focus()
}
function contextSelection(target, row) {
  const scope = contentList.contains(row) ? 'content' : folderTree.contains(row) ? 'tree' : null
  const object = row && selectionObject(row)
  if (!scope || !object) return target
  const wasSelected = selections.has(scope, object)
  const objects = selections.context(scope, object)
  if (!wasSelected && scope === 'content') setSelectedItem(rowItems.get(row) || null)
  renderSelections()
  return objects.length > 1 ? { kind: 'batch', objects, scope } : target
}
function openContext(event, target) { event.preventDefault(); contextReturnFocus = null; showContext(contextSelection(target, event.currentTarget?.closest?.('button') || event.target.closest?.('button')), event.clientX, event.clientY) }
function contextRowTarget(row) { return rowItems.get(row) ? { kind: 'file', item: rowItems.get(row) } : rowFolders.get(row) ? { kind: 'folder', folder: rowFolders.get(row) } : null }
function openContextForRow(row) {
  if (!row) return false
  const target = contextRowTarget(row); if (!target) return false
  const bounds = row.getBoundingClientRect()
  contextReturnFocus = row
  showContext(contextSelection(target, row), Math.round(bounds.right - 8), Math.round(bounds.top + 8), true)
  return true
}

async function chooseFolder(title, excludedId = null) {
  return new Promise(resolve => {
    let shown = tree[0]; let picked = null; const content = document.createElement('div')
    function render() {
      content.replaceChildren(); const found = findFolder(shown.id); const crumbs = document.createElement('div'); crumbs.className = 'breadcrumb'
      for (const node of [...(found?.parents || []), shown]) { const button = document.createElement('button'); button.type = 'button'; button.textContent = node.name; button.addEventListener('dblclick', () => { shown = node; picked = null; render() }); crumbs.append(button) }
      const hint = document.createElement('p'); hint.className = 'dialog-hint'; hint.textContent = '单击选择目标文件夹；双击文件夹进入其子文件夹。'; const list = document.createElement('div'); list.className = 'choice-list'
      const add = folder => { if (folder.id === excludedId) return; const button = document.createElement('button'); button.type = 'button'; button.textContent = folder.id === shown.id ? `选择当前文件夹：${folder.name}` : folder.name; if (folder.id === picked) button.classList.add('selected'); button.addEventListener('click', () => { picked = folder.id; render() }); button.addEventListener('dblclick', () => { shown = folder; picked = null; render() }); list.append(button) }
      add(shown); (shown.children || []).forEach(add); content.append(crumbs, hint, list)
    }
    render(); modal(title, content, { onDismiss: () => resolve(null), buttons: [{ label: '取消', action: close => { close(); resolve(null) } }, { label: '确认', primary: true, action: close => { if (!picked) { notice({ title: '请检查输入', msg: '请先选择目标文件夹。', errorType: 'folder_required' }); return } resolve(picked); close() } }] })
  })
}

async function readImportTree(expectedLibrary = libraryId) {
  const data = await window.bookManager.tree()
  if (data.libraryId !== expectedLibrary) throw businessError({ error_type: 'library_changed', msg: '当前书库已变化，请切回原书库确认导入结果。', level: 'error' })
  tree = data.folders
}

function chooseImportFolders(initialIds) {
  return new Promise(resolve => {
    const selected = new Set(initialIds)
    const content = element('div', 'form-stack')
    const count = element('p', 'dialog-hint')
    const list = element('div', 'choice-list import-folder-choices')
    count.textContent = `已选 ${selected.size} 个文件夹（最多 ${MAX_IMPORT_TARGETS} 个）；父文件夹仅代表自身。`
    for (const target of folderTargets(tree)) {
      const row = element('label', 'import-folder-choice'); row.title = target.path
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = selected.has(target.id)
      checkbox.setAttribute('aria-label', target.path)
      checkbox.addEventListener('change', () => {
        if (checkbox.checked && selected.size >= MAX_IMPORT_TARGETS) { checkbox.checked = false; notice({ title: '目标数量过多', msg: `一次最多选择 ${MAX_IMPORT_TARGETS} 个文件夹。`, errorType: 'invalid_targets' }); return }
        if (checkbox.checked) selected.add(target.id); else selected.delete(target.id)
        count.textContent = `已选 ${selected.size} 个文件夹（最多 ${MAX_IMPORT_TARGETS} 个）；父文件夹仅代表自身。`
      })
      row.append(checkbox, element('span', '', target.path)); list.append(row)
    }
    content.append(count, list)
    modal('选择存放文件夹', content, { nested: true, wide: true, onDismiss: () => resolve(null), buttons: [
      { label: '取消', action: close => { resolve(null); close() } },
      { label: '确认选择', primary: true, action: close => { if (!selected.size) { notice({ title: '请选择存放文件夹', msg: '请至少选择一个存放文件夹。', errorType: 'invalid_targets' }); return }; resolve([...selected]); close() } }
    ] })
  })
}

function nameDisplay(parts) { const chineseNumber = value => { let n = Number(value); if (!Number.isInteger(n) || n < 1 || n > 9999) return value; const digits = '零一二三四五六七八九'; let result = ''; let zero = false; for (const [unit, label] of [[1000, '千'], [100, '百'], [10, '十']]) { const digit = Math.floor(n / unit); n %= unit; if (digit) { if (zero) result += '零'; if (!(unit === 10 && digit === 1 && !result)) result += digits[digit]; result += label; zero = false } else if (result && n) zero = true } if (n) result += (zero ? '零' : '') + digits[n]; return result }; const series = `${parts.seriesAbbr || ''}${parts.number || ''}`; const first = [series, parts.mainTitle].filter(Boolean).join(' '); const edition = !/^1$/.test(parts.edition || '1') ? (parts.editionLanguage === '中文' ? `第${chineseNumber(parts.edition)}版` : `${parts.edition}${[11, 12, 13].includes(Number(parts.edition) % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[Number(parts.edition) % 10] || 'th')} Edition`) : ''; const prefix = [first, parts.subtitle, edition].filter(Boolean).join(parts.editionLanguage === '中文' ? '•' : ' - '); return `${prefix}${parts.authors ? `${prefix ? ' _ ' : ''}${parts.authors}` : ''}${parts.extension || ''}` }
function titleCase(value) { return value.replace(/\b([A-Za-z])([A-Za-z']*)\b/g, (_whole, first, rest) => `${first.toUpperCase()}${rest.toLowerCase()}`) }
async function nameDialog(title, item = null, sourcePath = null, options = {}) {
  const candidate = options.initial?.nameParts || (options.dropItem ? (await window.bookManager.dropCandidate(options.dropItem.batchId, options.dropItem.itemId)).nameParts : sourcePath ? (await window.bookManager.post('/api/name-candidate', { path: sourcePath })).nameParts : (item?.nameParts || {}))
  return new Promise(resolve => {
    const form = document.createElement('form'); form.className = 'form-grid name-form'; const controls = {}; const fieldErrors = {}; const keys = [['系列缩写', 'seriesAbbr'], ['编号', 'number'], ['主标题名', 'mainTitle'], ['副标题名', 'subtitle'], ['版本号', 'edition'], ['作者信息', 'authors'], ['扩展名', 'extension']]
    const importMode = options.importMode === true
    let targetIds = options.initial?.folderIds || options.initialFolderIds || (importMode && selectedFolderId ? [selectedFolderId] : [])
    let dialog = null; let allowDismiss = false; let importSubmitting = false; let dialogOpen = true
    const importIssue = element('p', 'import-status dialog-hint span-2'); importIssue.setAttribute('role', 'alert')
    const targets = element('section', 'import-targets span-2')
    const targetList = element('div', 'import-target-list')
    const targetHeading = element('strong')
    const choose = element('button', 'dialog-button', '选择文件夹'); choose.type = 'button'
    function renderTargets() {
      targetHeading.textContent = `存放文件夹 · 已选 ${targetIds.length} 个`
      targetList.replaceChildren()
      for (const target of folderTargets(tree, targetIds)) {
        const row = element('div', `import-target-row${target.missing ? ' missing-target' : ''}`)
        const remove = element('button', 'dialog-button', '移除'); remove.type = 'button'; remove.disabled = importSubmitting || !!options.controller?.pending
        remove.addEventListener('click', () => { targetIds = targetIds.filter(id => id !== target.id); renderTargets() })
        row.append(element('span', '', target.path), remove); targetList.append(row)
      }
      if (!targetIds.length) targetList.append(element('p', 'name-field-error', '请至少选择一个存放文件夹。'))
      updateImportButton()
    }
    function updateImportButton() {
      if (!importMode || !dialog) return
      dialog.panel.querySelector('.primary').textContent = options.controller.pending ? '确认结果 / 重试原请求' : `导入到 ${targetIds.length} 个文件夹`
    }
    function lockImport(locked) {
      if (!importMode) return
      form.querySelectorAll('input,textarea,select,button').forEach(input => { input.disabled = locked })
      updateImportButton()
    }
    choose.addEventListener('click', async () => {
      try { await readImportTree(); const chosen = await chooseImportFolders(targetIds); if (chosen !== null) targetIds = chosen; renderTargets() }
      catch (issue) { importIssue.classList.add('name-field-error'); importIssue.textContent = notificationFromError(issue).msg }
    })
    if (importMode) {
      const header = element('div', 'import-target-header'); header.append(targetHeading, choose)
      targets.append(header, targetList, element('p', 'dialog-hint', '已有镜像保留原信息；本次填写内容仅用于新建镜像。'))
      form.append(targets, importIssue); renderTargets()
    }
    if (sourcePath) { const paste = document.createElement('label'); paste.className = 'span-2'; paste.textContent = '复制文本识别名称字符段'; const textarea = document.createElement('textarea'); textarea.rows = 2; const apply = document.createElement('button'); apply.type = 'button'; apply.className = 'dialog-button'; apply.textContent = '应用文本'; apply.addEventListener('click', async () => { const value = textarea.value.trim(); if (!value) { notice({ title: '请检查输入', msg: '请先粘贴名称文本。', errorType: 'name_text_required' }); return } try { const result = await window.bookManager.post('/api/name-parse', { text: value }); const includesExtension = /\.[A-Za-z0-9]{1,10}\s*$/.test(value); keys.forEach(([, key]) => { if (key !== 'extension' || includesExtension) controls[key].value = result.nameParts[key] || '' }); languageSelect.value = result.nameParts.editionLanguage || languageSelect.value; refreshPreview() } catch (issue) { error(issue) } }); paste.append(textarea, apply); form.append(paste) }
    const metadata = document.createElement('p'); metadata.className = 'dialog-hint span-2'; metadata.setAttribute('role', 'status'); metadata.setAttribute('aria-live', 'polite'); const metadataCandidates = element('section', 'metadata-candidates span-2'); metadataCandidates.hidden = true; form.append(metadata, metadataCandidates)
    for (const [label, key] of keys) { const field = document.createElement('label'); field.textContent = label; const input = document.createElement('input'); input.value = candidate[key] || (key === 'edition' ? '1' : ''); input.addEventListener('input', () => { input.removeAttribute('aria-invalid'); fieldErrors[key].textContent = ''; refreshPreview() }); const hint = element('small', 'name-field-error', ''); hint.id = `name-error-${key}`; hint.setAttribute('role', 'alert'); input.setAttribute('aria-describedby', hint.id); fieldErrors[key] = hint; field.append(input, hint); form.append(field); controls[key] = input }
    const language = document.createElement('label'); language.textContent = '版本语言'; const languageSelect = document.createElement('select'); languageSelect.className = 'dialog-select'; languageSelect.append(new Option('英文'), new Option('中文')); languageSelect.value = candidate.editionLanguage || '英文'; languageSelect.addEventListener('change', refreshPreview); language.append(languageSelect); form.append(language)
    const caseOption = document.createElement('label'); caseOption.textContent = '主、副标题格式'; const caseSelect = document.createElement('select'); caseSelect.className = 'dialog-select'; caseSelect.append(new Option('原样'), new Option('驼峰化')); caseOption.append(caseSelect); form.append(caseOption)
    const note = document.createElement('label'); note.className = 'span-2'; note.textContent = '备注（不加入文件名）'; const noteInput = document.createElement('input'); noteInput.value = options.initial?.note ?? item?.note ?? ''; note.append(noteInput); form.append(note)
    const tags = document.createElement('label'); tags.className = 'span-2'; tags.textContent = '标签（以逗号分隔，不加入文件名）'; const tagRow = document.createElement('div'); tagRow.className = 'tag-input-row'; const tagsInput = document.createElement('input'); tagsInput.value = (options.initial?.tags || item?.tags || []).join(', '); const selectTags = document.createElement('button'); selectTags.type = 'button'; selectTags.className = 'dialog-button'; selectTags.textContent = '选择标签'; selectTags.addEventListener('click', () => openTagPicker(tagsInput).catch(error)); tagRow.append(tagsInput, selectTags); tags.append(tagRow); form.append(tags)
    const previewName = document.createElement('div'); previewName.className = 'name-preview span-2'; form.append(previewName)
    function data() { const values = {}; keys.forEach(([, key]) => { values[key] = controls[key].value.trim() }); if (caseSelect.value === '驼峰化') { values.mainTitle = titleCase(values.mainTitle); values.subtitle = titleCase(values.subtitle) }; values.editionLanguage = languageSelect.value; return values }
    function refreshPreview() { const values = data(); renderFilename(previewName, nameDisplay(values) || '待补全：文件名整体不能为空', values.editionLanguage === '中文') }
    refreshPreview()
    if (sourcePath && !options.initial) {
      metadata.textContent = '正在后台分析文件元数据…'
      const request = options.dropItem ? window.bookManager.dropMetadata(options.dropItem.batchId, options.dropItem.itemId) : window.bookManager.post('/api/name-metadata', { path: sourcePath })
      request.then(result => {
        if (!dialogOpen) return
        metadata.textContent = result.message || (result.extracted ? '已生成内容分析候选。' : '未提取到可用元数据，请手动填写名称信息。')
        if (!result.extracted || !result.nameParts || typeof result.nameParts !== 'object') return
        const entries = keys.filter(([, key]) => key !== 'extension' && typeof result.nameParts[key] === 'string' && result.nameParts[key].trim())
        if (!entries.length) return
        metadataCandidates.replaceChildren(element('strong', '', '内容分析候选'), element('p', 'dialog-hint', '候选可能包含文件名回退值；不会自动修改表单。点击“应用”仅替换对应字段，请核对后导入。'))
        for (const [label, key] of entries) {
          const value = result.nameParts[key].trim()
          const row = element('div', 'metadata-candidate-row')
          const text = element('span', 'metadata-candidate-value', label + '：' + value)
          const apply = element('button', 'dialog-button', '应用'); apply.type = 'button'
          apply.disabled = importSubmitting || !!options.controller?.pending
          apply.setAttribute('aria-label', '应用' + label + '候选：' + value)
          apply.addEventListener('click', () => {
            if (!dialogOpen || importSubmitting || options.controller?.pending) return
            controls[key].value = value
            controls[key].removeAttribute('aria-invalid'); fieldErrors[key].textContent = ''
            refreshPreview()
          })
          row.append(text, apply); metadataCandidates.append(row)
        }
        metadataCandidates.hidden = false
      }).catch(value => { if (!dialogOpen) return; console.error(value); metadata.textContent = '未能分析文件内容，可手动填写名称信息。' })
    }
    function readValues() {
      const values = { nameParts: data(), note: noteInput.value.trim(), tags: tagsInput.value.split(',').map(value => value.trim()).filter(Boolean) }
      if (importMode) { values.path = sourcePath; values.folderIds = [...targetIds] }
      return values
    }
    async function acceptImport(values, close) {
      await readImportTree(options.controller.libraryId)
      const result = await options.controller.run(values)
      resolve({ importResult: result }); close()
    }
    async function submit(close) {
      if (!importMode) return submitNameForm({ read: readValues, validate: nameParts => window.bookManager.post('/api/name-validate', { nameParts }), controls, errors: fieldErrors, accept: values => { resolve(values); close() } })
      importIssue.classList.remove('name-field-error')
      importIssue.textContent = options.controller.pending ? '正在确认上次导入结果…' : '正在导入，请稍候…'
      let focusTargets = false
      importSubmitting = true
      lockImport(true)
      try {
        if (options.controller.pending) { await acceptImport(options.controller.pending.payload, close); return }
        await readImportTree(); renderTargets()
        const targets = folderTargets(tree, targetIds)
        if (!targetIds.length || targetIds.length > MAX_IMPORT_TARGETS || targets.some(target => target.missing)) {
          importIssue.classList.add('name-field-error')
          importIssue.textContent = targets.some(target => target.missing) ? '目标文件夹已失效，请移除或重新选择。' : `请选择 1 至 ${MAX_IMPORT_TARGETS} 个存放文件夹。`
          focusTargets = true; return
        }
        await submitNameForm({ read: readValues, validate: nameParts => window.bookManager.post('/api/name-validate', { nameParts }), controls, errors: fieldErrors, accept: values => acceptImport(values, close) })
        if (form.isConnected) importIssue.textContent = ''
      } catch (issue) {
        console.error(issue)
        importIssue.classList.add('name-field-error')
        const info = notificationFromError(issue); importIssue.textContent = info.msg + (info.errorType === 'import_failed' && options.controller.lastRequestId ? ` 请求标识：${options.controller.lastRequestId}` : '')
        if (info.errorType === 'target_missing') { try { await readImportTree(); renderTargets() } catch { /* Keep the original reason. */ } }
      } finally {
        importSubmitting = false; lockImport(!!options.controller.pending)
        if (!options.controller.pending) {
          const invalid = Object.values(controls).find(input => input.getAttribute('aria-invalid') === 'true')
          if (invalid) invalid.focus(); else if (focusTargets) choose.focus()
        }
      }
    }
    dialog = modal(title, form, { wide: true, canDismiss: () => !importMode || !options.controller.pending || allowDismiss, onDismiss: () => { dialogOpen = false; resolve(null) }, buttons: [
      { label: '取消', action: async close => { if (importMode && options.controller.pending) { if (!(await ask('关闭导入窗口', options.dropItem ? '导入结果尚未确认，关闭窗口不会取消后台导入。请检查书库结果后再操作。' : '导入结果尚未确认，关闭窗口不会取消后台导入。下次点击“导入文件”可继续确认。'))) return; allowDismiss = true }; resolve(null); close() } },
      { label: importMode ? `导入到 ${targetIds.length} 个文件夹` : '确定', primary: true, action: submit }
    ] })
    if (importMode) lockImport(!!options.controller.pending)
    form.addEventListener('submit', event => { event.preventDefault(); dialog.panel.querySelector('.primary').click() })
  })
}

async function showItem(item) {
  setSelectedItem(item); setPreviewTitle(item.displayName, item.nameParts?.editionLanguage === '中文')
  try { await previewCoordinator.show(item) } catch (issue) { console.error(issue); previewCoordinator.invalidate(); previewError(item) }
}
function selectionObject(row) {
  const item = rowItems.get(row); const folder = rowFolders.get(row)
  return item ? { kind: 'file', id: item.id } : folder ? { kind: 'folder', id: folder.id } : null
}
function renderSelections() {
  for (const [scope, container] of [['content', contentList], ['tree', folderTree]]) {
    container.querySelectorAll('button').forEach(row => {
      const object = selectionObject(row); if (!object) return
      const selected = selections.has(scope, object)
      row.classList.toggle('multi-selected', selected)
      row.setAttribute('aria-pressed', String(selected))
      if (scope === 'content') row.classList.toggle('selected', selected)
    })
    const count = selections.values(scope).length
    $(scope === 'content' ? '#content-selection-count' : '#tree-selection-count').textContent = count > 1 ? '已选 ' + count + ' 项' : ''
  }
}
function clearContentSelection() { selections.clear('content'); renderSelections() }
function markContentSelection(button, event = null) {
  if (event?.shiftKey) cancelFilePreview()
  const object = selectionObject(button); if (!object) return
  if (event?.shiftKey) {
    if (!selections.toggle('content', object)) { message('一次最多选择 500 项。'); return }
    setSelectedItem(null)
  } else {
    selections.set('content', object)
    setSelectedItem(rowItems.get(button) || null)
  }
  renderSelections()
}
function setSelectedItem(item) { selectedItem = item || null; updateToolbarState() }
function updateToolbarState() {
  const available = Boolean(selectedItem)
  appMenu.querySelectorAll('button[data-action="open-selected"],button[data-action="show-location-selected"],button[data-action="rename-selected"]').forEach(button => {
    button.disabled = !available
    if (available) button.removeAttribute('title'); else button.title = '请先选择文件'
  })
  openMenuSummary?.classList.toggle('disabled', !available)
  if (!openMenuSummary) return
  if (available) openMenuSummary.removeAttribute('aria-disabled'); else openMenuSummary.setAttribute('aria-disabled', 'true')
}
function markTreeSelection() {
  folderTree.querySelectorAll('button[data-folder-id]').forEach(button => {
    const current = Number(button.dataset.folderId) === selectedFolderId
    button.classList.toggle('current', current)
    if (current) button.setAttribute('aria-current', 'true'); else button.removeAttribute('aria-current')
  })
}
function expandAncestors(id) {
  const found = findFolder(id); if (!found) return
  for (const folder of [...found.parents, found.folder]) expandedFolderIds.add(folder.id)
  folderTree.querySelectorAll('details').forEach(details => {
    const button = details.querySelector('summary > button')
    if (button && expandedFolderIds.has(Number(button.dataset.folderId))) details.open = true
  })
}
function previewError(item) {
  const section = element('section', 'preview-error')
  const button = element('button', 'dialog-button', '用系统默认程序打开'); button.type = 'button'
  button.addEventListener('click', () => openDefault(item).catch(error))
  section.append(element('h2', '', '无法预览此文件'), element('p', 'dialog-hint', '该文档无法预览，请尝试使用系统默认程序打开。'), button)
  showPreviewNode(section)
  message('预览失败：该文档无法预览，请尝试使用系统默认程序打开。')
}
function fileIconClass(extension) {
  const ext = String(extension || '').replace(/^\./, '').toLowerCase()
  if (ext === 'pdf') return 'file-icon-pdf'
  if (['epub', 'mobi', 'azw', 'azw3'].includes(ext)) return 'file-icon-ebook'
  if (['djvu', 'djv'].includes(ext)) return 'file-icon-djvu'
  if (['doc', 'docx', 'odt', 'rtf'].includes(ext)) return 'file-icon-document'
  if (['xls', 'xlsx', 'ods', 'csv'].includes(ext)) return 'file-icon-sheet'
  if (['ppt', 'pptx', 'odp'].includes(ext)) return 'file-icon-slides'
  if (['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'heic'].includes(ext)) return 'file-icon-image'
  if (['txt', 'md', 'log', 'json', 'xml', 'html', 'htm'].includes(ext)) return 'file-icon-text'
  return 'file-icon-other'
}
function fileRow(item) { const button = element('button', 'content-row file-row'); button.type = 'button'; rowItems.set(button, item); button.append(element('span', `file-icon ${fileIconClass(item.extension)}`, item.extension.slice(1).toUpperCase() || 'FILE'), element('span', '', item.listName), element('small', '', size(item.size))); bindFileActivation(button, { select: event => markContentSelection(button, event), preview: () => showItem(item), open: () => openDefault(item), onError: error, delayMs: doubleClickDelayMs }); button.addEventListener('contextmenu', event => openContext(event, { kind: 'file', item })); return button }
function updateContentCount() { contentCount.textContent = paginationCountText(pagination) }
function appendPage(payload) {
  const folderId = pagination.folderId
  if (!folderId) return
  const previous = pagination.loaded
  pagination = mergePage(pagination, { items: sortedItems(payload.items || [], folderId), pagination: payload.pagination })
  pagination.items.slice(previous).forEach(item => contentList.append(fileRow(item)))
  renderSelections()
  updateContentCount()
}
async function loadMoreItems() {
  const state = pagination
  const offset = nextPageOffset(state)
  if (offset === null) return false
  const request = pageRequests.begin()
  pagination = { ...state, loading: true }
  let payload
  try {
    payload = await window.bookManager.folderPage(state.folderId, offset, PAGE_SIZE)
  } catch (issue) {
    // A superseded page load must not surface an error for a folder the user
    // already left, and it must not clear the loading flag of the newer load.
    if (!pageRequests.isCurrent(request) || pagination.folderId !== state.folderId) return false
    pagination = { ...pagination, loading: false }
    throw issue
  }
  // The folder request token and the page request token must both still be
  // current, otherwise the appended rows would belong to another folder/page.
  if (!pageRequests.isCurrent(request) || pagination.folderId !== state.folderId || !folderRequests.isCurrent(state.folderToken)) return false
  appendPage(payload)
  return true
}
function scheduleLoadMoreCheck() {
  if (scrollLoadFrame) return
  scrollLoadFrame = requestAnimationFrame(() => {
    scrollLoadFrame = 0
    const wantsMore = shouldLoadMore({
      scrollTop: contentList.scrollTop,
      clientHeight: contentList.clientHeight,
      scrollHeight: contentList.scrollHeight,
      hasMore: pagination.hasMore,
      loading: pagination.loading,
      threshold: LOAD_MORE_THRESHOLD_PX
    })
    if (wantsMore) loadMoreItems().catch(error)
  })
}
async function selectFolder(id, isActive = () => true) {
  cancelFilePreview()
  const request = folderRequests.begin()
  pageRequests.invalidate()
  pagination = { ...createPaginationState(id), folderToken: request }
  setSelectedItem(null); clearContentSelection(); previewCoordinator.invalidate(); expandAncestors(id)
  const payload = await window.bookManager.folderPage(id, 0, PAGE_SIZE)
  if (!isActive()) return false
  if (!folderRequests.isCurrent(request)) return false
  selectedFolderId = id; markTreeSelection()
  clearContentSelection(); setSelectedItem(null)
  contentTitle.textContent = payload.folder.name; contentList.replaceChildren()
  ;[...payload.folders].sort((a, b) => a.name.localeCompare(b.name)).forEach(folder => {
    const button = element('button', 'content-row folder-row'); button.type = 'button'; button.dataset.folderId = String(folder.id); rowFolders.set(button, folder); button.append(element('span', 'folder-icon', 'DIR'), element('span', '', folder.name))
    button.addEventListener('click', event => { markContentSelection(button, event); if (event.shiftKey) return; selectFolder(folder.id).then(rendered => { if (rendered) contentList.focus() }).catch(error) }); button.addEventListener('contextmenu', event => openContext(event, { kind: 'folder', folder })); contentList.append(button)
  })
  pagination = { ...pagination, folderToken: request }
  appendPage(payload); folderSummary(payload)
  return true
}
function renderTree(nodes) { const list = document.createElement('ul'); nodes.forEach(folder => { const item = document.createElement('li'); const details = document.createElement('details'); details.open = expandedFolderIds.has(folder.id); const summary = document.createElement('summary'); const button = document.createElement('button'); button.type = 'button'; button.dataset.folderId = String(folder.id); button.textContent = folder.name; if (folder.id === selectedFolderId) { button.classList.add('current'); button.setAttribute('aria-current', 'true') }; rowFolders.set(button, folder); summary.append(button); details.append(summary); if (folder.children.length) details.append(renderTree(folder.children)); item.append(details); list.append(item) }); return list }
function treeFolderId(element) { const button = element?.closest?.('button[data-folder-id]'); return button ? Number(button.dataset.folderId) : null }
function handleTreeClick(event) {
  const button = event.target.closest?.('button[data-folder-id]')
  if (button) { event.preventDefault(); event.stopPropagation(); const id = Number(button.dataset.folderId); const object = selectionObject(button); if (!object) return; if (event.shiftKey) { cancelFilePreview(); if (!selections.toggle('tree', object)) message('一次最多选择 500 项。'); setSelectedItem(null); renderSelections(); return }; selections.set('tree', object); renderSelections(); if (Number.isFinite(id)) selectFolder(id).catch(error); return }
  const summary = event.target.closest?.('summary')
  if (summary && event.target === summary) { const id = treeFolderId(summary.querySelector('button[data-folder-id]')); if (Number.isFinite(id)) selectFolder(id).catch(error) }
}
function handleTreeContextMenu(event) {
  const button = event.target.closest?.('button[data-folder-id]'); if (!button) return
  const folder = rowFolders.get(button); if (!folder) return
  openContext(event, { kind: 'folder', folder })
}
function handleTreeToggle(event) {
  const details = event.target
  if (details?.tagName !== 'DETAILS' || !folderTree.contains(details)) return
  const id = treeFolderId(details.querySelector('summary > button[data-folder-id]'))
  if (!Number.isFinite(id)) return
  if (details.open) expandedFolderIds.add(id); else expandedFolderIds.delete(id)
}
async function refresh(select = selectedFolderId, isActive = () => true) { const request = refreshRequests.begin(); const data = await window.bookManager.tree(); if (!isActive()) return false; if (!refreshRequests.isCurrent(request)) return false; if (libraryId !== data.libraryId) { selections.clear('content'); selections.clear('tree'); libraryId = data.libraryId; importController = createImportController({ api: window.bookManager, storage: localStorage, libraryId }) }; await undoController.refresh(isActive); if (!isActive()) return false; if (!refreshRequests.isCurrent(request)) return false; tree = data.folders; selections.retain('tree', object => Boolean(findFolder(object.id))); folderTree.replaceChildren(renderTree(tree)); const id = findFolder(select) ? select : tree[0]?.id; if (id) return selectFolder(id, isActive); return true }

async function openDefault(item = selectedItem) { if (!item) throw new Error('请先选择文件'); if (await window.bookManager.openDocument(item.id, item.displayName)) message(`已用系统默认方式打开：${item.displayName}`) }
async function showLocation(item = selectedItem) { if (!item) throw new Error('请先选择文件'); if (await window.bookManager.showLocation(item.id, item.displayName)) message(`已在文件管理器中显示底层文件：${item.displayName}`) }
async function createFolder(parent = selectedFolderId) { const name = await promptValue('新建文件夹', '文件夹名称'); if (!name) return; const result = await window.bookManager.post('/api/folders', { parentId: parent, name }); await refresh(result.folder.id); message('已新建文件夹。') }
async function renameFolder(folder) { const name = await promptValue('重命名文件夹', '新的文件夹名称', folder.name); if (!name) return; await window.bookManager.post(`/api/folders/${folder.id}/rename`, { name }); await refresh(folder.id); message('文件夹已重命名。') }
async function moveFolder(folder) { const target = await chooseFolder('选择移动目标文件夹', folder.id); if (!target) return; await window.bookManager.post(`/api/folders/${folder.id}/move`, { targetFolderId: target }); await refresh(folder.id); message('文件夹已移动。') }
async function deleteFolder(folder) { const result = await window.bookManager.sensitiveAction('delete-folder', folder.id); if (!result) return; await refresh(folder.parentId || tree[0]?.id); message('文件夹及镜像文件已删除。') }
async function exportFolder(folder) {
  const result = await window.bookManager.sensitiveAction('export', folder.id)
  if (result) notice({ title: '导出完成', msg: exportSuccessMessage({ ...result, folderName: result.folderName || folder.name }), errorType: 'export_complete', level: 'success' })
}
// Preflight reports only sanitized relative components. It is advisory: execution
// validates again and cannot establish the original Finder selection identity.
async function confirmPreflight(jobId, names, ignored = []) {
  return new Promise(resolve => {
    const content = element('div', 'form-stack')
    const status = element('p', 'dialog-hint', '正在检查来源，等待文件系统响应…')
    status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite')
    const list = document.createElement('ul'); content.append(status, list)
    let active = true, timer = null, completed = null, accepted = false
    const dialog = modal('导入预检', content, { wide: true, onDismiss: () => {
      active = false; if (timer) clearTimeout(timer)
      if (!completed) void window.bookManager.preflightCancel(jobId).catch(() => {})
      void window.bookManager.preflightRelease(jobId).catch(() => {})
      resolve(accepted ? completed : null)
    } })
    const footer = dialog.panel.querySelector('.modal-footer')
    const cancel = element('button', 'dialog-button', '取消'); cancel.type = 'button'
    cancel.addEventListener('click', () => dialog.close()); footer.append(cancel)
    const confirm = element('button', 'dialog-button primary', '继续导入'); confirm.type = 'button'; confirm.disabled = true
    confirm.addEventListener('click', () => { if (!completed) return; accepted = true; dialog.close() }); footer.append(confirm)
    const reasons = { unsupported_format: '不支持的格式', no_extension: '没有扩展名', invalid_document: '文件格式无效', read_error: '无法读取' }
    const line = text => { const item = document.createElement('li'); item.textContent = text; list.append(item) }
    async function poll() {
      try {
        const state = await window.bookManager.preflightProgress(jobId)
        if (!active) return
        if (state.state === 'done' && Array.isArray(state.result) && state.result.length === names.length) {
          completed = state.result
          let allowed = 0, rejected = 0
          const sourceOrder = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER ? value : Number.MAX_SAFE_INTEGER
          const merged = completed.map((result, index) => ({ result, source: names[index], index, order: sourceOrder(names[index]?.sourceIndex ?? index) }))
          ignored.forEach((entry, index) => merged.push({ ignored: entry, index, order: sourceOrder(entry.sourceIndex) }))
          merged.sort((a, b) => a.order - b.order)
          for (const item of merged) {
            if (item.ignored) {
              const entry = item.ignored; rejected++
              line('  来源 ' + (sourceOrder(entry.sourceIndex) < Number.MAX_SAFE_INTEGER ? entry.sourceIndex + 1 : '?') + ' — ' + ({ unsupported: '不支持的来源', no_path: '无法获取来源', invalid: '无效的来源' }[entry.reason] || '无效的来源'))
              continue
            }
            const rawName = typeof item.source === 'string' ? item.source : item.source?.displayName
            const name = typeof rawName === 'string' && rawName.length <= 255 && !/[\x00-\x1f\x7f/\\:]/.test(rawName) ? rawName : '名称不可显示'
            line(name)
            for (const parts of item.result.directories || []) if (parts.length) line('  📁 ' + parts.join(' / '))
            for (const entry of item.result.entries || []) {
              if (entry.reason) rejected++; else allowed++
              line('  ' + entry.components.join(' / ') + (entry.reason ? ' — ' + (reasons[entry.reason] || '无法读取') : ' — 可导入'))
            }
            if (!(item.result.entries || []).length) line('  文件夹为空或没有文件')
          }
          status.textContent = allowed ? '预检完成：可导入 ' + allowed + ' 项，跳过 ' + rejected + ' 项。来源可能变化，实际导入会重新检查。' : '没有可导入文件；不会开始导入。'
          confirm.disabled = !allowed
          return
        }
        if (state.state === 'failed' || state.state === 'cancelled') { status.textContent = '预检未完成，未导入任何内容。请检查来源后重试。'; return }
        status.textContent = '正在检查来源：已检查 ' + (Number.isSafeInteger(state.examined) ? state.examined : 0) + ' 个文件。等待文件系统响应…'
        timer = setTimeout(poll, 300)
      } catch { if (active) status.textContent = '预检不可用，未导入任何内容。请重试。' }
    }
    void poll()
  })
}

async function importDropped(drop) {
  if (!libraryId || !drop?.batchId) {
    notice({ title: '无法导入', msg: '来源不可用，请重新拖入或使用选择文件夹菜单。', errorType: 'drop_unavailable' })
    return
  }
  const currentLibrary = libraryId
  const targetId = Number.isSafeInteger(drop.folderId) ? drop.folderId : selectedFolderId
  let items = Array.isArray(drop.items) ? drop.items : []
  const ignored = Array.isArray(drop.ignored) ? [...drop.ignored] : []
  {
    let start
    try { start = await window.bookManager.preflightDrop(drop.batchId) }
    catch { await window.bookManager.dropRelease(drop.batchId).catch(() => {}); notice({ title: '预检不可用', msg: '未导入任何内容，请检查来源后重试。', errorType: 'preflight_failed' }); return }
    if (start.empty) {
      await window.bookManager.dropRelease(drop.batchId).catch(() => {})
      await showIgnoredSources(ignored, ask)
      notice({ title: '没有可导入项目', msg: '没有可导入的文件，未开始导入。', errorType: 'preflight_empty', level: 'warning' })
      return
    }
    if (!start.legacy) {
      const results = await confirmPreflight(start.jobId, items, ignored)
      if (!results) { await window.bookManager.dropRelease(drop.batchId).catch(() => {}); return }
      items = items.filter((item, index) => {
        const valid = results[index]?.entries?.some(entry => !entry.reason)
        if (!valid) {
          const reasons = new Set((results[index]?.entries || []).map(entry => entry.reason).filter(Boolean))
          if (!reasons.size) reasons.add('empty_directory')
          for (const reason of reasons) ignored.push({ sourceIndex: item.sourceIndex, reason })
        }
        return valid
      })
      const sourceOrder = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER ? value : Number.MAX_SAFE_INTEGER
      ignored.sort((a, b) => sourceOrder(a.sourceIndex) - sourceOrder(b.sourceIndex))
    }
  }
  if (items.length === 1 && items[0].kind === 'file') {
    await showIgnoredSources(ignored, ask)
    const item = items[0]
    const controller = createDropFileController(window.bookManager, currentLibrary, drop.batchId, item.itemId)
    try {
      const completed = await nameDialog('导入文件', null, item.displayName, { importMode: true, controller, initialFolderIds: [targetId], dropItem: { batchId: drop.batchId, itemId: item.itemId } })
      if (completed?.importResult) { await refresh(targetId); message(importSummaryText(completed.importResult)) }
    } catch { notice({ title: '未能导入', msg: '无法读取来源或完成导入，请检查后重试。', errorType: 'drop_failed' }) }
    finally { await window.bookManager.dropRelease(drop.batchId).catch(() => {}) }
    return
  }
  const content = element('div', 'form-stack')
  let running = false, finished = false, cancelled = false, dialog, view
  async function cancel() {
    if (!running) { dialog.close(); return }
    cancelled = true
    try { await window.bookManager.dropCancel(drop.batchId) }
    catch { cancelled = false; view.cancelFailed() }
  }
  async function run({ targetId: chosen, tags }) {
    running = true
    // The folder API does not report automatic Articles mirrors; retain the warning.
    if (tags.split(',').some(tag => tag.trim().toLowerCase() === 'article')) view.setSideEffects()
    try {
      try { await readImportTree(currentLibrary) } catch { view.setBlocked(); for (const item of items) view.setItem(item.itemId, 'skipped'); return }
      if (!findFolder(chosen)) { view.setBlocked(); for (const item of items) view.setItem(item.itemId, 'skipped'); return }
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (cancelled) { view.setItem(item.itemId, 'skipped'); continue }
        view.setItem(item.itemId, 'running')
        let result
        try { result = await window.bookManager.dropExecute(drop.batchId, item.itemId, { libraryId: currentLibrary, folderIds: [chosen], tags: tags.split(',').map(value => value.trim()).filter(Boolean) }) }
        catch { result = { state: 'unknown' } }
        if (result?.automatic?.length || result?.stats?.automatic > 0) view.setSideEffects()
        if (result?.state === 'blocked') { view.setItem(item.itemId, 'skipped'); view.setBlocked(); cancelled = true }
        else {
          const state = ['success', 'existing', 'failed', 'skipped', 'partial', 'unknown'].includes(result?.state) ? result.state : 'unknown'
          view.setItem(item.itemId, state, result?.reason, result?.errors)
          if (state === 'unknown') cancelled = true
        }
      }
    } catch {
      view.markUncertain()
    } finally {
      await settleBatchImport({ view, refresh: isActive => refresh(undefined, isActive), endRunning: () => { running = false; finished = true }, cancelled: () => cancelled, close: () => dialog.close(), notify: message })
    }
  }
  view = createBatchImportView(content, { folders: tree, targetId, items, ignored }, { onConfirm: values => { void run(values) }, onCancel: () => { void cancel() } })
  dialog = modal('批量导入', content, { wide: true, canDismiss: () => !running, onDismiss: () => { if (!running) void window.bookManager.dropRelease(drop.batchId).catch(() => {}) } })
}
window.bookManager.onDropImport(drop => { void importDropped(drop).catch(() => notice({ title: '无法导入', msg: '无法处理拖入内容，请重试或使用选择文件夹菜单。', errorType: 'drop_failed' })) })

async function importFile() {
  if (!importController) { notice({ title: '书库尚未连接', msg: '请等待书库加载完成后重试。', errorType: 'library_loading' }); return }
  if (importController.restoreIssue) { error(importController.restoreIssue); return }
  const initial = importController.pending?.payload
  let path = initial?.path
  if (!path) {
    const selected = await window.bookManager.preflightSelect('file')
    if (!selected) return
    if (!selected.legacy && !await confirmPreflight(selected.jobId, ['所选文件'])) return
    path = selected.path
  }
  if (!path) return
  const originalFolder = selectedFolderId
  const completed = await nameDialog('导入文件', null, path, { importMode: true, initial, controller: importController })
  if (!completed?.importResult) return
  const result = completed.importResult
  const target = result.entries.some(entry => entry.folderId === originalFolder) ? originalFolder : result.entries[0].folderId
  try { await refresh(target); message(importSummaryText(result)) }
  catch (issue) { console.error(issue); notice({ title: '文件已导入', msg: `${importSummaryText(result)} 列表刷新失败，请刷新书库或重新打开程序。`, errorType: 'import_refresh_failed', level: 'warning' }) }
}
async function importFolder() {
  const selected = await window.bookManager.preflightSelect('folder')
  if (!selected) return
  if (!selected.legacy && !await confirmPreflight(selected.jobId, ['所选文件夹'])) return
  const path = selected.path
  const text = await promptValue('为文件夹内书籍添加标签', '标签（以逗号分隔，可留空）', '', true)
  if (text === null) return
  const jobId = crypto.randomUUID()
  const folderId = selectedFolderId
  const content = document.createElement('div'); content.className = 'form-stack'
  const progressLine = element('p', 'dialog-hint import-progress-text', '正在导入：正在检查文件…')
  progressLine.setAttribute('role', 'status'); progressLine.setAttribute('aria-live', 'polite')
  content.append(progressLine)
  let running = true
  let cancelRequested = false
  let pollTimer = null
  let dialog = null
  const stopPolling = () => { if (pollTimer === null) return; clearInterval(pollTimer); pollTimer = null }
  const applyProgress = value => {
    const progress = normalizeProgress(value)
    if (!cancelRequested) {
      const nextText = progressText(progress)
      if (progressLine.textContent !== nextText) progressLine.textContent = nextText
    }
    if (shouldStopPolling(progress)) stopPolling()
  }
  const pollProgress = async () => {
    try {
      const progress = await window.bookManager.get(`/api/import/folder/progress/${jobId}`)
      if (running) applyProgress(progress)
    } catch (issue) {
      // Transient progress read failures (including the first poll before the
      // backend records the job) must not stop the import or leak a rejection.
      console.warn('读取导入进度失败:', issue)
    }
  }
  dialog = modal('正在导入文件夹', content, {
    canDismiss: () => !running,
    onDismiss: stopPolling,
    buttons: [{ label: '取消导入', danger: true, action: async () => {
      if (!running || cancelRequested) return
      cancelRequested = true
      progressLine.textContent = '正在取消导入，请稍候…'
      try { await window.bookManager.post(`/api/import/folder/cancel/${jobId}`, {}) }
      catch (issue) { if (running) { cancelRequested = false; console.error(issue); error(issue) } }
    } }]
  })
  message('正在导入文件夹…')
  pollTimer = setInterval(() => { pollProgress() }, PROGRESS_POLL_INTERVAL_MS)
  try {
    const result = await window.bookManager.post('/api/import/folder', { path, folderId, tags: text ? text.split(',') : [], jobId })
    running = false; stopPolling(); dialog.close()
    const lines = importErrorLines(result.errors)
    if (lines.length) {
      const details = document.createElement('div'); details.className = 'form-stack'
      details.append(element('p', 'dialog-hint', `已导入 ${Number.isSafeInteger(result.fileCount) ? result.fileCount : 0} 个文件；${lines.length} 个未导入。`))
      const list = document.createElement('ul'); for (const line of lines) list.append(element('li', '', line)); details.append(list)
      modal('文件夹导入结果', details, { wide: true, level: 'warning', buttons: [{ label: '关闭', primary: true, action: close => close() }] })
    } else if (result.skippedEmpty === true) notice({ title: '文件夹为空', msg: '文件夹内没有文件，未导入内容。', errorType: 'empty_folder', level: 'warning' })
    else { message(`已添加文件夹，导入 ${result.fileCount} 个文件。`); const warning = importSummary(result); if (warning) notice(warning) }
    try { await refresh(result.folderId || folderId) } catch { message('导入结果已记录，列表刷新失败，请手动刷新。') }
  } catch (issue) {
    running = false; stopPolling(); dialog.close()
    const info = notificationFromError(issue)
    if (cancelRequested || info.errorType === 'import_cancelled') {
      message('导入已取消，请检查书库中可能保留的内容。')
      notice({ title: '导入已取消', msg: '已请求取消；部分内容可能保留，请检查书库。', errorType: 'import_cancelled', level: 'warning' })
      return
    }
    throw issue
  } finally { stopPolling() }
}
async function renameItem(item = selectedItem) { if (!item) throw new Error('请先选择文件'); const details = await nameDialog('按规则重命名', item); if (!details) return; await window.bookManager.post(`/api/items/${item.id}/rename`, details); await refresh(selectedFolderId); message('已重命名；底层文件未复制或改名。') }
async function moveItem(item) { const target = await chooseFolder('选择移动目标文件夹'); if (!target) return; await window.bookManager.post(`/api/items/${item.id}/move`, { targetFolderId: target }); await refresh(selectedFolderId); message('镜像文件已移动。') }
async function mirrorItem(item) { const target = await chooseFolder('选择镜像目标文件夹'); if (!target) return; await window.bookManager.post(`/api/items/${item.id}/mirror`, { targetFolderId: target }); await refresh(selectedFolderId); message('镜像已创建。') }
async function deleteItem(item) { const result = await window.bookManager.sensitiveAction('delete-item', item.id); if (!result) return; await refresh(selectedFolderId); message('已删除当前镜像文件。') }
async function deleteUnderlying(item) { const result = await window.bookManager.sensitiveAction('delete-underlying', item.id); if (!result) return; await refresh(selectedFolderId); message(`已删除底层文件及 ${result.removedItemCount} 个镜像文件。`) }
async function replaceDocument(item) { const result = await window.bookManager.sensitiveAction('replace', item.documentId); if (!result) return; await refresh(selectedFolderId); message('底层文档已替换。') }
async function saveOpenCacheChanges() { message('正在检查打开缓存中的改动…'); const result = await window.bookManager.post('/api/open-cache/sync', {}); await refresh(selectedFolderId); message(result.saved ? `已保存 ${result.saved} 个缓存改动，所有镜像已同步更新。` : '打开缓存中没有需要保存的改动。') }

function searchResults(result) {
  previewCoordinator.invalidate(); setSelectedItem(null); clearContentSelection(); setPreviewTitle(result.kind === 'files' ? '底层文件搜索结果' : result.kind === 'tags' ? '标签搜索结果' : '镜像文件搜索结果')
  const holder = document.createElement('section'); holder.className = 'search-results'; holder.style.cssText = 'height:100%;overflow:auto;padding:10px'
  const list = document.createElement('div'); list.className = 'result-list'
  const row = entry => { const button = element('button', 'result-row'); button.type = 'button'; const filename = element('span'); renderFilename(filename, entry.item.displayName, entry.item.nameParts?.editionLanguage === '中文'); button.append(filename, element('small', '', entry.folderPath), element('small', '', size(entry.item.size))); bindFileActivation(button, { preview: () => showItem(entry.item), open: () => openDefault(entry.item), onError: error, delayMs: doubleClickDelayMs }); button.addEventListener('contextmenu', event => openContext(event, { kind: 'file', item: entry.item })); return button }
  const renderUnit = unit => {
    if (unit.kind === 'entry') return row(unit.entries[0])
    const group = document.createElement('details'); group.className = 'search-group'
    const heading = document.createElement('summary'); heading.className = 'group-row'; const groupName = element('span'); renderFilename(groupName, `${unit.entries[0].item.displayName}（${unit.entries.length} 个镜像文件）`, unit.entries[0].item.nameParts?.editionLanguage === '中文'); heading.append(groupName)
    const mirrors = document.createElement('div'); mirrors.className = 'result-list search-group-items'; unit.entries.forEach(entry => mirrors.append(row(entry)))
    group.append(heading, mirrors); return group
  }
  const units = searchResultUnits(result.kind, result.results)
  let rendered = 0
  const more = document.createElement('button'); more.type = 'button'; more.className = 'dialog-button result-more'; more.hidden = true
  const renderNext = () => {
    const chunk = nextSearchChunk(units, rendered)
    chunk.units.forEach(unit => list.insertBefore(renderUnit(unit), more))
    rendered = chunk.rendered
    more.hidden = !chunk.hasMore
    if (chunk.hasMore) more.textContent = searchMoreLabel(chunk.remaining)
  }
  more.addEventListener('click', renderNext); list.append(more)
  if (units.length) renderNext(); else { more.remove(); list.textContent = '没有匹配结果。' }
  holder.append(list); showPreviewNode(holder); message(result.truncated ? `搜索完成：仅显示前 ${units.length} 组匹配项，结果过多，请细化搜索条件。` : `搜索完成：${result.results?.length || 0} 个匹配项。`)
}
function openSearch() {
  const content = document.createElement('div'); content.className = 'form-stack'
  content.innerHTML = `<p class="dialog-hint">仅填写“底层文件”、“镜像文件”或“标签搜索”其中一项。</p><div class="search-columns"><section class="search-section"><h3>底层文件</h3><label>主标题<input data-kind="files" data-key="mainTitle"></label><label>副标题<input data-kind="files" data-key="subtitle"></label><label>作者名<input data-kind="files" data-key="authors"></label></section><section class="search-section"><h3>镜像文件</h3><label>主标题<input data-kind="mirrors" data-key="mainTitle"></label><label>副标题<input data-kind="mirrors" data-key="subtitle"></label><label>作者名<input data-kind="mirrors" data-key="authors"></label></section></div><section class="search-section"><h3>标签搜索</h3><label>标签名称<div class="tag-input-row"><input data-kind="tags" data-key="query"><button type="button" class="dialog-button" data-action="select-tags">选择标签</button></div></label></section>`
  content.querySelector('[data-action="select-tags"]').addEventListener('click', () => openTagPicker(content.querySelector('input[data-kind="tags"]')).catch(error))
  modal('搜索资料库', content, { wide: true, buttons: [{ label: '取消', action: close => close() }, { label: '搜索', primary: true, action: async close => { const grouped = {}; content.querySelectorAll('input[data-kind]').forEach(input => { (grouped[input.dataset.kind] ||= {})[input.dataset.key] = input.value.trim() }); const active = Object.entries(grouped).filter(([, values]) => Object.values(values).some(Boolean)); if (active.length !== 1) { notice({ title: '搜索条件有误', msg: '请仅填写一个搜索范围。', errorType: 'search_scope' }); return } close(); const [kind, values] = active[0]; searchResults(await window.bookManager.post('/api/search', { kind, ...values })) } }] })
}
function confirmRecursiveRisk() {
  return new Promise(resolve => {
    let settled = false
    // Escape / backdrop dismissal is handled by the shared modal keyboard layer;
    // keeping a second document listener here would close the dialog twice.
    const finish = (confirmed, close) => {
      if (settled) return
      settled = true
      resolve(confirmed)
      close()
    }
    const warning = element('p', 'dialog-hint recursive-risk-text', '开启后软件会自动抓取当前页面内的同站链接。不可信网站可能触发异常网络请求。仅用于你信任的书籍站点。')
    modal('风险提示', warning, { nested: true, key: 'recursive-risk', onDismiss: () => { if (!settled) { settled = true; resolve(false) } }, buttons: [
      { label: '取消', action: close => finish(false, close) },
      { label: '我已了解风险，确认开启', primary: true, action: close => finish(true, close) }
    ] })
  })
}

function crawl() {
  let recursiveConfirmed = false
  let running = false
  const form = document.createElement('form'); form.className = 'form-stack crawl-form'
  const sourceField = document.createElement('label'); sourceField.textContent = '输入网址或 Springer 系列编号'
  const sourceInput = document.createElement('input'); sourceInput.autocomplete = 'off'; sourceField.append(sourceInput)
  const recursiveOption = document.createElement('label'); recursiveOption.className = 'crawl-recursive-option'
  const checkbox = document.createElement('input'); checkbox.type = 'checkbox'
  recursiveOption.append(checkbox, document.createTextNode('高级：抓取页面内同站链接（有安全风险）'))
  const startButton = document.createElement('button'); startButton.type = 'submit'; startButton.className = 'dialog-button primary crawl-start'; startButton.textContent = '开始爬取'
  const crawlStatus = element('p', 'dialog-hint crawl-status', '')
  form.append(sourceField, recursiveOption, startButton, crawlStatus)
  const dialog = modal('爬取网络系列数据', form, { buttons: [
    { label: '取消', action: close => { if (!running) close() } }
  ] })
  checkbox.addEventListener('change', async () => {
    if (!checkbox.checked) { recursiveConfirmed = false; return }
    checkbox.disabled = true
    recursiveConfirmed = await confirmRecursiveRisk()
    if (!checkbox.isConnected) return
    checkbox.checked = recursiveConfirmed
    checkbox.disabled = false
    if (!recursiveConfirmed) checkbox.focus()
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (running) return
    const source = sourceInput.value.trim()
    if (!source) { notice({ title: '网址无效', msg: '请输入网址或 Springer 系列编号。', errorType: 'crawl_source_required' }); sourceInput.focus(); return }
    running = true
    dialog.panel.querySelectorAll('input, button').forEach(control => { control.disabled = true })
    crawlStatus.textContent = '正在爬取，请稍候…'
    try {
      const enabled = recursiveEnabled(checkbox.checked, recursiveConfirmed)
      const result = await window.bookManager.post('/api/crawl', crawlRequestPayload(source, selectedFolderId, checkbox.checked, recursiveConfirmed))
      dialog.close()
      await refresh(result.folderId)
      const stats = result.stats || {}
      const summary = enabled
        ? `；链接 ${stats.total_links || 0}，导入 ${stats.success || 0}，失败 ${stats.failed || 0}，跨源丢弃 ${stats.skipped_cross_origin || 0}，安全拦截 ${stats.skipped_safe_block || 0}，重复 ${stats.skipped_duplicate || 0}，配额跳过 ${stats.skipped_quota || 0}`
        : ''
      message(`爬取完成：${result.folderName}，导入 ${result.downloaded} 个文件${summary}。`)
      const warning = crawlSummary(result)
      if (warning) notice(warning)
    } catch (issue) {
      console.error(issue)
      crawlStatus.textContent = notificationFromError(issue).msg
      error(issue)
      running = false
      dialog.panel.querySelectorAll('input, button').forEach(control => { control.disabled = false })
    }
  })
  sourceInput.focus()
}
async function dataLocation() { const settings = await window.bookManager.get('/api/settings'); const content = document.createElement('div'); content.className = 'form-stack data-location'; const heading = document.createElement('p'); heading.className = 'dialog-hint'; heading.textContent = '当前数据位置'; const location = document.createElement('input'); location.readOnly = true; location.value = settings.dataHome; location.title = settings.dataHome; const hint = document.createElement('p'); hint.className = 'dialog-hint'; hint.textContent = '迁移目标必须是空文件夹。'; content.append(heading, location, hint); modal('数据位置', content, { buttons: [{ label: '关闭', action: close => close() }, { label: '选择新位置并迁移', primary: true, action: async close => { const result = await window.bookManager.sensitiveAction('migrate'); if (!result) return; close(); await refresh(); notice({ title: result.migrated === false ? '无需迁移' : '迁移完成', msg: result.migrated === false ? '目标位置与当前书库相同。' : '书库数据已成功迁移到目标目录', errorType: 'migration_complete', level: 'success' }) } }] }) }

const cachePresets = {
  '平衡模式': { openDays: 7, renderDays: 30, maxGb: 4, targetGb: 3, clearOpenOnExit: false },
  '节省磁盘模式': { openDays: 0, renderDays: 7, maxGb: 1, targetGb: 0.75, clearOpenOnExit: true },
  '预览优先模式': { openDays: 14, renderDays: 90, maxGb: 10, targetGb: 8, clearOpenOnExit: false },
  '仅容量控制': { openDays: 0, renderDays: 0, maxGb: 4, targetGb: 3, clearOpenOnExit: false },
  '完全手动': { openDays: 0, renderDays: 0, maxGb: 0, targetGb: 0, clearOpenOnExit: false }
}
async function cacheSettings() {
  const current = (await window.bookManager.get('/api/settings')).cache
  const content = document.createElement('div'); content.className = 'form-grid'
  const policyNames = [...Object.keys(cachePresets), '自定义']
  const field = (label, input, className = '') => { const wrapper = document.createElement('label'); if (className) wrapper.className = className; wrapper.textContent = label; wrapper.append(input); return wrapper }
  const numberInput = (key, value, step = '') => { const input = document.createElement('input'); input.dataset.key = key; input.type = 'number'; input.min = '0'; if (step) input.step = step; input.value = String(value); return input }
  const policy = document.createElement('select'); policy.className = 'dialog-select'; policy.dataset.key = 'policy'
  policyNames.forEach(name => policy.append(new Option(name, name, false, current.policy === name)))
  const exitToggle = document.createElement('input'); exitToggle.dataset.key = 'clearOpenOnExit'; exitToggle.type = 'checkbox'; exitToggle.checked = Boolean(current.clearOpenOnExit)
  const exitField = document.createElement('label'); exitField.className = 'span-2 cache-exit-toggle'; exitField.append(exitToggle, document.createTextNode('退出软件时清理打开缓存'))
  const usage = element('p', 'dialog-hint span-2', `当前占用：打开缓存 ${size(current.usage.open_cache)}；渲染缓存 ${size(current.usage.render_cache)}`)
  content.append(
    field('清理方案', policy, 'span-2'),
    field('打开缓存保留天数', numberInput('openDays', current.openDays)),
    field('渲染缓存保留天数', numberInput('renderDays', current.renderDays)),
    field('总缓存上限（GB）', numberInput('maxBytes', (current.maxBytes / 1024 ** 3).toFixed(2), '0.1')),
    field('回收目标容量（GB）', numberInput('targetBytes', (current.targetBytes / 1024 ** 3).toFixed(2), '0.1')),
    exitField,
    usage
  )
  const value = key => content.querySelector(`[data-key="${key}"]`)
  value('policy').addEventListener('change', () => {
    const preset = cachePresets[value('policy').value]
    if (!preset) return
    value('openDays').value = preset.openDays; value('renderDays').value = preset.renderDays
    value('maxBytes').value = preset.maxGb; value('targetBytes').value = preset.targetGb
    value('clearOpenOnExit').checked = preset.clearOpenOnExit
  })
  modal('缓存管理', content, { buttons: [
    { label: '清理打开缓存', action: async () => { if (await ask('清理缓存', '确定清理全部打开缓存吗？')) { const result = await window.bookManager.post('/api/settings/cache/clear', { cache: 'open_cache' }); message(`已释放 ${size(result.reclaimed)}。`) } } },
    { label: '清理渲染缓存', action: async () => { if (await ask('清理缓存', '确定清理全部渲染缓存吗？')) { const result = await window.bookManager.post('/api/settings/cache/clear', { cache: 'render_cache' }); message(`已释放 ${size(result.reclaimed)}。`) } } },
    { label: '关闭', action: close => close() },
    { label: '保存设置', primary: true, action: async close => { const selected = value('policy').value; const requested = { openDays: Number(value('openDays').value), renderDays: Number(value('renderDays').value), maxGb: Number(value('maxBytes').value), targetGb: Number(value('targetBytes').value), clearOpenOnExit: value('clearOpenOnExit').checked }; const preset = cachePresets[selected]; const matchesPreset = preset && preset.openDays === requested.openDays && preset.renderDays === requested.renderDays && preset.maxGb === requested.maxGb && preset.targetGb === requested.targetGb && preset.clearOpenOnExit === requested.clearOpenOnExit; await window.bookManager.post('/api/settings/cache', { policy: matchesPreset ? selected : '自定义', openDays: requested.openDays, renderDays: requested.renderDays, maxBytes: Math.round(requested.maxGb * 1024 ** 3), targetBytes: Math.round(requested.targetGb * 1024 ** 3), clearOpenOnExit: requested.clearOpenOnExit }); close(); message('缓存设置已保存。') }}]
  })
}
function help() { const content = element('div', 'form-stack'); ['添加：导入文件或整个文件夹。', '新建文件夹：在当前文件夹下创建虚拟文件夹。', '打开：用系统默认程序打开文件，或显示底层 Hash 文件。', '按规则重命名：编辑系列、标题、版本、作者、备注与标签。', '导出文件夹：选择父目录后递归复制为同名文件夹，文件名使用全量规则名，同名目录不会被覆盖。', '保存打开缓存改动：把经系统默认程序修改的缓存副本写回底层文件，并同步所有镜像。', '爬取系列：输入网址或 Springer 系列编号；高级选项可在确认风险后抓取当前页面的一层同站链接。', '右键菜单：文件夹可新建、重命名、移动、导出、排序、删除；文件可打开、复制、移动、镜像、替换、删除。按住 Shift 单击可逐项增减选区，右键可批量移动、删除或镜像文件；也可按 Shift+F10 或菜单键打开，按 Escape 关闭。', '预览：单击文件预览，双击用系统默认程序打开。'].forEach(text => content.append(element('p', '', text))); modal('功能介绍', content, { buttons: [{ label: '关闭', primary: true, action: close => close() }] }) }
async function shortcutDialog() { shortcuts = (await window.bookManager.get('/api/shortcuts')).shortcuts || {}; const actions = [['import-file', '导入文件'], ['create-folder', '新建文件夹'], ['open-selected', '打开文件'], ['rename-selected', '按规则重命名'], ['search', '搜索'], ['crawl', '爬取系列'], ['save-text', '保存打开缓存改动'], ['undo-library', '撤销书库操作']]; const content = document.createElement('div'); content.className = 'shortcut-grid'; actions.forEach(([action, label]) => { const name = document.createElement('div'); name.textContent = label; const input = document.createElement('input'); input.readOnly = true; input.placeholder = '点击后按键设置；退格清除'; input.value = shortcuts[action] || ''; input.addEventListener('keydown', async event => { const accelerator = acceleratorFromKeyboardEvent(event); if (accelerator === null) return; event.preventDefault(); try { shortcuts = (await window.bookManager.post('/api/settings/shortcuts', { action, accelerator })).shortcuts; input.value = shortcuts[action] || '' } catch (issue) { error(issue) } }); const controls = document.createElement('div'); controls.className = 'shortcut-controls'; controls.append(input); if (action === 'undo-library') { for (const [label, accelerator] of [['恢复默认', 'CommandOrControl+Z'], ['取消绑定', '']]) { const button = document.createElement('button'); button.type = 'button'; button.textContent = label; button.addEventListener('click', async () => { try { shortcuts = (await window.bookManager.post('/api/settings/shortcuts', { action, accelerator })).shortcuts; input.value = shortcuts[action] || '' } catch (issue) { error(issue) } }); controls.append(button) } }; content.append(name, controls) }); modal('快捷键', content, { wide: true, buttons: [{ label: '关闭', primary: true, action: close => close() }] }) }

async function batchAction(action, target) {
  const expectedLibrary = libraryId
  const expectedFolder = selectedFolderId
  const objects = target.objects.map(object => ({ ...object }))
  const destination = action === 'delete' ? null : await chooseFolder(action === 'move' ? '选择移动目标文件夹' : '选择镜像目标文件夹')
  if (action !== 'delete' && !destination) return
  if (!expectedLibrary || libraryId !== expectedLibrary || (target.scope === 'content' && selectedFolderId !== expectedFolder)) throw new Error('书库或当前文件夹已更改，请重新选择')
  const result = await window.bookManager.batch({ action, library_id: expectedLibrary, objects, target_id: destination })
  if (!result) return
  selections.clear(target.scope)
  await refresh()
  message('批量操作已完成：文件夹 ' + result.folders + ' 个，文件 ' + result.files + ' 个。')
}
async function contextAction(action) { const target = contextTarget; closeContext(); if (!target) return; if (action.startsWith('batch-')) return batchAction(action.slice(6), target); const folder = target.folder; const item = target.item; if (action === 'folder-open') return selectFolder(folder.id); if (action === 'folder-create') return createFolder(folder.id); if (action === 'folder-rename') return renameFolder(folder); if (action === 'folder-move') return moveFolder(folder); if (action === 'folder-export') return exportFolder(folder); if (action === 'folder-delete') return deleteFolder(folder); if (action === 'sort-standard' || action === 'sort-series') { sortModes.set(folder.id, action === 'sort-series' ? '序列' : '标准'); await selectFolder(selectedFolderId); message(`当前文件夹及子文件夹已按“${sortModes.get(folder.id)}”排序。`); return } if (action === 'file-open') return openDefault(item); if (action === 'file-location') return showLocation(item); if (action === 'file-copy') { await window.bookManager.copyFileName(item.displayName); message('已复制文件名。'); return } if (action === 'file-delete') return deleteItem(item); if (action === 'file-delete-underlying') return deleteUnderlying(item); if (action === 'file-rename') return renameItem(item); if (action === 'file-move') return moveItem(item); if (action === 'file-mirror') return mirrorItem(item); if (action === 'file-replace') return replaceDocument(item) }
const appearance = createAppearance({ api: window.bookManager, modal, ask, report: error })
appearance.start().catch(() => {})
async function action(name) { closeMenus(); if (name === 'appearance') return appearance.open(); if (name === 'undo-library') { if (await undoController.undo()) message('已撤销上一步书库操作。'); return }; if (name === 'import-file') return importFile(); if (name === 'add-folder') return importFolder(); if (name === 'create-folder') return createFolder(); if (name === 'open-selected') return openDefault(); if (name === 'show-location-selected') return showLocation(); if (name === 'rename-selected') return renameItem(); if (name === 'save-text') return saveOpenCacheChanges(); if (name === 'crawl') return crawl(); if (name === 'data-location') return dataLocation(); if (name === 'cache-settings') return cacheSettings(); if (name === 'help') return help(); if (name === 'shortcuts') return shortcutDialog(); if (name === 'search') return openSearch() }

function moveListSelection(event, container, folderIdForParent) {
  if (event.key === 'ArrowLeft') {
    const folderId = folderIdForParent(); const parent = findFolder(folderId)?.parents.at(-1)
    if (parent) { event.preventDefault(); selectFolder(parent.id).catch(error) }
    return
  }
  // Leave Enter/Space and other keys to the focused button; only arrows move the row cursor.
  if (!isNavigationKey(event.key)) return
  const rows = [...container.querySelectorAll('button')].filter(button => button.offsetParent !== null); if (!rows.length) return
  const next = nextRowIndex(rows.length, rows.indexOf(document.activeElement), event.key)
  if (next < 0) return
  event.preventDefault()
  rows[next].focus(); if (container === contentList && selections.values('content').length <= 1) markContentSelection(rows[next])
}
function focusedRow(container) {
  const active = document.activeElement
  if (active && container.contains(active) && active.matches?.('button')) return active
  return container.querySelector('.content-row.selected, button.current')
}
contentList.addEventListener('keydown', event => {
  if (isContextMenuKey(event)) { if (openContextForRow(focusedRow(contentList))) event.preventDefault(); return }
  if (event.key === 'ArrowDown' && pagination.hasMore && !pagination.loading) {
    const rows = [...contentList.querySelectorAll('button')].filter(button => button.offsetParent !== null)
    if (rows.length && document.activeElement === rows[rows.length - 1]) {
      event.preventDefault()
      const before = rows.length
      loadMoreItems().then(loaded => {
        if (!loaded) return
        const updated = [...contentList.querySelectorAll('button')].filter(button => button.offsetParent !== null)
        const next = updated[before]
        if (next) { next.focus(); if (selections.values('content').length <= 1) markContentSelection(next) }
      }).catch(error)
      return
    }
  }
  moveListSelection(event, contentList, () => selectedFolderId)
})
contentList.addEventListener('click', event => { if (event.target === contentList) { clearContentSelection(); setSelectedItem(null) } })
folderTree.addEventListener('click', event => { if (event.target === folderTree) { selections.clear('tree'); renderSelections() } })
contentList.addEventListener('scroll', scheduleLoadMoreCheck, { passive: true })
folderTree.addEventListener('keydown', event => {
  if (isContextMenuKey(event)) { if (openContextForRow(focusedRow(folderTree))) event.preventDefault(); return }
  moveListSelection(event, folderTree, () => Number(document.activeElement?.dataset.folderId) || selectedFolderId)
})
// One delegated listener per tree event kind; renderTree never binds per-node handlers.
folderTree.addEventListener('click', handleTreeClick)
folderTree.addEventListener('contextmenu', handleTreeContextMenu)
folderTree.addEventListener('toggle', handleTreeToggle, true)

appMenu.querySelectorAll('summary').forEach(summary => summary.addEventListener('click', () => { for (const menu of appMenu.querySelectorAll('details')) if (menu !== summary.parentElement) menu.open = false }))
openMenuSummary?.addEventListener('click', event => { if (selectedItem) return; event.preventDefault(); message('请先在文件列表中选择一个文件。') })
appMenu.addEventListener('click', event => { const button = event.target.closest('button[data-action]'); if (button && !button.disabled) action(button.dataset.action).catch(error) }); $('#search-button').addEventListener('click', () => action('search').catch(error)); contextElement.addEventListener('click', event => { const button = event.target.closest('button[data-action]'); if (button) contextAction(button.dataset.action).catch(error) }); document.addEventListener('pointerdown', event => { if (!appMenu.contains(event.target)) closeMenus(); if (!contextElement.hidden && !contextElement.contains(event.target)) closeContext() }, true); document.addEventListener('keydown', event => { if (event.key !== 'Escape' || contextElement.hidden || [...modalRoot.children].some(child => !child.hidden)) return; event.preventDefault(); closeContext() }, true); window.addEventListener('resize', () => { closeMenus(); closeContext() })
window.addEventListener('keydown', event => { const name = shortcutAction(event, shortcuts, [...modalRoot.children].some(child => !child.hidden)); if (name) { event.preventDefault(); action(name).catch(error) } })
updateToolbarState()
async function bootstrap() { doubleClickDelayMs = await window.bookManager.doubleClickDelay(); await refresh(); shortcuts = (await window.bookManager.get('/api/shortcuts')).shortcuts || {}; message(importController.restoreIssue ? '待确认导入记录无法读取，导入功能已暂停，请检查本地应用存储。' : importController.pending ? '上次导入结果待确认，请点击“导入文件”继续确认。' : '资料库已连接') }
window.bookManager.onBusinessError(notice)
bootstrap().catch(error); window.bookManager.onMenuAction(payload => { if (payload?.name) action(payload.name).catch(error) })
