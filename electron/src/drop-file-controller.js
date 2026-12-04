import { businessError } from '../user-errors.mjs'

// Adapts a dropped file to the existing name dialog. Pending is memory-only.
export function createDropFileController(api, libraryId, batchId, itemId) {
  return {
    libraryId, pending: null, lastRequestId: '',
    async run(payload) {
      let result
      if (this.pending) result = await api.dropStatus(batchId, itemId)
      else {
        this.pending = { payload }
        result = await api.dropExecute(batchId, itemId, {
          libraryId, folderIds: payload.folderIds, tags: payload.tags,
          nameParts: payload.nameParts, note: payload.note
        })
      }
      if (result.state === 'unknown') throw businessError({ error_type: 'outcome_unknown', msg: '导入结果尚未确认，请确认原结果或检查书库。', level: 'warning' })
      this.pending = null
      if (result.state === 'blocked') {
        const changed = result.reason === 'library_changed'
        throw businessError({ error_type: changed ? 'library_changed' : 'target_missing', msg: changed ? '书库已变化，本次未导入；请切回原书库或关闭窗口。' : '目标文件夹已失效，本次未导入；请选择其他目标。', level: 'warning' })
      }
      if (result.state !== 'success' && result.state !== 'existing') {
        const unsupported = result.reason === 'unsupported_format'
        throw businessError({ error_type: unsupported ? 'unsupported_format' : 'import_failed', msg: unsupported ? '该文件格式不支持，无法导入书库。' : '未能导入，请检查来源及目标。', level: 'error' })
      }
      return result
    }
  }
}
