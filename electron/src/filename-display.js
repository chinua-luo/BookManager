// Add visual spacing without changing the text or introducing filename characters.
export function renderFilename(node, value, spaced = true, doc = document) {
  const text = String(value)
  if (!spaced || !text.includes('•')) { node.textContent = text; return }
  const pieces = text.split('•')
  const children = []
  pieces.forEach((piece, index) => {
    if (index) {
      const separator = doc.createElement('span')
      separator.className = 'filename-separator'
      separator.textContent = '•'
      children.push(separator)
    }
    if (piece) children.push(doc.createTextNode(piece))
  })
  node.replaceChildren(...children)
}
