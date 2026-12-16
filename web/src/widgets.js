// Apple Notes touches inside the markdown source editor:
// - `- [ ]` / `- [x]` show as real checkboxes; a tap toggles the source
//   (an ordinary local edit, so it syncs and undoes like typing);
// - `![alt](attachments/<sha>.<ext>)` shows the picture itself.
// Both are atomic: the cursor steps over them and Backspace removes them whole.
import { EditorView, ViewPlugin, Decoration, WidgetType } from '@codemirror/view'
import { RangeSetBuilder } from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { listPrefix } from './list.js'
import { attachmentImages } from './markdown.js'

// A list ending in an inline code span still continues on Enter. Its
// contents, like those inside a fenced block, must never become widgets.
export function inCode(state, pos, side = 1) {
  for (let node = syntaxTree(state).resolveInner(pos, side); node; node = node.parent) {
    if (node.name === 'FencedCode' || (node.name === 'InlineCode' && pos < node.to)) return true
  }
  return false
}

class CheckboxWidget extends WidgetType {
  constructor(checked, pos) {
    super()
    this.checked = checked
    this.pos = pos
  }
  eq(other) { return other.checked === this.checked && other.pos === this.pos }
  toDOM(view) {
    const box = document.createElement('span')
    box.className = 'cm-task' + (this.checked ? ' done' : '')
    box.setAttribute('role', 'checkbox')
    box.setAttribute('aria-checked', String(this.checked))
    box.addEventListener('mousedown', (e) => {
      e.preventDefault()
      const pos = this.pos + 1
      view.dispatch({ changes: { from: pos, to: pos + 1, insert: this.checked ? ' ' : 'x' },
        annotations: isolateHistory.of('full') })
    })
    return box
  }
  ignoreEvent() { return true }
}

class ImageWidget extends WidgetType {
  constructor(src, alt) {
    super()
    this.src = src
    this.alt = alt
  }
  eq(other) { return other.src === this.src && other.alt === this.alt }
  toDOM() {
    const img = document.createElement('img')
    img.className = 'cm-image'
    img.src = this.src
    img.alt = this.alt
    img.loading = 'lazy'
    return img
  }
  ignoreEvent() { return false }
}

export function noteWidgets(resolveAttachment) {
  const build = (view) => {
    const builder = new RangeSetBuilder()
    const root = syntaxTree(view.state).topNode
    let seen = 0
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = view.state.doc.lineAt(pos)
        pos = line.to + 1
        if (line.number === seen) continue // split viewport on a long line
        seen = line.number
        const items = []
        const block = root.childAfter(line.from)
        // A single dash being typed below a paragraph is provisionally
        // parsed as its setext underline. Keep both lines at ordinary size.
        const pending = block?.name === 'SetextHeading2' && block.from <= line.to
          && /^ {0,3}-[ \t]*$/.test(view.state.doc.lineAt(block.to).text)
        if (pending) items.push([line.from, line.from, Decoration.line({ class: 'cm-pending-list' })])
        if (line.from === 0 && (pending || block?.name === 'Paragraph') && block.from <= line.to) {
          items.push([0, 0, Decoration.line({ class: 'cm-title' })])
        }
        const prefix = listPrefix(line.text)
        if (prefix?.task && !inCode(view.state, line.from)) {
          const at = line.from + prefix.quote.length + prefix.indent.length + prefix.marker.length + prefix.space.length
          const checked = prefix.task !== '[ ]'
          if (checked) items.push([line.from, line.from, Decoration.line({ class: 'cm-task-done' })])
          items.push([at, at + 3, Decoration.replace({ widget: new CheckboxWidget(checked, at) })])
        }
        for (const image of attachmentImages(line.text)) {
          const start = line.from + image.from
          if (inCode(view.state, start)) continue
          items.push([start, line.from + image.to,
            Decoration.replace({ widget: new ImageWidget(resolveAttachment(image.name), image.alt) })])
        }
        for (const [a, b, d] of items) builder.add(a, b, d)
      }
    }
    return builder.finish()
  }

  const plugin = ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = build(view) }
    update(u) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = build(u.view)
    }
  }, { decorations: v => v.decorations })

  return [
    plugin,
    EditorView.atomicRanges.of(view => view.plugin(plugin)?.decorations || Decoration.none),
  ]
}
