import { normalizeAppearance } from './appearance-store.mjs'

// Never put a user-selected path, font name, bytes or raw OS error into operation logs.
export function appearanceErrorReason(error) {
  const message = String(error?.message || '')
  const known = new Set(['请选择 TTF 或 OTF 字体', '字体文件无效', '字体文件超过 64 MB', '字体文件大小无效', '字体文件已更改', '字体格式无效', '字体目录无效', '字体表无效', '字体缺少必要数据', '字体表结构无效', '外观存储目录无效', '字体加载失败', '外观设置会话已结束'])
  if (known.has(message)) return message
  const code = String(error?.code || '')
  return ['EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EIO', 'EMFILE'].includes(code) ? code : '未知错误'
}

export function fontImportMessage(error) {
  const reason = appearanceErrorReason(error)
  if (reason === '字体文件超过 64 MB') return '字体文件超过 64 MB，请选择较小的 TTF 或 OTF 字体。'
  if (reason === 'EACCES' || reason === 'EPERM') return '无法读取字体或写入字体库，请检查文件和目录权限。'
  if (reason === 'ENOSPC') return '磁盘空间不足，无法导入字体。'
  if (reason === 'ENOENT' || reason === '字体文件已更改') return '字体文件不存在或已更改，请重新选择。'
  if (reason.startsWith('字体') || reason.startsWith('请选择')) return '字体文件无效或不受支持，请选择完整的 TTF 或 OTF 字体。'
  return '字体导入失败，请检查字体文件和存储空间后重试。'
}

export function createAppearanceOperations({ store, log, now = () => performance.now() }) {
  async function record(event, message, result, started, error) {
    try { await log({ event, message, result, durationMs: now() - started, ...(error ? { error: appearanceErrorReason(error) } : {}) }) } catch { /* Logging cannot change an operation result. */ }
  }
  async function run(event, message, action) {
    const started = now()
    try { const value = await action(); await record(event, message, 'success', started); return value }
    catch (error) { await record(event, message, 'failure', started, error); throw error }
  }
  return {
    async save(value, intent) {
      const before = await store.load(), next = normalizeAppearance(value)
      const themeChanged = intent === 'theme' || before.theme !== next.theme
      const fontChanged = intent === 'font' || JSON.stringify([before.font, before.fontEnglish]) !== JSON.stringify([next.font, next.fontEnglish])
      const started = now()
      try {
        const saved = await store.save(value)
        if (themeChanged) await record('appearance.theme.change', '更改主题', 'success', started)
        if (fontChanged) await record('appearance.font.apply', '应用字体设置', 'success', started)
        return saved
      } catch (error) {
        if (themeChanged) await record('appearance.theme.change', '更改主题', 'failure', started, error)
        if (fontChanged) await record('appearance.font.apply', '应用字体设置', 'failure', started, error)
        if (!themeChanged && !fontChanged) await record('appearance.settings.save', '保存外观设置', 'failure', started, error)
        throw error
      }
    },
    importFile: source => run('appearance.font.import', '导入字体', () => store.importFile(source)),
    importFailure: error => record('appearance.font.import', '导入字体', 'failure', now(), error),
    remove: id => run('appearance.font.remove', '删除字体', () => store.remove(id)),
    systemFailure: (stage, error) => record('appearance.font.system', stage === 'resolve' ? '解析系统字体' : '读取系统字体列表', 'failure', now(), error),
    applyFailure: () => record('appearance.font.apply', '应用字体设置', 'failure', now(), new Error('字体加载失败')),
    async preview(scope, kind, result) {
      if (!['zh', 'en'].includes(scope) || !['default', 'system', 'imported'].includes(kind) || !['success', 'failure'].includes(result)) return
      const label = scope === 'zh' ? '中文' : '英文'
      await record('appearance.font.preview', '预览' + label + '字体', result, now(), result === 'failure' ? new Error('字体加载失败') : undefined)
    }
  }
}
