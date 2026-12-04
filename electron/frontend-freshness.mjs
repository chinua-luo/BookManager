import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const MANIFEST = 'bookmanager-build.json'
function digest(base, paths, excluded = '') {
  const hash = createHash('sha256')
  function visit(relative) {
    if (relative === excluded) return
    const full = path.join(base, relative)
    const info = lstatSync(full)
    if (info.isSymbolicLink()) throw new Error('Symbolic link in build inputs or output')
    if (info.isDirectory()) {
      for (const name of readdirSync(full).sort()) visit(path.join(relative, name))
    } else if (info.isFile()) {
      hash.update(relative.split(path.sep).join('/') + '\0')
      hash.update(readFileSync(full)); hash.update('\0')
    } else throw new Error('Unsupported build input or output')
  }
  for (const relative of paths) visit(relative)
  return hash.digest('hex')
}
// Inspect a bounded set of installation metadata, not the full dependency tree.
// Package payloads and transitive in-place changes are not authenticated here.
function dependencyDigest(electronDir) {
  const hash = createHash('sha256')
  const config = JSON.parse(readFileSync(path.join(electronDir, 'package.json'), 'utf8'))
  const names = [...new Set([...Object.keys(config.dependencies || {}), ...Object.keys(config.devDependencies || {})])].sort()
  if (names.length > 128 || names.some(name => !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name))) throw new Error('Invalid dependency list')
  const root = path.join(electronDir, 'node_modules')
  const realRoot = names.length ? realpathSync(root) : root
  function record(label, file, optional = false, maxBytes = 2 * 1024 * 1024) {
    let resolved
    try { resolved = realpathSync(file) } catch (error) {
      if (optional && error.code === 'ENOENT') { hash.update(label + '\0missing\0'); return }
      throw error
    }
    const relative = path.relative(realRoot, resolved)
    if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || relative === '..') throw new Error('Dependency metadata outside node_modules')
    const stat = statSync(resolved)
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid dependency metadata')
    hash.update(label + '\0' + relative.split(path.sep).join('/') + '\0')
    hash.update(readFileSync(resolved)); hash.update('\0')
  }
  if (names.length) {
    record('modules', path.join(root, '.modules.yaml'), true)
    record('installed-lock', path.join(root, '.pnpm', 'lock.yaml'), true)
    for (const name of names) record(name, path.join(root, name, 'package.json'), false, 256 * 1024)
  }
  return hash.digest('hex')
}
export function frontendSourceDigest(electronDir) {
  const modules = readdirSync(electronDir).filter(name => name.endsWith('.mjs')).sort()
  return createHash('sha256').update(digest(electronDir, ['src', ...modules, 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'])).update(dependencyDigest(electronDir)).digest('hex')
}
export function writeFrontendManifest(electronDir, outputDir, expectedSource) {
  const source = frontendSourceDigest(electronDir)
  if (source !== expectedSource) throw new Error('Frontend sources changed during build')
  const output = digest(outputDir, readdirSync(outputDir).sort(), MANIFEST)
  writeFileSync(path.join(outputDir, MANIFEST), JSON.stringify({version:2, source, output}) + '\n')
}
export function verifyFrontendManifest(electronDir, outputDir) {
  const manifest = JSON.parse(readFileSync(path.join(outputDir, MANIFEST), 'utf8'))
  if (manifest.version !== 2 || typeof manifest.source !== 'string' || typeof manifest.output !== 'string') return false
  return manifest.source === frontendSourceDigest(electronDir) && manifest.output === digest(outputDir, readdirSync(outputDir).sort(), MANIFEST)
}
