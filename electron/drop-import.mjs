import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { lstat } from 'node:fs/promises'
import { safeImportErrors } from './import-details.mjs'

// Paths never leave this main-process registry. The renderer receives opaque IDs.
export function createDropImports({ post, read, stat = lstat, newId = randomUUID }) {
  const sessions = new Map()
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value)
  function resolve(batchId, itemId) {
    const batch = sessions.get(batchId)
    const item = batch?.items.get(itemId)
    if (!batch || !item) throw new Error('导入项目不可用，请重新拖入。')
    return { batch, item }
  }
  async function register(entries) {
    if (!Array.isArray(entries)) throw new Error('拖入内容无效。')
    const batchId = newId(), items = [], ignored = [], selected = new Map()
    for (let sourceIndex = 0; sourceIndex < entries.length; sourceIndex++) {
      const entry = entries[sourceIndex]
      if (!entry || typeof entry.path !== 'string' || !entry.path) {
        ignored.push({ sourceIndex, reason: entry?.kind === 'text' ? 'invalid' : 'no_path' }); continue
      }
      if (!path.isAbsolute(entry.path)) { ignored.push({ sourceIndex, reason: 'invalid' }); continue }
      try {
        const info = await stat(entry.path)
        const kind = info.isFile() ? 'file' : info.isDirectory() ? 'folder' : null
        if (!kind || info.isSymbolicLink()) { ignored.push({ sourceIndex, reason: 'unsupported' }); continue }
        const itemId = newId(), displayName = path.basename(entry.path)
        selected.set(itemId, { path: entry.path, kind, displayName })
        items.push({ itemId, kind, displayName, sourceIndex })
      } catch { ignored.push({ sourceIndex, reason: 'unsupported' }) }
    }
    sessions.set(batchId, { items: selected, running: null, cancelled: false })
    return { batchId, items, ignored }
  }
  async function candidate(batchId, itemId) {
    const { item } = resolve(batchId, itemId)
    if (item.kind !== 'file') throw new Error('不是普通文件。')
    const result = await post('/api/name-candidate', { path: item.path })
    return { nameParts: result.nameParts }
  }
  async function metadata(batchId, itemId) {
    const { item } = resolve(batchId, itemId)
    if (item.kind !== 'file') throw new Error('不是普通文件。')
    const result = await post('/api/name-metadata', { path: item.path })
    return { nameParts: result.nameParts, extracted: result.extracted === true }
  }
  async function execute(batchId, itemId, input) {
    const { batch, item } = resolve(batchId, itemId)
    if (batch.cancelled) return { state: 'skipped' }
    if (item.started) throw new Error('此项目已经执行，请先确认原结果。')
    if (batch.running) throw new Error('已有项目正在导入。')
    if (!input || !validId(input.libraryId) || !Array.isArray(input.folderIds) || !input.folderIds.length ||
        input.folderIds.some(id => !Number.isSafeInteger(id) || id <= 0) || !Array.isArray(input.tags)) {
      throw new Error('导入目标无效。')
    }
    const requestId = newId()
    batch.running = { requestId, kind: item.kind }
    try {
      const tree = await read('/api/tree')
      function contains(nodes, wanted) { return Array.isArray(nodes) && nodes.some(node => node.id === wanted || contains(node.children, wanted)) }
      if (tree.libraryId !== input.libraryId || input.folderIds.some(id => !contains(tree.folders, id))) {
        throw Object.assign(new Error('书库或目标已变化，本次已停止。'), { code: 'library_changed' })
      }
      if (batch.cancelled) return { state: 'skipped' }
      if (item.kind === 'folder') {
        if (input.folderIds.length !== 1) throw new Error('文件夹只支持一个目标。')
        batch.running.posted = true
        item.started = true
        try {
          const result = await post('/api/import/folder', { path: item.path, folderId: input.folderIds[0], libraryId: input.libraryId, tags: input.tags, jobId: requestId })
          const errors = safeImportErrors(result.errors)
          if (errors.length) {
            // A zero file count is a confirmed outcome, not proof that no
            // other changes or residual folders remain. Older responses without
            // a reliable count remain conservatively partial.
            if (result.fileCount === 0) return { state: 'failed', reason: 'no_files_imported', errors }
            return { state: 'partial', errors }
          }
          if (result.skippedEmpty === true) return { state: 'skipped', reason: 'empty_folder' }
          return { state: 'success' }
        } catch (error) {
          // Existing directory cancellation attempts cleanup, but tree-external
          // effects and interrupted cleanup may remain. Never claim skipped.
          if (error?.code === 'import_cancelled') return { state: 'partial' }
          throw error
        }
      }
      const nameParts = input.nameParts || (await candidate(batchId, itemId)).nameParts
      if (batch.cancelled) return { state: 'skipped' }
      let result
      item.started = true
      item.requestId = requestId
      try {
        result = await post('/api/import/file', { path: item.path, folderIds: input.folderIds, libraryId: input.libraryId, tags: input.tags, nameParts, note: input.note || '', requestId })
      } catch (error) {
        if (['target_missing', 'library_changed'].includes(error.code)) { item.started = false; item.requestId = null; throw error }
        if (['invalid_targets', 'invalid_request_id', 'invalid_name', 'file_unavailable', 'source_changed', 'library_busy', 'disk_full', 'permission_denied', 'unsupported_format', 'import_interrupted'].includes(error.code)) throw error
        try {
          const receipt = await read(`/api/import/requests/${requestId}`)
          if (receipt.state === 'success') result = receipt.result
          else if (receipt.state === 'failed') throw Object.assign(new Error('导入失败。'), { code: 'import_failed' })
          else return { state: 'unknown' }
        } catch (receiptError) {
          if (receiptError.code === 'import_failed') throw receiptError
          return { state: 'unknown' }
        }
      }
      if (!result?.stats || !Number.isInteger(result.stats.created) || !Array.isArray(result.entries)) return { state: 'unknown' }
      return { state: result.stats.created ? 'success' : 'existing', stats: result.stats, entries: result.entries, automatic: result.automatic || [] }
    } finally { batch.running = null }
  }
  async function status(batchId, itemId) {
    const { item } = resolve(batchId, itemId)
    if (item.kind !== 'file' || !item.requestId) return { state: 'unknown' }
    try {
      const receipt = await read(`/api/import/requests/${item.requestId}`)
      if (receipt.state === 'failed') return { state: 'failed' }
      if (receipt.state !== 'success' || !receipt.result?.stats || !Array.isArray(receipt.result.entries)) return { state: 'unknown' }
      const result = receipt.result
      return { state: result.stats.created ? 'success' : 'existing', stats: result.stats, entries: result.entries, automatic: result.automatic || [] }
    } catch { return { state: 'unknown' } }
  }
  async function cancel(batchId) {
    const batch = sessions.get(batchId)
    if (!batch) throw new Error('导入项目不可用。')
    batch.cancelled = true
    if (batch.running?.kind === 'folder' && batch.running.posted) {
      try { const result = await post(`/api/import/folder/cancel/${batch.running.requestId}`, {}); if (!result.cancelRequested) throw new Error('not running') }
      catch { batch.cancelled = false; throw new Error('无法请求取消，请重试。') }
    }
  }
  // Main-only: never expose these paths over IPC.
  function sources(batchId) {
    const batch = sessions.get(batchId)
    if (!batch || batch.running) throw new Error('导入项目不可用。')
    return Array.from(batch.items.values(), item => item.path)
  }
  function release(batchId) { const batch = sessions.get(batchId); if (batch && !batch.running) sessions.delete(batchId) }
  function clear() { sessions.clear() }
  return { register, candidate, metadata, execute, status, cancel, release, clear, sources }
}
