// Keep the displayed undo token tied to the latest library snapshot.
export function createUndoController({ api, library, changed, refreshView }) {
  let current = null
  let sequence = 0
  let busy = false
  function publish() { changed({ ...current, available: Boolean(current?.operation_id) && !busy, busy }) }
  async function refresh(isActive = () => true) {
    if (!isActive()) return
    const request = ++sequence
    const expected = library()
    current = null
    publish()
    try {
      const result = await api.get('/api/undo')
      if (isActive() && request === sequence && library() === expected && result.library_id === expected) {
        current = result
        publish()
      }
    } catch (issue) {
      if (isActive() && request === sequence) { current = null; publish() }
      throw issue
    }
  }
  async function undo() {
    if (busy || !current?.operation_id || current.library_id !== library()) return false
    const { library_id, operation_id } = current
    busy = true
    ++sequence
    current = null
    publish()
    let failure
    try { await api.undo({ library_id, operation_id }) } catch (issue) { failure = issue }
    // Even a conflict means our displayed library and undo token may be stale.
    try { await refreshView() } catch (issue) { failure ||= issue }
    try { await refresh() } catch (issue) { failure ||= issue }
    busy = false
    publish()
    if (failure) throw failure
    return true
  }
  return { refresh, undo }
}
