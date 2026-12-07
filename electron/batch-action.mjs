// Batch mutations are only reachable through this trusted, confirmed IPC path.
export function createBatchAction({ trusted, generation, gate, post, confirm }) {
  return (event, request) => {
    const revision = generation()
    const assertTrusted = () => {
      if (!trusted(event) || generation() !== revision) throw new TypeError('Untrusted sender')
    }
    assertTrusted()
    if (!request || typeof request !== 'object' || Array.isArray(request)
        || Object.keys(request).sort().join(',') !== 'action,library_id,objects,target_id'
        || !['move', 'delete', 'mirror'].includes(request.action)
        || typeof request.library_id !== 'string' || !request.library_id.trim() || request.library_id.length > 256
        || !Array.isArray(request.objects) || request.objects.length < 1 || request.objects.length > 500
        || (request.action === 'delete' ? request.target_id !== null : !Number.isSafeInteger(request.target_id) || request.target_id <= 0)) {
      throw new TypeError('Invalid batch request')
    }
    const seen = new Set()
    const objects = request.objects.map(obj => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).sort().join(',') !== 'id,kind'
          || !['file', 'folder'].includes(obj.kind) || !Number.isSafeInteger(obj.id) || obj.id <= 0) throw new TypeError('Invalid batch object')
      const key = obj.kind + ':' + obj.id
      if (seen.has(key)) throw new TypeError('Duplicate batch object')
      seen.add(key)
      return { kind: obj.kind, id: obj.id }
    })
    if (request.action === 'mirror' && objects.some(obj => obj.kind !== 'file')) throw new TypeError('Invalid batch mirror')
    const payload = { action: request.action, library_id: request.library_id, objects, target_id: request.target_id }
    return gate.sensitive(async () => {
      assertTrusted()
      const preview = await post('/api/internal/batch/preview', payload)
      assertTrusted()
      const label = { move: '移动', delete: '删除', mirror: '镜像' }[payload.action]
      const impact = '文件夹 ' + preview.folderCount + ' 个，文件 ' + preview.fileCount + ' 个；文件夹内另有子文件夹 ' + preview.nestedFolderCount + ' 个、文件 ' + preview.nestedFileCount + ' 个。'
      const warning = payload.action === 'delete' ? '\n本次仅删除文件夹和镜像；无镜像且未受缓存保护的底层文件可能在正常退出时永久清理。' + (preview.folderCount ? '包含文件夹的删除无法撤销。' : '可撤销本次删除。') : payload.action === 'mirror' ? '\n可撤销本次镜像。' : '\n可撤销本次移动。'
      const destination = preview.targetName ? '\n目标文件夹：' + preview.targetName : ''
      const names = Array.isArray(preview.names) ? '\n对象：\n' + preview.names.join('\n') + (preview.folderCount + preview.fileCount > preview.names.length ? '\n…其余对象未列出' : '') : ''
      if (!await confirm('批量' + label, impact + names + destination + warning)) return null
      assertTrusted()
      return post('/api/internal/batch/execute', { ...payload, fingerprint: preview.fingerprint })
    })
  }
}
