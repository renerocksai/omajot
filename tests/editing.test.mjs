import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as M from '../Model.mjs'
import { renderMarkdown, toggleTaskEdit } from '../web/src/markdown.js'

test('a Qt list edit only changes its own row, including after a deliberate gap', () => {
  for (const [source, marker] of [
    ['- first\n\n- second', '- '],
    ['- first\n- second\n\n- third\n- fourth', '- '],
    ['🎉\n> * [X] done', '> * [ ] '],
    ['- parent\n\t9) child', '\t10) '],
  ]) {
    const change = M.continueList(source, source.length)
    const continued = M.applyEdit(source, change.edit)
    assert.equal(continued, source + '\n' + marker)
    assert.equal(change.caret, continued.length)
    for (const exit of [M.continueList, M.backspaceList]) {
      const { edit, caret } = exit(continued, change.caret)
      const after = M.applyEdit(continued, edit)
      assert.equal(after, source + '\n' + (marker.startsWith('>') ? '> ' : ''))
      assert.equal(caret, after.length)
    }
  }
  const split = '- one\n\n- two'
  assert.equal(M.applyEdit(split, M.continueList(split, 4).edit), '- on\n- e\n\n- two')
  for (const text of ['- - -', '> ~~~md\n> - literal', '- ```\n  - literal']) {
    assert.equal(M.continueList(text, text.length), null)
  }
})

test('a pasted list replaces just the empty marker, except inside literal code', () => {
  const content = '- a\r\n- b'
  for (const [before, after] of [
    ['- ', '- a\n- b'], ['- [ ] ', '- a\n- b'], ['>   - ', '>   - a\n>   - b'],
    ['- parent\n  - ', '- parent\n  - a\n  - b'], ['~~~\n- ', '~~~\n- - a\n- b'],
  ]) {
    assert.equal(M.applyEdit(before, M.pasteEdit(before, before.length, before.length, content)), after)
  }
  assert.equal(M.applyEdit('- text', M.pasteEdit('- text', 2, 6, 'value')), '- value')
})

test('Qt checkbox links and browser offsets edit the same source character', () => {
  for (const quote of ['', '> ', '> > ']) {
    for (const indent of ['', '  ', '\t']) {
      for (const marker of ['-', '*', '+', '1.', '10)']) {
        const lead = '📒\r\n\r\n' + quote + indent + marker + '\t'
        const source = lead + '[X] item\r\n'
        const web = [...renderMarkdown(source).matchAll(/data-off="(\d+)"/g)]
        const qt = [...M.previewHtml(source).matchAll(/href="task:(\d+)"/g)]
        assert.deepEqual(web.map(m => +m[1]), [lead.length], source)
        assert.deepEqual(qt.map(m => +m[1]), [2], source)
        const edit = M.toggleTaskAtLine(source, 2)
        assert.deepEqual(edit, toggleTaskEdit(source, lead.length))
        assert.equal(M.applyEdit(source, edit), lead + '[ ] item\r\n')
      }
    }
  }
  for (const text of ['- [x](https://example.org)', '- - [ ] literal', '- [ ]\u00a0text', '> ~~~\n> - [ ] code']) {
    assert.doesNotMatch(renderMarkdown(text), /data-off=/)
    assert.doesNotMatch(M.previewHtml(text), /href="task:/)
    assert.equal(M.toggleTaskAtLine(text, text.split('\n').length - 1), null)
  }
})
