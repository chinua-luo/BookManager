import { promises as fs, constants } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export const MAX_FONT_BYTES = 64 * 1024 * 1024
const idPattern = /^[a-f0-9]{32}$/
const themes = new Set(['default', 'warm', 'green', 'yellow', 'paper', 'gray', 'dark'])
function normalizeFont(font) {
  return font?.kind === 'imported' && typeof font.id === 'string' && idPattern.test(font.id) ? { kind: 'imported', id: font.id }
    : font?.kind === 'system' && typeof font.name === 'string' && font.name.length > 0 && font.name.length <= 256 ? { kind: 'system', name: font.name }
      : { kind: 'default' }
}
export function normalizeAppearance(value) {
  const font = normalizeFont(value?.font)
  return {
    theme: themes.has(value?.theme) ? value.theme : 'default',
    font,
    fontEnglish: value && Object.hasOwn(value, 'fontEnglish') ? normalizeFont(value.fontEnglish) : { ...font }
  }
}

// Validate SFNT directory bounds before passing any untrusted bytes to the renderer.
export function validateFont(data) {
  if (!Buffer.isBuffer(data) || data.length < 12 || data.length > MAX_FONT_BYTES) throw new Error('字体文件大小无效')
  const signature = data.readUInt32BE(0)
  if (signature !== 0x00010000 && signature !== 0x4f54544f) throw new Error('字体格式无效')
  const count = data.readUInt16BE(4)
  if (!count || count > 256 || 12 + count * 16 > data.length) throw new Error('字体目录无效')
  const tags = new Set()
  const tables = new Map()
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16, tag = data.toString('latin1', at, at + 4), offset = data.readUInt32BE(at + 8), length = data.readUInt32BE(at + 12)
    if (tags.has(tag) || offset < 12 + count * 16 || offset > data.length || length > data.length - offset) throw new Error('字体表无效')
    tags.add(tag); tables.set(tag, { offset, length })
  }
  if (!['head', 'maxp', 'cmap', 'name'].every(tag => tags.has(tag))) throw new Error('字体缺少必要数据')
  const head = tables.get('head'), maxp = tables.get('maxp'), cmap = tables.get('cmap'), name = tables.get('name')
  if (head.length < 54 || data.readUInt32BE(head.offset + 12) !== 0x5f0f3cf5 || maxp.length < 6 || cmap.length < 4 || name.length < 6) throw new Error('字体表结构无效')
  return true
}

async function readBounded(handle, size) {
  const data = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await handle.read(data, offset, size - offset, offset)
    if (!bytesRead) throw new Error('字体文件已更改')
    offset += bytesRead
  }
  const probe = Buffer.alloc(1)
  if ((await handle.read(probe, 0, 1, size)).bytesRead) throw new Error('字体文件已更改')
  return data
}

export function createAppearanceStore(userData) {
  const dir = path.join(userData, 'appearance'), fonts = path.join(dir, 'fonts'), settings = path.join(dir, 'settings.json')
  async function assertDirectory(target) {
    const stat = await fs.lstat(target)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('外观存储目录无效')
  }
  async function checkDirectories() { await assertDirectory(dir); await assertDirectory(fonts) }
  async function ensure() {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 }); await assertDirectory(dir)
    await fs.mkdir(fonts, { recursive: true, mode: 0o700 }); await checkDirectories()
  }
  async function atomic(file, contents) {
    const temp = path.join(dir, '.' + randomBytes(16).toString('hex') + '.tmp')
    let created = false
    try { await fs.writeFile(temp, contents, { flag: 'wx', mode: 0o600 }); created = true; await fs.rename(temp, file) }
    finally { if (created) await fs.unlink(temp).catch(() => {}) }
  }
  async function readJsonFile(file) {
    const before = await fs.lstat(file)
    if (!before.isFile() || before.isSymbolicLink() || before.size > 4096) throw new Error('配置无效')
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try { const stat = await handle.stat(); if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) throw new Error('配置已更改'); return JSON.parse((await readBounded(handle, stat.size)).toString('utf8')) }
    finally { await handle.close() }
  }
  async function load() { try { await assertDirectory(dir); return normalizeAppearance(await readJsonFile(settings)) } catch { return normalizeAppearance(null) } }
  async function save(value) { const normalized = normalizeAppearance(value); await ensure(); await atomic(settings, JSON.stringify(normalized)); return normalized }
  async function list() {
    try {
      await checkDirectories()
      const entries = await fs.readdir(fonts)
      const result = []
      for (const filename of entries) {
        const match = /^([a-f0-9]{32})\.json$/.exec(filename); if (!match) continue
        try {
          const meta = await readJsonFile(path.join(fonts, filename))
          const stat = await fs.lstat(path.join(fonts, match[1] + '.font'))
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_FONT_BYTES && typeof meta.name === 'string' && meta.name.length <= 256) result.push({ id: match[1], name: meta.name })
        } catch { /* Ignore incomplete or corrupt entries. */ }
      }
      return result.sort((a, b) => a.name.localeCompare(b.name))
    } catch { return [] }
  }
  async function importFile(source) {
    if (!/\.(ttf|otf)$/i.test(source)) throw new Error('请选择 TTF 或 OTF 字体')
    const before = await fs.lstat(source)
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('字体文件无效')
    if (before.size > MAX_FONT_BYTES) throw new Error('字体文件超过 64 MB')
    if (before.size < 12) throw new Error('字体文件无效')
    const handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    let data
    try {
      const after = await handle.stat()
      if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size) throw new Error('字体文件已更改')
      data = await readBounded(handle, after.size)
      validateFont(data)
    } finally { await handle.close() }
    await ensure()
    const id = randomBytes(16).toString('hex'), dest = path.join(fonts, id + '.font'), meta = path.join(fonts, id + '.json')
    const name = path.basename(source).slice(0, 256)
    const temp = path.join(fonts, '.' + id + '.tmp')
    let linked = false, created = false
    try {
      await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 }); created = true
      await fs.link(temp, dest); linked = true
      await fs.writeFile(meta, JSON.stringify({ name }), { flag: 'wx', mode: 0o600 })
    } catch (error) { if (linked) await fs.unlink(dest).catch(() => {}); throw error }
    finally { if (created) await fs.unlink(temp).catch(() => {}) }
    return { id, name }
  }
  async function bytes(id) {
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('字体标识无效')
    if (!(await list()).some(item => item.id === id)) throw new Error('字体不可用')
    const file = path.join(fonts, id + '.font'), before = await fs.lstat(file)
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_FONT_BYTES) throw new Error('字体不可用')
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try { const stat = await handle.stat(); if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) throw new Error('字体已更改'); const data = await readBounded(handle, stat.size); validateFont(data); return data }
    finally { await handle.close() }
  }
  async function remove(id) {
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('字体标识无效')
    if (!(await list()).some(item => item.id === id)) throw new Error('字体不可用')
    const current = await load()
    const font = current.font.kind === 'imported' && current.font.id === id ? { kind: 'default' } : current.font
    const fontEnglish = current.fontEnglish.kind === 'imported' && current.fontEnglish.id === id ? { kind: 'default' } : current.fontEnglish
    if (font !== current.font || fontEnglish !== current.fontEnglish) await save({ ...current, font, fontEnglish })
    await fs.unlink(path.join(fonts, id + '.json'))
    await fs.unlink(path.join(fonts, id + '.font'))
  }
  return { load, save, list, importFile, bytes, remove }
}
