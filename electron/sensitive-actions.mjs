// Sensitive operations are constructed and confirmed in the main process.
const DEFINITIONS = {
  'delete-folder': { endpoint: id => `/api/folders/${id}/delete`, title: '删除文件夹', message: '删除此文件夹及子文件夹中的镜像？无镜像且未受缓存保护的底层文件可能在正常退出时永久清理。' },
  'delete-item': { endpoint: id => `/api/items/${id}/delete`, title: '删除镜像', message: '删除此镜像？' },
  'delete-underlying': { endpoint: id => `/api/items/${id}/delete-underlying`, title: '永久删除底层文件', message: '永久删除底层文件及其所有镜像？此操作无法撤回。' },
  'replace': { endpoint: id => `/api/documents/${id}/replace`, title: '替换底层文件', message: '替换后所有镜像都会显示新内容。继续吗？', select: 'file', key: 'path' },
  'export': { endpoint: id => `/api/folders/${id}/export`, title: '导出文件夹', message: '导出书库当前已保存的版本？', select: 'folder', key: 'targetPath' },
  'migrate': { endpoint: () => '/api/settings/data/migrate', title: '迁移书库', message: '将书库迁移到所选目录？原书库将保留。', select: 'folder', key: 'path', noId: true }
}

export function isTrustedSender(event, window, origin) {
  if (!window || window.isDestroyed() || !origin || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false
  try { return new URL(event.senderFrame.url).origin === new URL(origin).origin } catch { return false }
}

export function createMutationGate() {
  let exclusive = false
  const active = new Set()
  return {
    async normal(run, { cancellation = false } = {}) {
      if (exclusive && !cancellation) throw new Error('敏感操作正在进行，请稍候')
      const task = Promise.resolve().then(run)
      active.add(task)
      try { return await task } finally { active.delete(task) }
    },
    async sensitive(run) {
      if (exclusive) throw new Error('敏感操作正在进行，请稍候')
      exclusive = true
      try {
        while (active.size) await Promise.allSettled([...active])
        return await run()
      } finally { exclusive = false }
    }
  }
}

export function createSensitiveActions({ trusted, select, confirm, post, read, generation = () => 0 }) {
  let pending = false
  return async function invoke(event, action, input) {
    const revision = generation()
    const assertTrusted = () => { if (!trusted(event) || generation() !== revision) throw new TypeError('Untrusted sender') }
    assertTrusted()
    if (!Object.hasOwn(DEFINITIONS, action)) throw new TypeError('Unknown sensitive action')
    const def = DEFINITIONS[action]
    if (def.noId ? input !== undefined : !Number.isSafeInteger(input) || input <= 0) throw new TypeError('Invalid object identifier')
    if (pending) throw new Error('操作正在进行，请稍候')
    pending = true
    try {
      let selected
      if (def.select) {
        selected = await select(def.select, def.title)
        assertTrusted()
        if (!selected) return null
        if (typeof selected !== 'string') throw new TypeError('Invalid selection')
      }
      let detail = ''
      let prompt = def.message
      if (!def.noId) {
        const kind = ['export', 'delete-folder'].includes(action) ? 'folders' : action === 'replace' ? 'documents' : 'items'
        const info = await read(`/api/internal/confirmation/${kind}/${input}`)
        assertTrusted()
        if (action === 'delete-item') {
          if (!Number.isSafeInteger(info.mirrorCount) || info.mirrorCount < 1) throw new TypeError('Invalid mirror count')
          prompt = info.mirrorCount === 1 ? '删除此唯一镜像？' : '删除此镜像？'
        }
        if (kind === 'folders') {
          detail = `\n书库路径：${info.folderPath}\n子文件夹：${info.folderCount}；文件：${info.itemCount}`
          if (action === 'export') detail += `\n书库去重大小：${info.uniqueSize} 字节（导出大小可能更大）\n目标位置下将创建同名文件夹：${info.name}`
        } else {
          detail = `\n${kind === 'documents' ? '其中一个镜像' : '文件'}：${info.name}\n书库路径：${info.folderPath}\n同一底层文档的镜像：${info.mirrorCount} 个`
        }
      }
      const message = `${prompt}${def.noId ? '' : `\n对象编号：${input}`}${detail}${selected ? `\n所选位置：${selected}` : ''}`
      if (!await confirm(def.title, message)) return null
      assertTrusted()
      return await post(def.endpoint(input), def.key ? { [def.key]: selected } : {})
    } finally { pending = false }
  }
}
