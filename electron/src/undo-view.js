export function renderUndo(button, detail, state) {
  button.disabled = !state.available
  button.querySelector('span').textContent = state.busy ? '正在撤销…' : '撤销'
  detail.textContent = state.available && state.summary ? state.summary : ''
  button.title = state.available && state.summary ? `撤销：${state.summary}` : '暂无可撤销的操作'
}
