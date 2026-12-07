export function createMultiSelection(limit = 500) {
  const scopes = { content: new Map(), tree: new Map() }
  const key = object => object.kind + ':' + object.id
  const map = scope => { if (!Object.hasOwn(scopes, scope)) throw new TypeError('Invalid selection scope'); return scopes[scope] }
  return {
    clear(scope) { map(scope).clear() },
    retain(scope, predicate) { const selection = map(scope); for (const [id, object] of selection) if (!predicate(object)) selection.delete(id) },
    set(scope, object) { const selection = map(scope); selection.clear(); selection.set(key(object), { kind: object.kind, id: object.id }) },
    toggle(scope, object) { const selection = map(scope); const id = key(object); if (selection.has(id)) selection.delete(id); else { if (selection.size >= limit) return false; selection.set(id, { kind: object.kind, id: object.id }) }; return true },
    has(scope, object) { return map(scope).has(key(object)) },
    context(scope, object) { const selection = map(scope); if (!selection.has(key(object))) { selection.clear(); selection.set(key(object), { kind: object.kind, id: object.id }) }; return [...selection.values()].map(item => ({ ...item })) },
    values(scope) { return [...map(scope).values()] },
  }
}
