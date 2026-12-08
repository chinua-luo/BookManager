import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAppearanceStore, normalizeAppearance, validateFont, MAX_FONT_BYTES } from '../appearance-store.mjs'

function font() {
  const tags = [['head', 54], ['maxp', 6], ['cmap', 4], ['name', 6]]
  const header = 12 + tags.length * 16
  const result = Buffer.alloc(header + tags.reduce((n, [, size]) => n + size, 0))
  result.writeUInt32BE(0x00010000, 0); result.writeUInt16BE(tags.length, 4)
  let offset = header
  tags.forEach(([tag, size], index) => {
    const at = 12 + index * 16
    result.write(tag, at, 'latin1'); result.writeUInt32BE(offset, at + 8); result.writeUInt32BE(size, at + 12)
    if (tag === 'head') result.writeUInt32BE(0x5f0f3cf5, offset + 12)
    offset += size
  })
  return result
}
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bookmanager-appearance-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}
test('normalizes untrusted or old preferences to safe defaults', () => {
  assert.deepEqual(normalizeAppearance({ theme: 'bogus', font: { kind: 'imported', id: '../file' } }), { theme: 'default', font: { kind: 'default' }, fontEnglish: { kind: 'default' } })
  assert.deepEqual(normalizeAppearance({ theme: 'dark', font: { kind: 'system', name: 'Arial' } }), { theme: 'dark', font: { kind: 'system', name: 'Arial' }, fontEnglish: { kind: 'system', name: 'Arial' } })
})
test('preserves independent choices and migrates old single font', () => {
  const old = { theme: 'warm', font: { kind: 'system', name: 'Old' } }
  assert.deepEqual(normalizeAppearance(old).fontEnglish, old.font)
  const choices = normalizeAppearance({ ...old, fontEnglish: { kind: 'system', name: 'Latin' } })
  assert.equal(choices.font.name, 'Old'); assert.equal(choices.fontEnglish.name, 'Latin')
  assert.equal(normalizeAppearance({ ...old, fontEnglish: { kind: 'imported', id: '../bad' } }).fontEnglish.kind, 'default')
})

test('accepts valid TrueType files above the previous size limit', async t => {
  const dir = await fixture(t), store = createAppearanceStore(path.join(dir, 'user'))
  const large = path.join(dir, 'large-valid.ttf')
  await fs.writeFile(large, Buffer.concat([font(), Buffer.alloc(21 * 1024 * 1024)]))
  const entry = await store.importFile(large)
  assert.ok((await store.bytes(entry.id)).length > 20 * 1024 * 1024)
})

test('rejects malformed and truncated SFNT structures', () => {
  assert.equal(validateFont(font()), true)
  assert.throws(() => validateFont(Buffer.from('not a font')))
  const invalid = font(); invalid.writeUInt32BE(0xffffffff, 20); assert.throws(() => validateFont(invalid))
  const badMagic = font(); badMagic.writeUInt32BE(0, 12 + 4 * 16 + 12); assert.throws(() => validateFont(badMagic))
})
test('imports isolated copy, persists selection, rejects traversal, and removes safely', async t => {
  const dir = await fixture(t), source = path.join(dir, 'book.ttf'), original = font()
  await fs.writeFile(source, original)
  const store = createAppearanceStore(path.join(dir, 'user'))
  const entry = await store.importFile(source)
  assert.match(entry.id, /^[a-f0-9]{32}$/)
  assert.deepEqual(await store.list(), [entry]); assert.deepEqual(await store.bytes(entry.id), original)
  await store.save({ theme: 'green', font: { kind: 'imported', id: entry.id } })
  const reopened = createAppearanceStore(path.join(dir, 'user'))
  assert.deepEqual(await reopened.load(), { theme: 'green', font: { kind: 'imported', id: entry.id }, fontEnglish: { kind: 'imported', id: entry.id } })
  await assert.rejects(reopened.bytes('../book.ttf')); await assert.rejects(reopened.remove('../book.ttf'))
  await reopened.save({ theme: 'green', font: { kind: 'system', name: 'Chinese' }, fontEnglish: { kind: 'imported', id: entry.id } })
  await reopened.remove(entry.id)
  assert.deepEqual(await reopened.load(), { theme: 'green', font: { kind: 'system', name: 'Chinese' }, fontEnglish: { kind: 'default' } })
  assert.deepEqual(await reopened.list(), []); assert.deepEqual(await fs.readFile(source), original)
})
test('rejects symlinks, oversized, special, corrupt and wrong extension', async t => {
  const dir = await fixture(t), store = createAppearanceStore(path.join(dir, 'user'))
  const valid = path.join(dir, 'valid.ttf'); await fs.writeFile(valid, font())
  const link = path.join(dir, 'link.ttf'); await fs.symlink(valid, link)
  await assert.rejects(store.importFile(link))
  const large = path.join(dir, 'large.ttf'); const handle = await fs.open(large, 'w'); await handle.truncate(MAX_FONT_BYTES + 1); await handle.close()
  await assert.rejects(store.importFile(large)); await assert.rejects(store.importFile(dir))
  const bad = path.join(dir, 'bad.otf'); await fs.writeFile(bad, 'fake font'); await assert.rejects(store.importFile(bad))
  const wrong = path.join(dir, 'wrong.txt'); await fs.writeFile(wrong, font()); await assert.rejects(store.importFile(wrong))
  assert.deepEqual(await store.list(), [])
})
test('rejects a symlinked appearance directory without touching its target', async t => {
  const dir = await fixture(t), target = path.join(dir, 'other'), user = path.join(dir, 'user')
  await fs.mkdir(target); await fs.mkdir(user); await fs.symlink(target, path.join(user, 'appearance'))
  const store = createAppearanceStore(user)
  await assert.rejects(store.save({ theme: 'dark' }))
  assert.deepEqual(await fs.readdir(target), [])
})
test('corrupt settings and missing imported fonts never prevent load', async t => {
  const dir = await fixture(t), store = createAppearanceStore(dir)
  await store.save({ theme: 'dark' })
  await fs.writeFile(path.join(dir, 'appearance', 'settings.json'), '{')
  assert.deepEqual(await store.load(), { theme: 'default', font: { kind: 'default' }, fontEnglish: { kind: 'default' } })
  await assert.rejects(store.bytes('a'.repeat(32)))
})
