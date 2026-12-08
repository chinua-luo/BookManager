// Only curated business messages cross the Electron IPC error boundary.
export function userError(value, context = '') {
  const raw = String(value?.message || value || '')
  const rules = [
    [/内网|回环|private|loopback|SSRF|安全策略|不安全|公网/i, '安全拦截', '目标地址属于内网 / 回环地址或不安全地址，已被安全策略拦截', 'unsafe_address'],
    [/ENOSPC|No space left|磁盘空间/i, '磁盘空间不足', '剩余空间不足，无法完成本次操作', 'disk_full'],
    [/EACCES|EPERM|Permission denied|权限/i, '权限不足', '无法访问所需文件，请检查文件夹权限', 'permission_denied'],
    [/格式不支持|不支持.*格式|unsupported.*format/i, '导入失败', '该文件格式不支持，无法导入书库', 'unsupported_format'],
    [/请先选择文件/, '请选择文件', '请先选择需要操作的文件', 'selection_required'],
    [/无法读取|不存在|No such file|ENOENT/i, '文件不可用', '文件或文件夹不存在或无法读取，请检查后重试', 'file_unavailable'],
    [/网址|URL|https?:|系列编号/i, '网址无效', '请输入有效的公开网址或 Springer 系列编号', 'invalid_url']
  ]
  for (const [pattern, title, msg, errorType] of rules) if (pattern.test(raw)) return { title, msg, errorType, level: 'error' }
  const labels = context.includes('/export') ? ['导出失败', '文件夹导出失败，请检查导出位置是否可写或是否已存在同名文件夹后重试']
    : context.includes('/import') ? ['导入失败', '文件导入失败，请检查文件是否可读取且内容完整']
    : context.includes('/search') ? ['搜索失败', '搜索执行失败，请检查搜索条件后重试']
    : context.includes('/crawl') ? ['爬取失败', '未能完成爬取，请检查网址、网络连接和站点访问限制']
    : context.includes('/settings/cache/clear') ? ['缓存清理失败', '未能清理缓存，请关闭正在使用缓存文件的程序后重试']
    : context.includes('/settings/data') ? ['迁移失败', '数据迁移失败，请检查目标文件夹为空且具有写入权限']
    : context.includes('/settings') ? ['设置保存失败', '未能保存设置，请检查输入内容后重试']
    : ['操作失败', '未能完成操作，请检查输入和文件状态后重试']
  return { title: labels[0], msg: labels[1], errorType: `operation_failed:${context || 'unknown'}`, level: 'error' }
}
export function notificationFromError(value) {
  // Electron decorates thrown errors; recover only our own curated fields.
  const raw = String(value?.message || value || '')
  const match = raw.match(/BM_NOTICE:(\{[^\n]+\})$/)
  if (match) {
    try {
      const parsed = JSON.parse(match[1])
      if (typeof parsed.msg === 'string' && typeof parsed.title === 'string' && typeof parsed.errorType === 'string') return parsed
    } catch { /* Fall back to a safe message. */ }
  }
  return userError(value)
}
export function businessError(value, context, fatal = false) {
  const structured = value && typeof value === 'object' && typeof value.error_type === 'string' && typeof value.msg === 'string'
  const titles = { font_import_failed: '字体导入失败', library_changed: '当前书库已变化', import_state_unavailable: '导入记录无法保存或读取', import_unknown: '导入结果待确认', invalid_targets: '请选择存放文件夹', target_missing: '目标文件夹已失效', request_conflict: '导入请求冲突', import_pending: '导入结果待确认', import_interrupted: '导入已中断', invalid_request_id: '导入请求无效', source_changed: '源文件已变化', library_busy: '书库繁忙', invalid_name: '名称填写有误', unsafe_address: '安全拦截', unsafe_file_type: '文件类型受限', disk_full: '磁盘空间不足', permission_denied: '权限不足', import_partial: '部分导入失败', import_failed: '导入失败', search_failed: '搜索失败', crawl_failed: '爬取失败', crawl_partial: '爬取结果提醒', crawl_fallback: '未能下载文档', cache_clear_failed: '缓存清理失败', migration_failed: '迁移失败', settings_failed: '设置保存失败', folder_operation_failed: '文件夹操作失败', document_operation_failed: '文件操作失败', export_conflict: '导出目标已存在', export_target_invalid: '导出位置无效', export_source_missing: '导出源文件缺失', export_folder_missing: '文件夹不存在', export_failed: '导出失败' }
  const notice = structured ? { title: titles[value.error_type] || '操作提醒', msg: value.msg, errorType: value.error_type, level: value.level === 'warning' ? 'warning' : 'error' } : fatal ? { title: '程序异常', msg: '后端服务连接失败，请重启软件', errorType: 'backend', level: 'fatal' } : userError(value, context)
  return new Error(`BM_NOTICE:${JSON.stringify(notice)}`)
}
export function importSummary(result) {
  if (result._notification) return result._notification
  const failed = result.errors?.length || 0
  return failed ? { level: result.fileCount ? 'warning' : 'error', title: result.fileCount ? '部分导入失败' : '导入失败', errorType: 'import_partial', msg: `共 ${result.fileCount + failed} 个文件，成功导入 ${result.fileCount} 个，${failed} 个因无法读取或导入失败被跳过` } : null
}
export function crawlSummary(result) {
  if (result._notification) return result._notification
  const stats = result.stats || {}
  const messages = (result.messages || []).map(String)
  const skipped = (stats.skipped_cross_origin || 0) + (stats.skipped_safe_block || 0)
    + (stats.skipped_duplicate || 0) + (stats.skipped_quota || 0) + (stats.failed || 0)
  const fallback = messages.some(msg => msg.includes('所有下载链接均失败'))
  const warnings = messages.some(msg => /^(跳过|安全拦截|起始网址发生重定向|请求配额)/.test(msg))
  if (!skipped && !fallback && !warnings) return null
  return { title: fallback ? '未能下载文档' : '爬取结果提醒', level: 'warning', errorType: 'crawl_partial',
    msg: fallback ? '文档下载失败，已保存源页面供后续查看。请检查站点访问限制或更换网址。'
      : `已导入 ${result.downloaded} 个文件；${skipped} 个链接因访问失败、安全限制、重复或配额限制被跳过。` }
}
export function createFatalReporter(show, now = Date.now) {
  const recent = new Map()
  return (type, title, msg) => {
    const time = now()
    if (recent.has(type) && time - recent.get(type) < 10000) return false
    recent.set(type, time); show(title, msg); return true
  }
}
