const { contextBridge, ipcRenderer, webUtils } = require('electron')

const dropListeners = new Set()
window.addEventListener('dragover', event => { event.preventDefault() }, true)
window.addEventListener('drop', event => {
  event.preventDefault()
  const target = event.target
  const modal = document.getElementById('modal-root')
  if (!target?.closest || (modal && !modal.hidden) || target.closest('input, textarea, select, [contenteditable=true], .preview-panel')) return
  const folder = target.closest('#folder-tree button[data-folder-id]')
  if (!folder && !target.closest('#content-list')) return
  const folderId = folder ? Number(folder.dataset.folderId) : null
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
  sensitiveAction: (action, id) => ipcRenderer.invoke('bridge:sensitive-action', action, id),
  selectFile: () => ipcRenderer.invoke('dialog:select-file'),
  selectFolder: (title) => ipcRenderer.invoke('dialog:select-folder', title),
  onBusinessError: (callback) => ipcRenderer.on('business-error', (_event, notice) => callback(notice)),
  onMenuAction: (callback) => ipcRenderer.on('menu-action', (_event, action) => callback(action))
})
