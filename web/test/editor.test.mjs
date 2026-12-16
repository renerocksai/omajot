import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keymap } from '@codemirror/view'
import { NoteEditor, toggleChecklist } from '../src/editor.js'

// Exercise the actual editor keymap and Markdown syntax tree without a DOM.
// The browser suite covers event delivery, widget clicks, undo and sync.
function editor(doc, anchor = doc.length, head = anchor) {
  const initial = NoteEditor.prototype.makeState.call({ host: {} }, doc)
  const view = {
    state: initial.update({ selection: { anchor, head } }).state,
    dispatch: spec => { view.state = spec.state || view.state.update(spec).state },
    focus() {},
    get text() { return view.state.doc.toString() },
    get caret() { return view.state.selection.main.head },
    key(name, shift = false) {
      for (const binding of view.state.facet(keymap).flat()) {
        if (binding.key === name && (shift ? binding.shift : binding.run)?.(view)) return true
      }
      return false
    },
  }
  return view
}

test('Enter continues only the current item and never copies a gap elsewhere', () => {
  for (const [source, marker] of [
    ['- first\n\n- second', '- '], ['* a\n\n* b\n* c', '* '],
    ['+ start\n\n+ end `code`', '+ '], ['- a\n  - [x] child', '  - [ ] '],
    ['1. a\n\n2. b', '3. '], ['1) [X] 🎉', '2) [ ] '],
    ['> - a\n>\n> - b', '> - '], ['*\t[x]\titem', '*\t[ ] '],
  ]) {
    const v = editor(source)
    v.key('Enter')
    assert.equal(v.text, source + '\n' + marker)
    assert.equal(v.caret, v.text.length)
    v.key('Enter')
    assert.equal(v.text, source + '\n' + (marker.startsWith('>') ? '> ' : ''))
  }
  const split = editor('- abc\n\n- xyz', 3)
  split.key('Enter')
  assert.equal(split.text, '- a\n- bc\n\n- xyz')
  assert.equal(split.caret, 6)
})

test('empty bullets and task markers exit cleanly, including the second item', () => {
  for (const marker of ['- ', '- [ ]', '- [ ] ', '  - ', '2) [X] ', '*\t[ ]\t']) {
    for (const key of ['Enter', 'Backspace']) {
      const v = editor('- one\n' + marker)
      v.key(key)
      assert.equal(v.text, '- one\n')
      assert.equal(v.caret, v.text.length)
    }
  }
  const v = editor('- one\n- [x] two', 12)
  v.key('Backspace')
  assert.equal(v.text, '- one\ntwo')
})

test('a quoted list exits one level per Enter or Backspace without creating another row', () => {
  for (const key of ['Enter', 'Backspace']) {
    const source = '> > - first'
    const v = editor(source)
    v.key('Enter')
    for (const marker of ['> > - ', '> > ', '> ', '']) {
      assert.equal(v.text, source + '\n' + marker)
      assert.equal(v.caret, v.text.length)
      if (marker) v.key(key)
    }
  }
  for (const quote of ['> ', '>> ', '  > ', '>\t> ', '>']) {
    const v = editor(quote + 'body')
    v.key('Enter')
    assert.equal(v.text, quote + 'body\n' + quote)
  }
  const literal = editor('- ~~~md\n  - example')
  literal.key('Enter')
  assert.equal(literal.text, '- ~~~md\n  - example\n')
})

test('Shift+Enter, selected text, thematic rules and literal code use ordinary newlines', () => {
  const nested = editor('- a\n  - nested')
  nested.key('Enter', true)
  assert.equal(nested.text, '- a\n  - nested\n')
  const selected = editor('- one two', 5, 9)
  selected.key('Enter')
  assert.equal(selected.text, '- one\n')
  for (const raw of ['```md\n- [ ] literal', '~~~\n1. test', '> ```\n> - item', '- - -', '* * *']) {
    const v = editor(raw)
    v.key('Enter')
    assert.equal(v.text, raw + '\n')
  }
})

test('checklist conversion preserves completed items, blank lines, code and the unselected next line', () => {
  const source = '- [x] keep\n\n1. two\n> * three\n```\n- [ ] code\n```\nlast'
  const v = editor(source, 0, source.indexOf('last'))
  toggleChecklist(v)
  assert.equal(v.text, '- [x] keep\n\n1. [ ] two\n> * [ ] three\n```\n- [ ] code\n```\nlast')
  const blank = editor('')
  toggleChecklist(blank)
  assert.equal(blank.text, '- [ ] ')
  assert.equal(blank.caret, 6)
  toggleChecklist(blank)
  assert.equal(blank.text, '')
})

test('bold and italic toggle with selected marks, inner text, reverse selections or an empty caret', () => {
  for (const [key, mark] of [['Mod-b', '**'], ['Mod-i', '*']]) {
    const v = editor('a word b', 6, 2)
    v.key(key)
    assert.equal(v.text, 'a ' + mark + 'word' + mark + ' b')
    assert.equal(v.caret, 2 + mark.length)
    v.key(key)
    assert.equal(v.text, 'a word b')
    const marked = editor(mark + 'word' + mark, 0, 4 + 2 * mark.length)
    marked.key(key)
    assert.equal(marked.text, 'word')
    const blank = editor('')
    blank.key(key)
    assert.equal(blank.caret, mark.length)
    blank.key(key)
    assert.equal(blank.text, '')
  }
  const both = editor('**word**', 2, 6)
  both.key('Mod-i')
  assert.equal(both.text, '***word***')
  both.key('Mod-i')
  assert.equal(both.text, '**word**')
})
