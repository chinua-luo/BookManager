import { folderTargets } from './folder-targets.js'
import { importErrorLines } from '../import-details.mjs'

// Presentation only. The caller owns execution, target revalidation and cancellation.
const LABELS = Object.freeze({ pending: '未执行', running: '正在导入', success: '成功', existing: '已有', failed: '失败', skipped: '跳过', partial: '部分完成', unknown: '结果未知，请检查后重试' })
const REASONS = Object.freeze({ no_path: '无法获取来源，请使用选择文件或选择文件夹方式重试。', unsupported: '不支持的来源类型。', invalid: '无法处理此项目。', unsupported_format: '不支持的文件格式。', no_extension: '文件没有扩展名。', invalid_document: '文件格式无效或已损坏。', read_error: '无法读取来源。', empty_directory: '文件夹为空或没有文件。' })
const TERMINAL = new Set(['success', 'existing', 'failed', 'skipped', 'partial', 'unknown'])

export function ignoredSourceText(item) {
  const index = item?.sourceIndex
  const label = Number.isSafeInteger(index) && index >= 0 && index < Number.MAX_SAFE_INTEGER ? '来源 ' + (index + 1) : '忽略的来源'
  const reason = item?.reason
  return label + '：' + (Object.hasOwn(REASONS, reason) ? REASONS[reason] : REASONS.invalid)
}

// Share the same safe per-item labels with the single-file confirmation path.
export async function showIgnoredSources(ignored, ask) {
  if (ignored.length) await ask('忽略的来源', ignored.map(ignoredSourceText).join('；'))
}

// Keep the dialog available until refresh and the result are both known.
export async function settleBatchImport({ view, refresh, endRunning, cancelled, close, notify, timeoutMs = 10000 }) {
  let active = true, timer
  let refreshed = false, timedOut = false
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(() => { active = false; timedOut = true; resolve(false) }, timeoutMs) })
    refreshed = (await Promise.race([Promise.resolve().then(() => refresh(() => active)), timeout])) === true
  } catch {} finally { active = false; clearTimeout(timer) }
  endRunning()
  view.finish()
  if (!refreshed) { view.setRefreshIssue?.(timedOut); notify(timedOut ? '导入结果已记录；列表刷新超时，请手动刷新。' : '导入结果已记录；列表刷新失败，请手动刷新。'); return }
  const text = view.completionText()
  if (text && !cancelled()) { close(); notify(text) }
}

function safeName(value, index) {
  return typeof value === 'string' && value && !/[\/\x00-\x1f\x7f]/.test(value) && !/^(?:[a-zA-Z]:|\\\\)/.test(value) && value !== '.' && value !== '..' && value.length <= 255 ? value : '项目 ' + (index + 1)
}

export function createBatchImportView(root, { folders, targetId, items, ignored = [] }, { onConfirm, onCancel }) {
  const document = root.ownerDocument
  const node = (tag, text, className) => {
    const el = document.createElement(tag)
    if (text != null) el.textContent = text
    if (className) el.className = className
    return el
  }
  // Only numeric IDs and validated folder names reach folderTargets; discard path-like metadata.
  const safeFolders = nodes => (Array.isArray(nodes) ? nodes : []).filter(folder => folder && Number.isSafeInteger(folder.id)).map(folder => ({
    id: folder.id, name: safeName(folder.name, 0), children: safeFolders(folder.children)
  }))
  const tree = safeFolders(folders)
  const ids = folderTargets(tree).map(item => item.id)
  if (Number.isSafeInteger(targetId)) ids.push(targetId)
  const targets = folderTargets(tree, ids)
  const entries = items.map((item, index) => ({ id: item.itemId, name: safeName(item.displayName, index), state: 'pending' }))
  if (new Set(entries.map(item => item.id)).size !== entries.length) throw new Error('Duplicate item id')
  let submitted = false, finished = false, cancelRequested = false, cancelFailed = false, blocked = false, sideEffects = false, refreshIssue = null
  const form = node('form', null, 'form-stack')
  const targetLabel = node('label', '共同目标文件夹')
  const select = node('select', null, 'dialog-select'); select.setAttribute('aria-label', '共同目标文件夹')
  for (const target of targets) {
    const option = node('option', target.path); option.value = String(target.id); option.disabled = target.missing
    if (target.id === targetId) option.selected = true
    select.append(option)
  }
  targetLabel.append(select)
  const tagsLabel = node('label', '统一标签（逗号分隔）')
  const tags = node('input'); tags.setAttribute('aria-label', '统一标签'); tagsLabel.append(tags)
  const notice = node('p', '', 'dialog-hint'); notice.setAttribute('role', 'status'); notice.setAttribute('aria-live', 'polite')
  const confirm = node('button', '确认导入', 'dialog-button primary'); confirm.type = 'submit'
  const cancel = node('button', '取消', 'dialog-button'); cancel.type = 'button'
  form.append(targetLabel, tagsLabel, notice, confirm, cancel)
  const ignoredSection = node('section'); ignoredSection.append(node('h3', '忽略项'))
  const ignoredList = node('ul')
  if (!ignored.length) ignoredList.append(node('li', '无'))
  ignored.forEach(item => {
    ignoredList.append(node('li', ignoredSourceText(item)))
  })
  ignoredSection.append(ignoredList)
  const queue = node('section'); queue.append(node('h3', '导入进度'))
  const summary = node('p', '', 'dialog-hint'); summary.setAttribute('role', 'status'); summary.setAttribute('aria-live', 'polite')
  const list = node('ol'); queue.append(summary, list)
  root.replaceChildren(form, ignoredSection, queue)

  function render() {
    const counts = Object.fromEntries(Object.keys(LABELS).map(key => [key, 0]))
    for (const entry of entries) counts[entry.state]++
    summary.textContent = '成功 ' + counts.success + '，已有 ' + counts.existing + '，失败 ' + counts.failed + '，跳过 ' + (counts.skipped + ignored.length) + '，部分完成 ' + counts.partial + '，结果未知 ' + counts.unknown + '。'
    list.replaceChildren(...entries.map(entry => {
      const label = entry.reason === 'empty_folder' ? '已跳过：文件夹内没有可导入文件；如需导入，请先添加文件。' : entry.reason === 'unsupported_format' ? '失败：不支持的文件格式。' : entry.reason === 'no_files_imported' ? '失败：没有成功导入文件；可能仍有残留，请检查书库。' : LABELS[entry.state]
      const item = node('li', entry.name + '：' + label)
      const lines = importErrorLines(entry.errors)
      if (lines.length) { const details = node('ul'); for (const line of lines) details.append(node('li', line)); item.append(details) }
      return item
    }))
    const target = targets.find(item => String(item.id) === select.value && !item.missing)
    form.classList.toggle('batch-finished', finished)
    confirm.disabled = submitted || finished || blocked || !entries.length || !target
    select.disabled = submitted || finished; tags.disabled = submitted || finished
    if (blocked) notice.textContent = sideEffects ? '书库或目标文件夹已变化，请重新开始。已成功的项目会保留；article 标签可能在其他位置创建或更新 Articles 镜像，请检查书库。' : '书库或目标文件夹已变化，请重新开始。已成功的项目会保留。'
    else if (finished) notice.textContent = sideEffects ? '导入已结束。article 标签可能在其他位置创建或更新 Articles 镜像；失败、部分完成或取消的文件夹也可能有残留，请检查书库。' : '导入已结束。已成功的项目会保留；失败、部分完成或取消的文件夹可能仍有残留或其他位置的变动，请检查书库。'
    else if (cancelRequested) notice.textContent = '正在取消；已成功的项目会保留。'
    else if (cancelFailed) notice.textContent = '取消请求未能完成，可再次尝试；已成功的项目会保留。'
    else if (submitted) notice.textContent = '逐项导入中；失败或已有项目不会阻止后续项目。'
    else if (!entries.length) notice.textContent = '没有有效项目，不会开始导入。'
    else if (!target) notice.textContent = '目标文件夹已失效，请重新选择。'
    else notice.textContent = '已有镜像保留名称、备注和标签；已成功的项目不会因后续失败而撤销。'
    if (refreshIssue) notice.textContent += refreshIssue === 'timeout' ? ' 列表刷新超时，请关闭后手动刷新。' : ' 列表刷新失败，请关闭后手动刷新。'
    cancel.textContent = finished ? '关闭' : submitted ? '取消导入' : '取消'
    cancel.disabled = cancelRequested && !finished
  }
  select.addEventListener('change', render)
  form.addEventListener('submit', event => {
    event.preventDefault(); render()
    if (confirm.disabled) return
    const target = targets.find(item => String(item.id) === select.value && !item.missing)
    submitted = true; render(); onConfirm({ targetId: target.id, tags: tags.value })
  })
  cancel.addEventListener('click', () => {
    if (cancelRequested && !finished) return
    if (submitted && !finished) { cancelRequested = true; cancelFailed = false }
    render(); onCancel()
  })
  render()
  return {
    setItem(itemId, state, reason, errors) {
      const entry = entries.find(item => item.id === itemId)
      if (!entry || !Object.hasOwn(LABELS, state) || finished || TERMINAL.has(entry.state)) return false
      entry.state = state; entry.reason = (state === 'skipped' && reason === 'empty_folder') || (state === 'failed' && ['unsupported_format', 'no_files_imported'].includes(reason)) ? reason : null; entry.errors = errors; render(); return true
    },
    finish() { if (entries.some(entry => entry.state === 'running')) return false; finished = true; render(); return true },
    cancelFailed() { if (!finished && cancelRequested) { cancelRequested = false; cancelFailed = true; render() } },
    setRefreshIssue(timedOut) { refreshIssue = timedOut ? 'timeout' : 'failed'; render() },
    setBlocked() { blocked = true; render() },
    setSideEffects() { sideEffects = true; render() },
    markUncertain() { for (const entry of entries) { if (entry.state === 'running') entry.state = 'unknown'; else if (entry.state === 'pending') entry.state = 'skipped' } render() },
    completionText() {
      if (!submitted || !finished || blocked || sideEffects || cancelRequested || cancelFailed || ignored.length || !entries.length || entries.some(entry => !['success', 'existing'].includes(entry.state))) return null
      const successes = entries.filter(entry => entry.state === 'success').length
      return `批量导入完成：成功 ${successes}，已有 ${entries.length - successes}。`
    }
  }
}
