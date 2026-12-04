import { randomUUID } from 'node:crypto'

// Only trusted main-process callers supply sources. Renderer sees opaque IDs.
export function createPreflightSessions({ post, read, newId = randomUUID, limit = 8 }) {
  const sessions = new Map()
  async function register(sources) {
    if (sessions.size >= limit || !Array.isArray(sources) || !sources.length || sources.some(p => typeof p !== 'string' || !p)) throw new Error('预检来源不可用')
    const id = newId()
    if (sessions.has(id)) throw new Error('预检会话不可用')
    const state = { active: true }
    sessions.set(id, state)
    try {
      await post('/api/internal/preflight/register', { jobId: id, sources })
      if (!state.active) { await post('/api/internal/preflight/release', { jobId: id }); throw new Error('预检会话已结束') }
      await post('/api/internal/preflight/start', { jobId: id })
      if (!state.active) throw new Error('预检会话已结束')
      return id
    } catch (error) {
      sessions.delete(id)
      try { await post('/api/internal/preflight/release', { jobId: id }) } catch {}
      throw error
    }
  }
  function requireSession(id) {
    const value = sessions.get(id)
    if (!value?.active) throw new Error('预检会话不可用')
    return value
  }
  async function progress(id) { requireSession(id); const result = await read('/api/internal/preflight/' + id); requireSession(id); return result }
  async function cancel(id) { requireSession(id); await post('/api/internal/preflight/cancel', { jobId: id }) }
  async function release(id) {
    const state = sessions.get(id)
    if (!state) return
    state.active = false
    sessions.delete(id)
    try { await post('/api/internal/preflight/release', { jobId: id }) } catch {}
  }
  function clear() { for (const id of sessions.keys()) void release(id) }
  return { register, progress, cancel, release, clear }
}
