import fs from 'node:fs'
import path from 'node:path'

// Explicit opt-in for local acceptance only; the normal app path is untouched.
export function configureAcceptanceProfile(app, env, actualProjectDir) {
  if (env.BOOKMANAGER_ACCEPTANCE_USER_DATA === undefined) return false
  const values = [env.BOOKMANAGER_ACCEPTANCE_USER_DATA, env.BOOKMANAGER_DATA_HOME, env.BOOKMANAGER_PROJECT_DIR]
  if (values.some(value => typeof value !== 'string' || !path.isAbsolute(value))) throw new Error('Acceptance mode requires three absolute directory paths')
  const dirs = values.map(value => {
    const resolved = fs.realpathSync(value)
    if (!fs.statSync(resolved).isDirectory()) throw new Error('Acceptance path must be a directory')
    return resolved
  })
  if (dirs.some(dir => dir === path.parse(dir).root)) throw new Error('Acceptance directories cannot be a filesystem root')
  if (dirs[2] !== fs.realpathSync(actualProjectDir)) throw new Error('Acceptance project must match the running checkout')
  const contains = (parent, child) => {
    const relative = path.relative(parent, child)
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  }
  const overlaps = (a, b) => contains(a, b) || contains(b, a)
  if (overlaps(dirs[0], dirs[1]) || overlaps(dirs[0], dirs[2]) || overlaps(dirs[1], dirs[2])) throw new Error('Acceptance directories must be separate')
  app.setPath('userData', dirs[0])
  app.setPath('sessionData', dirs[0])
  return true
}
