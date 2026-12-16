import { test } from 'node:test'
import assert from 'node:assert/strict'
import { displayText, displayEdit, displayOffset, sourceEdit, sourceOffset } from '../src/newlines.js'
import { applyEdit } from '../src/patch.js'

test('Windows line breaks map task and list edits to the exact source positions', () => {
  const raw = '📒\r\n- [ ] target\r\n\r\n- other'
  const view = displayText(raw)
  const toggle = sourceEdit(raw, { pos: view.indexOf('[') + 1, del: 1, ins: 'x' })
  assert.equal(applyEdit(raw, toggle), '📒\r\n- [x] target\r\n\r\n- other')
  const enter = sourceEdit(raw, { pos: view.length, del: 0, ins: '\n- ' })
  assert.equal(applyEdit(raw, enter), raw + '\r\n- ')
  const join = sourceEdit(raw, { pos: 2, del: 1, ins: '' })
  assert.deepEqual(join, { pos: 2, del: 2, ins: '' })
  assert.deepEqual(displayEdit(raw, { pos: 2, del: 1, ins: '' }), { pos: 2, del: 0, ins: '' })
})

test('undo restores the original line endings after the note was emptied', () => {
  const raw = 'Title\r\n- first\n- second\r\n- third\rlast'
  const undo = { pos: 0, del: 0, ins: displayText(raw) }
  assert.equal(sourceEdit('', undo, raw.match(/\r\n?|\n/g)).ins, raw)
})

test('local and remote edits in mixed-ending notes agree, even when a patch splits a CRLF', () => {
  for (const raw of ['a\nb', 'a\r\nb\nc\r\n', '\r\n\r\n', 'a\rX\nb', '\r\r\n\n\r']) {
    const view = displayText(raw)
    for (let pos = 0; pos <= view.length; pos++) {
      assert.equal(displayOffset(raw, sourceOffset(raw, pos)), pos)
      for (let del = 0; pos + del <= view.length; del++) {
        for (const ins of ['', 'y', '\n', '\n- ']) {
          const edit = { pos, del, ins }
          assert.equal(displayText(applyEdit(raw, sourceEdit(raw, edit))), applyEdit(view, edit))
        }
      }
    }
    for (let pos = 0; pos <= raw.length; pos++) {
      for (let del = 0; pos + del <= raw.length; del++) {
        for (const ins of ['', 'y', '\r', '\n', '\r\n', '\n- X\r']) {
          const edit = { pos, del, ins }
          assert.equal(applyEdit(view, displayEdit(raw, edit)), displayText(applyEdit(raw, edit)))
        }
      }
    }
  }
})
