import fs from 'node:fs'
import path from 'node:path'

const TARGET = '.bookmanager-electron-data'
const MARKER = '.migration-complete'
function entryExists(value) { try { fs.lstatSync(value); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
const TRANSIENT = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort'])

// The legacy Electron single-instance lock must already be held before calling this.
// Never modify or remove the source; only publish a complete copied directory.
export function configureProjectUserData(app, projectDir) {
  const project = fs.realpathSync(projectDir)
  const source = app.getPath('userData')
  if (!path.isAbsolute(source)) throw new Error('Invalid legacy application data path')
  const target = path.join(project, TARGET)
  if (entryExists(target)) {
    const stat = fs.lstatSync(target), marker = path.join(target, MARKER)
    if (!stat.isDirectory() || stat.isSymbolicLink() || !fs.existsSync(marker) || !fs.lstatSync(marker).isFile()) throw new Error('Unverified project application data directory')
  } else {
    const temp = fs.mkdtempSync(path.join(project, '.bookmanager-electron-migration-'))
    try {
      if (entryExists(source)) {
        const stat = fs.lstatSync(source)
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid legacy application data directory')
        const realSource = fs.realpathSync(source)
        if (project === realSource || project.startsWith(realSource + path.sep) || realSource.startsWith(project + path.sep)) throw new Error('Overlapping application data paths')
        fs.cpSync(realSource, temp, { recursive: true, errorOnExist: true, filter: entry => {
          const name = path.basename(entry)
          if (TRANSIENT.has(name) || name === 'LOCK' || name === 'lockfile') return false
          const stat = fs.lstatSync(entry)
          const relative = path.relative(realSource, entry)
          if (stat.isSymbolicLink() && (relative === 'appearance' || relative.startsWith('appearance' + path.sep) || relative === '.instance-id')) throw new Error('Unsafe durable application data link')
          return !stat.isSymbolicLink() && (stat.isFile() || stat.isDirectory())
        } })
      }
      fs.writeFileSync(path.join(temp, MARKER), '1\n', { flag: 'wx', mode: 0o600 })
      if (entryExists(target)) throw new Error('Project application data appeared during migration')
      fs.renameSync(temp, target)
    } catch (error) {
      // The generated temporary directory belongs only to this migration.
      fs.rmSync(temp, { recursive: true, force: true })
      throw error
    }
  }
  app.setPath('userData', target)
  app.setPath('sessionData', target)
  return { source, target }
}
