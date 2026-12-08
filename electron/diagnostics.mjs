import { appendFileSync, mkdirSync, readdirSync, lstatSync, copyFileSync, readFileSync, constants } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { format } from 'node:util'

// Copy historical main-process diagnostics without modifying either existing log.
export function copyLegacyMainLogs(sourceRoot, dataHome) {
  const source = path.join(sourceRoot, 'logs'), target = path.join(dataHome, 'logs')
  let names
  try { names = readdirSync(source) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  mkdirSync(target, { recursive: true })
  if (lstatSync(target).isSymbolicLink()) throw new Error('Invalid logs directory')
  for (const name of names) {
    if (!/^electron-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
    const file = path.join(source, name), stat = lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) continue
    const data = readFileSync(file), hash = createHash('sha256').update(data).digest('hex').slice(0, 16)
    const destination = path.join(target, name.replace('.jsonl', '.migrated-' + hash + '.jsonl'))
    try { copyFileSync(file, destination, constants.COPYFILE_EXCL) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
}

export function createMainLogger(directory, { token = '', fallback = value => process.stderr.write(value) } = {}) {
  return (...values) => {
    const now = new Date()
    let detail = format(...values).replace(/([?&](?:token|key|secret|password|api_key)=)[^&\s]+/gi, '$1<redacted>').replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>')
    if (token) detail = detail.split(token).join('<redacted>')
    const line = JSON.stringify({ timestamp: now.toISOString(), level: 'ERROR', process: 'electron-main', detail }) + '\n'
    try {
      const logs = path.join(typeof directory === 'function' ? directory() : directory, 'logs')
      mkdirSync(logs, { recursive: true })
      appendFileSync(path.join(logs, `electron-${now.toISOString().slice(0, 10)}.jsonl`), line, 'utf8')
    } catch {
      try { fallback(line) } catch { /* Logging must not recurse or open a dialog. */ }
    }
  }
}
