// Ctrl+B / Ctrl+I in both editors. A second press sees the same text still
// selected, with the marks just outside it. Manual selections may include
// the marks instead. Never peel a single star off a bold-only pair.
export function wrapSelection(text, selStart, selEnd, marker) {
  const a = Math.min(selStart, selEnd)
  const b = Math.max(selStart, selEnd)
  const size = marker.length
  const inner = text.slice(a, b)
  const boldOnly = (left, right) => marker === '*' && left.endsWith('**') && right.startsWith('**')
    && !(left.endsWith('***') && right.startsWith('***'))
  const before = text.slice(Math.max(0, a - 3), a)
  const after = text.slice(b, b + 3)
  if (before.endsWith(marker) && after.startsWith(marker) && !boldOnly(before, after)) {
    return {
      edit: { pos: a - size, del: inner.length + 2 * size, ins: inner },
      selStart: a - size, selEnd: b - size,
    }
  }
  if (inner.length >= 2 * size && inner.startsWith(marker) && inner.endsWith(marker) && !boldOnly(inner, inner)) {
    return {
      edit: { pos: a, del: inner.length, ins: inner.slice(size, -size) },
      selStart: a, selEnd: b - 2 * size,
    }
  }
  return {
    edit: { pos: a, del: inner.length, ins: marker + inner + marker },
    selStart: a + size, selEnd: b + size,
  }
}
