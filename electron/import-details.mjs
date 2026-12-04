// Directory errors are untrusted data; never display paths or arbitrary backend text.
const REASONS = Object.freeze({ no_extension: '文件没有扩展名', unsupported_format: '不支持的文件格式', invalid_document: '文件内容无效', read_error: '无法读取', import_failed: '导入失败' })
const safePart = value => typeof value === 'string' && value.length > 0 && value.length <= 255 && value !== '.' && value !== '..' && !/[\/\\\x00-\x1f\x7f]/.test(value) && !/^[a-zA-Z]:/.test(value)
export function safeImportErrors(errors) {
  if (!Array.isArray(errors)) return []
  return errors.map((entry, index) => ({
    components: Array.isArray(entry?.components) && entry.components.length && entry.components.every(safePart) ? entry.components : [`项目 ${index + 1}`],
    reason: Object.hasOwn(REASONS, entry?.reason) ? entry.reason : 'import_failed'
  }))
}
export function importErrorLines(errors) {
  return safeImportErrors(errors).map(entry => entry.components.join(' / ') + '：' + REASONS[entry.reason])
}
