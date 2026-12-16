// Both CodeMirror and Qt display one character per line break. The replica
// counts the original UTF-16 units. Keep the original text at that boundary
// so that opening a Windows or mixed-ending note never rewrites it.
export function displayText(source) {
  return source.replace(/\r\n?/g, '\n')
}

export function sourceOffset(source, displayPos) {
  let pos = displayPos
  for (let i = source.indexOf('\r\n'); i >= 0 && i < pos; i = source.indexOf('\r\n', i + 2)) pos++
  return pos
}

export function displayOffset(source, sourcePos) {
  let pos = sourcePos
  for (let i = source.indexOf('\r\n'); i >= 0 && i + 1 < sourcePos; i = source.indexOf('\r\n', i + 2)) pos--
  return pos
}

// A local edit in display coordinates. Continue the line ending of the
// current line (or the previous one at EOF). Undo can supply the original
// breaks, including a mixture of styles within one selection.
export function sourceEdit(source, edit, restoredBreaks) {
  const pos = sourceOffset(source, edit.pos)
  const end = edit.del ? sourceOffset(source, edit.pos + edit.del) : pos
  let ins = displayText(edit.ins || '')
  if (ins.includes('\n')) {
    let lf = source.indexOf('\n', pos)
    if (lf < 0) lf = source.lastIndexOf('\n')
    const preferred = source[lf - 1] === '\r' ? '\r\n' : '\n'
    let index = 0
    if (restoredBreaks || preferred !== '\n') {
      ins = ins.replace(/\n/g, () => (restoredBreaks && restoredBreaks[index++]) || preferred)
    }
  }
  // Don't accidentally fuse a lone CR with the following LF during a join.
  if (source[pos - 1] === '\r' && (ins[0] || source[end]) === '\n') ins = '\n' + ins
  if (ins.endsWith('\r') && source[end] === '\n') ins += '\n'
  return { pos, del: end - pos, ins }
}

// A remote edit can touch just one half of CRLF or create a new pair.
// Include those neighbours when normalising, then leave unchanged neighbours
// out of the edit so cursors and undo ranges there stay put.
export function displayEdit(source, edit) {
  const end = edit.pos + edit.del
  const left = source[edit.pos - 1] === '\r' ? '\r' : ''
  const right = source[end] === '\n' ? '\n' : ''
  const before = displayText(left + source.slice(edit.pos, end) + right)
  const after = displayText(left + (edit.ins || '') + right)
  const pos = displayOffset(source, edit.pos)
  if (before === after) return { pos, del: 0, ins: '' }
  const keepEnd = right && before.length > left.length && after.length > left.length ? 1 : 0
  return {
    pos,
    del: before.length - left.length - keepEnd,
    ins: after.slice(left.length, after.length - keepEnd),
  }
}
