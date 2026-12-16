import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderInline } from '../src/markdown.js'

test('link labels preserve code, emphasis, escaped punctuation and images', () => {
  const html = renderInline('[**See** `a\\_b` and \\*](https://example.org) [![plot](p.png)](/full)')
  assert.match(html, /<strong>See<\/strong> <code>a\\_b<\/code> and \*<\/a>/)
  assert.match(html, /href="\/full"[^>]*><img src="p.png" alt="plot"[^>]*><\/a>/)
  assert.doesNotMatch(html, /undefined|\0/)
})

test('literal spans leave no internal tokens or markup inside attributes', () => {
  assert.equal(renderInline('`a\\*b` and `` x`y ``'), '<code>a\\*b</code> and <code>x`y</code>')
  assert.equal(renderInline('\\`a\\`'), '`a`')
  assert.match(renderInline('![`"<` \\*](pic\\(2\\).png)'), /src="pic\(2\).png" alt="&quot;&lt; \*"/)
  assert.equal(renderInline('\0' + '99\0'), '\ufffd99\ufffd')
})

test('bare URLs include balanced parentheses but exclude sentence punctuation', () => {
  assert.match(renderInline('(https://example.org/A_(b)).'), /href="https:\/\/example.org\/A_\(b\)"[^>]*>https:\/\/example.org\/A_\(b\)<\/a>\)\.$/)
})

test('combined formatting nests cleanly in either order and leaves unmatched marks alone', () => {
  assert.equal(renderInline('***both***'), '<strong><em>both</em></strong>')
  assert.equal(renderInline('**bold *nested***'), '<strong>bold <em>nested</em></strong>')
  assert.equal(renderInline('*italic **strong***'), '<em>italic <strong>strong</strong></em>')
  assert.equal(renderInline('~~**done**~~'), '<del><strong>done</strong></del>')
  assert.equal(renderInline('pre**fix**es un~~done~~ 2*3*4'), 'pre<strong>fix</strong>es un<del>done</del> 2*3*4')
  assert.equal(renderInline('a_b_c 2 * 3 and **unfinished'), 'a_b_c 2 * 3 and **unfinished')
})
