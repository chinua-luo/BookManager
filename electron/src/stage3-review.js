// Isolated view only: no drag events, IPC, storage, or business execution.
import { folderTargets } from './folder-targets.js'

const labels = Object.freeze({ pending: '未执行', running: '执行中', success: '成功', existing: '已有', failed: '失败', unknown: '结果待确认', compensation: '补偿未完成', cancelled: '已取消' })

export function renderStage3Review(root, view, onConfirm = () => {}) {
  const document = root.ownerDocument
  const node = (tag, text, className) => {
    const el = document.createElement(tag)
    if (text != null) el.textContent = text
    if (className) el.className = className
    return el
  }
  root.replaceChildren()
  root.append(node('h2', '确认批量导入'))
  root.append(node('p', '有效 ' + view.items.length + ' 项；忽略 ' + view.ignored.length + ' 项。标签仅应用于新建文件镜像。', 'dialog-hint'))
  const form = node('form'); form.noValidate = true
  const targetLabel = node('label', '共同目标文件夹')
  const select = node('select'); select.setAttribute('aria-label', '共同目标文件夹')
  const targets = folderTargets(view.folders, [...folderTargets(view.folders).map(x => x.id), view.targetId])
  for (const target of targets) {
    const option = node('option', target.path); option.value = String(target.id); option.disabled = target.missing
    if (target.id === view.targetId) option.selected = true
    select.append(option)
  }
  targetLabel.append(select)
  const tagsLabel = node('label', '统一标签（逗号分隔）')
  const tags = node('input'); tags.type = 'text'; tags.value = view.tags || ''; tags.setAttribute('aria-label', '统一标签')
  tagsLabel.append(tags); form.append(targetLabel, tagsLabel)
  const message = node('p', '', 'dialog-hint'); message.setAttribute('role', 'status'); message.setAttribute('aria-live', 'polite')
  const button = node('button', '确认导入'); button.type = 'submit'; button.className = 'primary'
  const locked = view.items.some(item => ['running', 'unknown', 'compensation'].includes(item.state))
  let submitted = false
  function update() {
    const target = targets.find(item => String(item.id) === select.value)
    let reason = ''
    if (view.libraryChanged) reason = '书库已变化，请切回原书库；不会改投其他书库。'
    else if (view.stale) reason = '清单已变化，请重新确认。'
    else if (!view.items.length) reason = '没有有效项，不会开始导入。'
    else if (locked) reason = '有执行中、结果待确认或补偿未完成的项目；请先处理原请求，不会自动续传。'
    else if (submitted || view.items.some(item => item.state !== 'pending')) reason = '批次已开始或状态待核实，不会重复确认。'
    else if (!target || target.missing) reason = '目标文件夹已失效，请重新选择。'
    button.disabled = Boolean(reason); select.disabled = locked || submitted; tags.disabled = locked || submitted
    message.textContent = reason
  }
  select.addEventListener('change', update)
  form.addEventListener('submit', event => {
    event.preventDefault(); update(); if (button.disabled) return
    // View selection only, not an IPC or backend contract.
    const selection = { targetId: targets.find(item => String(item.id) === select.value).id, tags: tags.value }
    submitted = true; update(); select.disabled = true; tags.disabled = true
    onConfirm(selection)
  })
  form.append(message, button); root.append(form)
  const ignored = node('section'); ignored.append(node('h3', '忽略项'))
  const ignoredList = node('ul')
  if (!view.ignored.length) ignoredList.append(node('li', '无'))
  for (const item of view.ignored) ignoredList.append(node('li', '来源 ' + item.sequence + '：' + item.kind + '，' + item.reason))
  ignored.append(ignoredList); root.append(ignored)
  const queue = node('section'); queue.append(node('h3', '队列状态'))
  const list = node('ol')
  for (const item of view.items) {
    const row = node('li')
    row.append(node('strong', '来源 ' + item.sequence), node('span', ' — ' + (labels[item.state] || '状态待核实')))
    if (item.state === 'unknown') row.append(node('p', '结果待确认：保留原请求，先查询原请求状态；不要创建新请求。'))
    if (item.state === 'compensation') row.append(node('p', '补偿未完成：停止后续项目并等待处理；不要自动继续。'))
    list.append(row)
  }
  queue.append(list); root.append(queue); update()
}
