import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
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
export function frontendSourceDigest(electronDir) {
  const modules = readdirSync(electronDir).filter(name => name.endsWith('.mjs')).sort()
  return digest(electronDir, ['src', ...modules, 'package.json', 'pnpm-lock.yaml'])
}
export function writeFrontendManifest(electronDir, outputDir, expectedSource) {
  const source = frontendSourceDigest(electronDir)
  if (source !== expectedSource) throw new Error('Frontend sources changed during build')
  const output = digest(outputDir, readdirSync(outputDir).sort(), MANIFEST)
  writeFileSync(path.join(outputDir, MANIFEST), JSON.stringify({version:1, source, output}) + '\n')
}
export function verifyFrontendManifest(electronDir, outputDir) {
  const manifest = JSON.parse(readFileSync(path.join(outputDir, MANIFEST), 'utf8'))
  if (manifest.version !== 1 || typeof manifest.source !== 'string' || typeof manifest.output !== 'string') return false
  return manifest.source === frontendSourceDigest(electronDir) && manifest.output === digest(outputDir, readdirSync(outputDir).sort(), MANIFEST)
}
