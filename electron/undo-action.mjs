// Undo is available only through this dedicated, trusted IPC operation.
export function createUndoAction({ trusted, generation, gate, post }) {
  return (event, request) => {
    const revision = generation()
    const assertTrusted = () => {
      if (!trusted(event) || generation() !== revision) throw new TypeError('Untrusted sender')
    }
    assertTrusted()
    if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).length !== 2
      || !['library_id', 'operation_id'].every(key => Object.hasOwn(request, key)
        && typeof request[key] === 'string' && request[key].trim() && request[key].length <= 256)) {
      throw new TypeError('Invalid undo identifiers')
    }
    const payload = { library_id: request.library_id, operation_id: request.operation_id }
    return gate.sensitive(() => {
      assertTrusted()
      return post('/api/undo', payload)
    })
  }
}
