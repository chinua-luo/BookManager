const { contextBridge, ipcRenderer, webUtils } = require('electron')

const dropListeners = new Set()
let highlighted = []
function clearDropHighlight () {
  for (const node of highlighted) node.classList.remove('drop-target')
  highlighted = []
}
function dropTarget (target) {
  const modal = document.getElementById('modal-root')
  if (!target?.closest || (modal && !modal.hidden) || target.closest('input, textarea, select, [contenteditable=true], .preview-panel') || !target.closest('.workspace')) return null
  const summary = target.closest('#folder-tree details > summary')
  const folder = target.closest('#folder-tree button[data-folder-id], #content-list .folder-row[data-folder-id]') || summary?.querySelector(':scope > button[data-folder-id]')
  const current = document.querySelector('#folder-tree button.current[data-folder-id]')
  const folderId = Number((folder || current)?.dataset.folderId)
  return { folderId: Number.isSafeInteger(folderId) && folderId > 0 ? folderId : null, nodes: folder ? [folder] : [current, document.querySelector('.content-panel')].filter(Boolean) }
}
function updateDropHighlight (event) {
  clearDropHighlight()
  if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return
  const target = dropTarget(event.target)
  if (!target || !target.folderId) return
  highlighted = target.nodes
  for (const node of highlighted) node.classList.add('drop-target')
}
window.addEventListener('dragover', event => { event.preventDefault(); updateDropHighlight(event) }, true)
window.addEventListener('dragenter', updateDropHighlight, true)
window.addEventListener('dragleave', event => {
  if (event.relatedTarget && document.documentElement.contains(event.relatedTarget)) return
  if (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight) clearDropHighlight()
}, true)
window.addEventListener('dragend', clearDropHighlight, true)
window.addEventListener('blur', clearDropHighlight, true)
window.addEventListener('drop', event => {
  event.preventDefault()
  const target = dropTarget(event.target)
  clearDropHighlight()
  if (!target) return
  const folderId = target.folderId
  const entries = Array.from(event.dataTransfer?.items || [], item => {
    if (item.kind !== 'file') return { kind: 'text', path: '' }
    try { return { kind: 'file', path: webUtils.getPathForFile(item.getAsFile()) || '' } }
    catch { return { kind: 'file', path: '' } }
  })
  if (!entries.length) entries.push({ kind: 'text', path: '' })
  ipcRenderer.invoke('drop:register', entries).then(result => {
    for (const callback of dropListeners) callback({ ...result, folderId })
  }).catch(() => { for (const callback of dropListeners) callback({ batchId: null, items: [], ignored: [{ reason: 'invalid', sourceIndex: 0 }], folderId }) })
}, true)

contextBridge.exposeInMainWorld('bookManager', {
  appearanceLoad: () => ipcRenderer.invoke('appearance:load'),
  appearanceSave: (value, intent) => ipcRenderer.invoke('appearance:save', value, intent),
  appearanceList: () => ipcRenderer.invoke('appearance:list'),
  appearanceBytes: id => ipcRenderer.invoke('appearance:bytes', id),
  appearanceRemove: id => ipcRenderer.invoke('appearance:remove', id),
  appearanceImport: () => ipcRenderer.invoke('appearance:import'),
  appearancePreview: (scope, kind, result) => ipcRenderer.invoke('appearance:preview', scope, kind, result),
  appearanceApplyFailure: () => ipcRenderer.invoke('appearance:apply-failure'),
  systemFonts: refresh => ipcRenderer.invoke('appearance:system-fonts', refresh),
  systemFontLabels: refresh => ipcRenderer.invoke('appearance:system-font-labels', refresh),
  resolveSystemFont: family => ipcRenderer.invoke('appearance:resolve-system-font', family),
  preflightSelect: kind => ipcRenderer.invoke('preflight:select', kind),
  preflightDrop: batchId => ipcRenderer.invoke('preflight:drop', batchId),
  preflightProgress: jobId => ipcRenderer.invoke('preflight:progress', jobId),
  preflightCancel: jobId => ipcRenderer.invoke('preflight:cancel', jobId),
  preflightRelease: jobId => ipcRenderer.invoke('preflight:release', jobId),
  onDropImport: (callback) => { if (typeof callback !== 'function') throw new TypeError('Invalid callback'); dropListeners.add(callback); return () => dropListeners.delete(callback) },
  dropCandidate: (batchId, itemId) => ipcRenderer.invoke('drop:candidate', batchId, itemId),
  dropMetadata: (batchId, itemId) => ipcRenderer.invoke('drop:metadata', batchId, itemId),
  dropExecute: (batchId, itemId, input) => ipcRenderer.invoke('drop:execute', batchId, itemId, input),
  dropStatus: (batchId, itemId) => ipcRenderer.invoke('drop:status', batchId, itemId),
  dropCancel: (batchId) => ipcRenderer.invoke('drop:cancel', batchId),
  dropRelease: (batchId) => ipcRenderer.invoke('drop:release', batchId),
  tree: () => ipcRenderer.invoke('bridge:tree'),
  folder: (folderId) => ipcRenderer.invoke('bridge:folder', folderId),
  folderPage: (folderId, offset, limit) => ipcRenderer.invoke('bridge:folder-page', folderId, offset, limit),
  documentUrl: (documentId) => ipcRenderer.invoke('bridge:document-url', documentId),
  doubleClickDelay: () => ipcRenderer.invoke('ui:double-click-delay'),
  openDocument: (itemId, documentName) => ipcRenderer.invoke('bridge:open-document', itemId, documentName),
  showLocation: (itemId, documentName) => ipcRenderer.invoke('bridge:show-location', itemId, documentName),
  copyFileName: (name) => ipcRenderer.invoke('clipboard:copy-file-name', name),
  clipboardReadText: () => ipcRenderer.invoke('clipboard:read-text'),
  clipboardWriteText: (text) => ipcRenderer.invoke('clipboard:write-text', text),
  get: (pathname) => ipcRenderer.invoke('bridge:get', pathname),
  post: (pathname, payload) => ipcRenderer.invoke('bridge:post', pathname, payload),
  undo: (request) => ipcRenderer.invoke('bridge:undo', request),
  batch: request => ipcRenderer.invoke('bridge:batch', request),
  sensitiveAction: (action, id) => ipcRenderer.invoke('bridge:sensitive-action', action, id),
  selectFile: () => ipcRenderer.invoke('dialog:select-file'),
  selectFolder: (title) => ipcRenderer.invoke('dialog:select-folder', title),
  onBusinessError: (callback) => ipcRenderer.on('business-error', (_event, notice) => callback(notice)),
  onMenuAction: (callback) => ipcRenderer.on('menu-action', (_event, action) => callback(action))
})
