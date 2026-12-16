// Markdown editing shared by CodeMirror and the Qt source editor. Work on
// just the current line: a gap elsewhere in the list never changes Enter.
const PREFIX = /^((?:[ \t]*>)+[ \t]?)?([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(?:(\[[ xX]\])(?:[ \t]+|$))?/
const RULE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/

export function listPrefix(line) {
  const m = PREFIX.exec(line)
  if (!m) return null
  const quote = m[1] || ''
  if (RULE.test(line.slice(quote.length + m[2].length))) return null
  return { quote, indent: m[2], marker: m[3], space: m[4], task: m[5] || '', length: m[0].length }
}

// The edit and caret are relative to the line start. An empty marker exits
// the list in place, keeping a surrounding quote, with no extra newline.
export function continueListLine(line, caret) {
  const p = listPrefix(line)
  if (!p || caret < p.length) return null
  if (line.slice(p.length).trim() === '' && caret === line.length) {
    return { edit: { pos: p.quote.length, del: line.length - p.quote.length, ins: '' }, caret: p.quote.length }
  }
  const marker = p.marker.length === 1 ? p.marker : (parseInt(p.marker, 10) + 1) + p.marker.slice(-1)
  const ins = '\n' + p.quote + p.indent + marker + p.space + (p.task ? '[ ] ' : '')
  return { edit: { pos: caret, del: 0, ins }, caret: caret + ins.length }
}

// Backspace immediately after the marker removes it. A fresh empty item
// exits exactly as Enter would, with no invisible spacer left on the line.
export function removeListPrefix(line, caret) {
  const p = listPrefix(line)
  if (!p || caret !== p.length) return null
  const pos = p.quote.length + (caret === line.length ? 0 : p.indent.length)
  return { edit: { pos, del: caret - pos, ins: '' }, caret: pos }
}

// A list pasted at the end of a freshly created marker already brings
// its own bullets. Keep the surrounding quote and indentation on each row.
export function pasteListAtMarker(line, text) {
  const p = listPrefix(line)
  if (!p || p.length !== line.length || !listPrefix(text.split('\n', 1)[0])) return null
  const pad = p.quote + p.indent
  return pad ? pad + text.replace(/\n(?=.)/g, '\n' + pad) : text
}
