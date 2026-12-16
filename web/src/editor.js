// The note editor: CodeMirror 6 on markdown source.
//
// - Every local change becomes §1 `edit` requests (UTF-16 positions, which is
//   what CodeMirror uses), numbered with the note's seq.
// - Remote `patch` events are transformed over our edits the engine had not
//   seen (OtClient, a port of src/core/ot.zig) and applied with
//   `addToHistory: false`, so undo only ever reverts our own edits
//   (CodeMirror maps its history over the remote changes).
// - Paste/drop: images and files become attachments, HTML becomes markdown.
import { EditorState, Transaction, Annotation, EditorSelection, Prec, StateEffect } from '@codemirror/state'
import { EditorView, keymap, placeholder, drawSelection, highlightActiveLine, ViewPlugin, Decoration, MatchDecorator } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentMore, indentLess, insertNewline, invertedEffects, isolateHistory } from '@codemirror/commands'
// markdownLanguage instead of markdown(): markdown() also wires in
// @codemirror/lang-html (and through it the CSS and JS modes) for embedded
// HTML, which notes don't need and which tripled the bundle.
import { markdownLanguage } from '@codemirror/lang-markdown'
import { syntaxHighlighting, HighlightStyle, LanguageSupport, syntaxTree } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'
import { OtClient, applyEdit, sequentialEdits } from './patch.js'
import { htmlToMarkdown, dataImageRefs } from './html2md.js'
import { inCode, noteWidgets } from './widgets.js'
import { continueListLine, listPrefix, pasteListAtMarker, removeListPrefix } from './list.js'
import { displayEdit, displayText, sourceEdit, sourceOffset } from './newlines.js'
import { wrapSelection } from './format.js'

const remote = Annotation.define()
const deletedBreaks = StateEffect.define()

const highlight = HighlightStyle.define([
  { tag: t.heading1, class: 'md-h md-h1' },
  { tag: t.heading2, class: 'md-h md-h2' },
  { tag: [t.heading3, t.heading4, t.heading5, t.heading6], class: 'md-h md-h3' },
  { tag: t.strong, class: 'md-strong' },
  { tag: t.emphasis, class: 'md-em' },
  { tag: t.strikethrough, class: 'md-strike' },
  { tag: [t.link, t.url], class: 'md-link' },
  { tag: t.monospace, class: 'md-code' },
  { tag: t.quote, class: 'md-quote' },
  { tag: [t.processingInstruction, t.contentSeparator, t.labelName], class: 'md-mark' },
])

// #hashtags at the start of a line or after whitespace, outside code.
const tagMark = Decoration.mark({ class: 'md-tag' })
const tagMatcher = new MatchDecorator({
  regexp: /(^|\s)#[\p{L}\p{N}_\-/]+/gu,
  decorate(add, from, to, m, view) {
    const start = from + m[1].length
    if (/[\p{L}_]/u.test(m[0]) && !inCode(view.state, start)) {
      add(start, from + m[0].replace(/[-/]+$/, '').length, tagMark)
    }
  },
})
const hashtags = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = tagMatcher.createDeco(view) }
  update(u) {
    if (u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = tagMatcher.createDeco(u.view)
  }
}, { decorations: v => v.decorations })

function formatSelection(mark) {
  return (view) => {
    const text = view.state.doc.toString()
    view.dispatch(view.state.changeByRange(range => {
      const { edit, selStart, selEnd } = wrapSelection(text, range.from, range.to, mark)
      return {
        changes: { from: edit.pos, to: edit.pos + edit.del, insert: edit.ins },
        range: range.head < range.anchor ? EditorSelection.range(selEnd, selStart) : EditorSelection.range(selStart, selEnd),
      }
    }))
    return true
  }
}

// CodeMirror's stock Markdown Enter copies loose-list spacing from the first
// two items, and turns a second empty item into a loose list. The note editors
// instead continue just this line or remove its empty marker in place.
function listCommand(operation, userEvent) {
  return view => {
    const { state } = view
    const range = state.selection.main
    if (!range.empty || state.selection.ranges.length > 1) return false
    const line = state.doc.lineAt(range.head)
    const next = operation(line.text, range.head - line.from)
    if (!next) return false
    // Code examples containing markers get a plain line break, including
    // when the enclosing fence is itself inside a list.
    if (inCode(state, range.head, -1)) return operation === continueListLine && insertNewline(view)
    const { pos, del, ins } = next.edit
    view.dispatch({
      changes: { from: line.from + pos, to: line.from + pos + del, insert: ins },
      selection: { anchor: line.from + next.caret }, scrollIntoView: true, userEvent,
      annotations: isolateHistory.of('full'),
    })
    return true
  }
}

// Make a mixed selection into a checklist without unchecking existing tasks.
// Only an all-task selection removes markers. Preserve paragraph separators.
export function toggleChecklist(view) {
  const { state } = view
  const lines = new Map()
  for (const r of state.selection.ranges) {
    for (let pos = r.from; pos === r.from || pos < r.to;) {
      const line = state.doc.lineAt(pos)
      if ((r.empty || line.text.trim()) && !inCode(state, line.from)) {
        lines.set(line.from, { line, prefix: listPrefix(line.text) })
      }
      pos = line.to + 1
    }
  }
  const allTasks = [...lines.values()].every(({ prefix }) => prefix?.task)
  const edits = []
  for (const { line, prefix } of lines.values()) {
    if (allTasks) {
      edits.push({ from: line.from + prefix.quote.length + prefix.indent.length, to: line.from + prefix.length })
    } else if (!prefix?.task) {
      const offset = prefix ? prefix.length : /^(?:[ \t]*>)*[ \t]*/.exec(line.text)[0].length
      edits.push({ from: line.from + offset, insert: prefix ? '[ ] ' : '- [ ] ' })
    }
  }
  const changes = state.changes(edits)
  view.dispatch({ changes, selection: state.selection.map(changes, 1), scrollIntoView: true,
    annotations: isolateHistory.of('full') })
  view.focus()
  return true
}

export class NoteEditor {
  // host: { replica, attach(file) → Promise<markdown>, onDocChanged(text), onError(msg) }
  constructor(parent, host) {
    this.host = host
    this.note = null
    this.seq = 0
    this.ot = new OtClient()
    this.raw = null
    this.pastes = new Set()
    this.view = new EditorView({ parent, state: this.makeState('') })
  }

  makeState(doc) {
    return EditorState.create({
      doc,
      extensions: [
        history(),
        // CodeMirror's undo text only contains LF. Remember the original
        // breaks even if a selection deleted every line of the note.
        invertedEffects.of(tr => {
          const effects = []
          if (this.raw != null) tr.changes.iterChangedRanges((from, to) => {
            if (tr.startState.doc.lineAt(from).to >= to) return
            const removed = this.raw.slice(sourceOffset(this.raw, from), sourceOffset(this.raw, to))
            effects.push(deletedBreaks.of(removed.match(/\r\n?|\n/g)))
          })
          return effects
        }),
        drawSelection(),
        highlightActiveLine(),
        EditorView.lineWrapping,
        new LanguageSupport(markdownLanguage),
        Prec.high(keymap.of([
          { key: 'Enter', run: listCommand(continueListLine, 'input'), shift: insertNewline },
          { key: 'Backspace', run: listCommand(removeListPrefix, 'delete') },
        ])),
        syntaxHighlighting(highlight),
        hashtags,
        noteWidgets(this.host.resolveAttachment || (n => 'api/blobs/' + n)),
        placeholder('Start typing. The first line is the title.'),
        keymap.of([
          { key: 'Mod-b', run: formatSelection('**') },
          { key: 'Mod-i', run: formatSelection('*') },
          { key: 'Mod-Shift-l', run: toggleChecklist },
          { key: 'Tab', run: indentMore },
          { key: 'Shift-Tab', run: indentLess },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.contentAttributes.of({ autocapitalize: 'sentences', autocorrect: 'on', spellcheck: 'true' }),
        EditorView.updateListener.of((u) => this.onUpdate(u)),
        EditorView.domEventHandlers({
          paste: (e, view) => this.onPaste(e, view),
          drop: (e, view) => this.onDrop(e, view),
        }),
      ],
    })
  }

  // Shows a note. `text`, `seq` and `pseq` come from the §1 `open` reply.
  // Edits carry the last applied `pseq` as `ack`, so the engine can transform
  // them over patches we had not applied yet (with the synchronous wasm
  // engine that never happens, but the protocol is the same everywhere).
  load(note, text, seq, pseq = 0) {
    this.note = note
    this.seq = seq
    // CodeMirror normalises CRLF and CR to LF. Only keep a second copy for
    // notes that need an offset conversion at the replica boundary.
    this.raw = text.includes('\r') ? text : null
    this.pastes.clear()
    this.ot.reset(pseq)
    this.view.setState(this.makeState(text))
  }

  unload() {
    this.load(null, '', 0)
  }

  get text() {
    return this.view.state.doc.toString()
  }

  onUpdate(u) {
    if (!u.docChanged) return
    for (const paste of this.pastes) paste.range = paste.range.map(u.changes)
    for (const tr of u.transactions) {
      if (!tr.docChanged || tr.annotation(remote) || !this.note) continue
      const changes = []
      tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) =>
        changes.push({ fromA, toA, inserted: inserted.toString() }))
      const restored = tr.effects.filter(effect => effect.is(deletedBreaks))
      for (const edit of sequentialEdits(changes)) {
        const breaks = edit.ins.includes('\n') ? restored.shift()?.value : undefined
        const e = this.raw === null ? edit : sourceEdit(this.raw, edit, breaks)
        const seq = ++this.seq
        const reply = this.host.replica.call('edit', { note: this.note, seq, ack: this.ot.pseq, ...e })
        if (!reply.ok) {
          this.host.onError('edit failed: ' + reply.error)
          this.host.reload()
          return
        }
        if (this.raw !== null) this.raw = applyEdit(this.raw, e)
        this.ot.local(seq, e)
      }
    }
    this.host.onDocChanged(this.text)
  }

  // §1 `patch` event for the open note.
  applyPatch(ev) {
    if (ev.note !== this.note) return
    for (const p of this.ot.remote(ev)) {
      const len = this.raw === null ? this.view.state.doc.length : this.raw.length
      if (p.pos < 0 || p.pos + p.len > len) {
        this.host.onError('patch out of range; reloading the note')
        this.host.reload()
        return
      }
      const edit = { pos: p.pos, del: p.len, ins: p.text }
      if (this.raw === null && p.text.includes('\r')) this.raw = this.text
      const { pos, del, ins } = this.raw === null ? edit : displayEdit(this.raw, edit)
      if (this.raw !== null) this.raw = applyEdit(this.raw, edit)
      if (!del && !ins) continue
      this.view.dispatch({
        changes: { from: pos, to: pos + del, insert: ins },
        annotations: [remote.of(true), Transaction.addToHistory.of(false), Transaction.remote.of(true)],
      })
    }
    this.host.onDocChanged(this.text)
  }

  // File hashing and inline HTML images can finish after the cursor moves,
  // typing resumes or another note opens. Track the original range through
  // edits, but never overwrite changed text or apply a paste to another note.
  beginPaste() {
    const { state } = this.view
    const range = state.selection.main
    const paste = { range, text: state.sliceDoc(range.from, range.to) }
    this.pastes.add(paste)
    return paste
  }

  finishPaste(paste, text, block) {
    const { range } = paste
    const { state } = this.view
    const active = this.pastes.delete(paste)
    if (!text) return
    if (!active || state.sliceDoc(range.from, range.to) !== paste.text) {
      return this.host.onError('Paste cancelled because the note or selected text changed.')
    }
    this.insert(text, { block, range })
  }

  // Replaces the selection with text as a local edit (goes through onUpdate).
  // Block content (images, files, multi-line pastes) gets a line of its own.
  insert(text, { block = false, range = this.view.state.selection.main, plain = false } = {}) {
    const { doc, selection } = this.view.state
    const here = range.eq(selection.main)
    let { from, to } = range
    let ins = displayText(text)
    const line = doc.lineAt(from)
    const replacement = range.empty && from === line.to && !inCode(this.view.state, from, -1)
      ? pasteListAtMarker(line.text, ins) : null
    if (replacement !== null) {
      from = line.from
      ins = replacement
    } else if (plain) {
      return false // keep CodeMirror's line-wise and multi-selection plain paste
    } else if (block) {
      const list = listPrefix(ins.split('\n', 1)[0])
      const atLineStart = from === line.from
      if (!atLineStart) ins = '\n' + ins
      // After a list item or quote, markdown would swallow the block as a
      // continuation line. A new list marker already starts its own block.
      const prev = from === 0 ? '' : atLineStart ? doc.lineAt(from - 1).text : line.text
      if (!list && (listPrefix(prev) || /^\s*>/.test(prev))) ins = '\n' + ins
      if ((to < doc.length ? doc.sliceString(to, to + 1) !== '\n' : !list) && !ins.endsWith('\n')) ins += '\n'
    }
    this.view.dispatch({ changes: { from, to, insert: ins },
      selection: here ? { anchor: from + ins.length } : undefined, scrollIntoView: here, userEvent: 'input.paste' })
    if (here) this.view.focus()
    return true
  }

  // Applies a local edit given in source positions (e.g. a preview checkbox).
  edit({ pos, del, ins }) {
    this.view.dispatch({ changes: { from: pos, to: pos + del, insert: ins }, annotations: isolateHistory.of('full') })
  }

  async insertFiles(files) {
    const paste = this.beginPaste()
    const parts = []
    for (const f of files) {
      try {
        parts.push(await this.host.attach(f))
      } catch (e) {
        this.host.onError('attaching ' + (f.name || 'file') + ' failed: ' + e.message)
      }
    }
    this.finishPaste(paste, parts.join('\n'), true)
  }

  onPaste(e, view) {
    const data = e.clipboardData
    if (!data || !this.note) return false
    const files = [...data.files]
    if (files.length) {
      e.preventDefault()
      this.insertFiles(files)
      return true
    }
    const md = data.getData('text/markdown')
    if (md) {
      e.preventDefault()
      this.insert(md)
      return true
    }
    const html = data.getData('text/html')
    if (html && /<[a-z]/i.test(html)) {
      e.preventDefault()
      this.pasteHtml(html, data.getData('text/plain'))
      return true
    }
    const plain = data.getData('text/plain')
    if (!plain || view.state.selection.ranges.length > 1 || !this.insert(plain, { plain: true })) return false
    e.preventDefault()
    return true
  }

  async pasteHtml(html, plain) {
    let md = htmlToMarkdown(html)
    if (!md.trim()) md = plain || ''
    const paste = this.beginPaste()
    for (const ref of dataImageRefs(md)) {
      try {
        const blob = await (await fetch(ref.src)).blob()
        const link = await this.host.attach(new File([blob], ref.alt || 'image', { type: blob.type }))
        md = md.replace(ref.match, link)
      } catch {
        md = md.replace(ref.match, '')
      }
    }
    this.finishPaste(paste, md, md.includes('\n') || /^!\[/.test(md) || !!listPrefix(md))
  }

  onDrop(e) {
    const files = [...(e.dataTransfer?.files || [])]
    if (!files.length || !this.note) return false
    e.preventDefault()
    this.view.dispatch({ selection: { anchor: this.view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? this.view.state.selection.main.head } })
    this.insertFiles(files)
    return true
  }

  focus(atEnd = false) {
    if (atEnd) this.view.dispatch({ selection: { anchor: this.view.state.doc.length } })
    this.view.focus()
  }

  checklist() {
    toggleChecklist(this.view)
  }
}
