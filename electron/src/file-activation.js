export const DEFAULT_CLICK_DELAY_MS = 600

let cancelLastPreview = null

export function cancelFilePreview() { cancelLastPreview?.() }

export function bindFileActivation(
  element,
  { select = () => {}, preview, open, onError = () => {}, delayMs = DEFAULT_CLICK_DELAY_MS },
  timers = globalThis
) {
  let pendingPreview = null

  const cancelPendingPreview = () => {
    if (pendingPreview !== null) timers.clearTimeout(pendingPreview)
    pendingPreview = null
    if (cancelLastPreview === cancelPendingPreview) cancelLastPreview = null
  }

  const run = callback => {
    try {
      Promise.resolve(callback()).catch(onError)
    } catch (error) {
      onError(error)
    }
  }

  const handleClick = event => {
    cancelLastPreview?.()
    select(event)
    cancelPendingPreview()
    if (event.shiftKey) { event.preventDefault(); return }
    if (event.detail === 0) {
      run(preview)
      return
    }
    if (event.detail !== 1) return
    pendingPreview = timers.setTimeout(() => {
      pendingPreview = null
      if (cancelLastPreview === cancelPendingPreview) cancelLastPreview = null
      run(preview)
    }, delayMs)
    cancelLastPreview = cancelPendingPreview
  }

  const handleDoubleClick = event => {
    event.preventDefault()
    cancelPendingPreview()
    if (event.shiftKey) return
    run(open)
  }

  element.addEventListener('click', handleClick)
  element.addEventListener('dblclick', handleDoubleClick)

  return () => {
    cancelPendingPreview()
    element.removeEventListener('click', handleClick)
    element.removeEventListener('dblclick', handleDoubleClick)
  }
}
