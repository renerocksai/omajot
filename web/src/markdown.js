// A small markdown → HTML renderer for the note preview.
//
// Covers what notes use: headings, paragraphs (single newlines are line
// breaks, as in Apple Notes), emphasis, strong, strikethrough, inline code,
// fenced code, links, autolinks, images, nested lists, task lists, quotes,
// GFM tables, rules and inline #hashtags. Everything else is escaped text.
//
// The first line of a note is its title (Apple Notes style): with
// `{ title: true }` a leading paragraph's first line renders on its own as
// `<p class="title">`, like the editor's first line, and the rest of that
// paragraph follows as an ordinary one.
//
// Two omajot specifics:
// - `attachments/<sha256>.<ext>` image and link targets are mapped through
//   `resolveAttachment(name)` (the PWA serves them from `api/blobs/<name>`).
// - Task checkboxes carry `data-off`, the UTF-16 offset of the `[` in the
//   source, so a click can toggle the source text with one edit.

const ATTACHMENT = /^attachments\/([0-9a-f]{64}\.[a-z0-9]{1,10})$/

export function attachmentName(src) {
  const m = ATTACHMENT.exec(src)
  return m ? m[1] : null
}

export function defaultResolve(name) {
  return 'api/blobs/' + name
}

export function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function safeUrl(url, resolve) {
  const name = attachmentName(url)
  if (name) return resolve(name)
  const trimmed = url.trim()
  // file: stays a link: the Omarchy plugin and the TUI open local files after
  // a confirmation (browsers do not follow file: links from a web page).
  if (/^(https?:|mailto:|file:|#|\/|\.{0,2}\/)/i.test(trimmed)) return trimmed
  if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(trimmed)) return trimmed
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed // relative
  return '#'
}

// ---------------------------------------------------------------- inline

// `(url "title")`; the url may contain one level of balanced parentheses.
const TARGET = '\\(\\s*<?((?:[^()\\s>]|\\([^()\\s]*\\))+)>?(?:\\s+"([^"]*)")?\\s*\\)'

// The Omarchy plugin runs this file in Qt's JS engine (V4), which compiles
// \p{…} escapes but never matches them, and has no regex lookbehind. There
// the tag letters fall back to explicit ranges (the same as Model.mjs).
const UNICODE_CLASSES = (() => {
  try { return new RegExp('^\\p{L}$', 'u').test('é') } catch (e) { return false }
})()
const LETTER = UNICODE_CLASSES ? '\\p{L}' : 'A-Za-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u024F\\u0370-\\u03FF'
  + '\\u0400-\\u04FF\\u0590-\\u05FF\\u0600-\\u06FF\\u0900-\\u097F\\u3040-\\u30FF\\u4E00-\\u9FFF\\uAC00-\\uD7AF'
const DIGIT = UNICODE_CLASSES ? '\\p{N}' : '0-9'
const TAG = new RegExp('(^|[\\s(])#([' + LETTER + DIGIT + '_\\-/]*[' + LETTER + '_][' + LETTER + DIGIT + '_\\-/]*)',
  UNICODE_CLASSES ? 'gu' : 'g')

// Equal-length runs delimit inline code. Index the next matching run once
// so an unmatched opener never consumes part of a longer run.
export function codeSpans(text) {
  const ticks = /`+/g
  const runs = []
  const last = {}
  let m
  while ((m = ticks.exec(text))) {
    const n = m[0].length
    const run = { from: m.index, to: ticks.lastIndex, next: null }
    if (last[n]) last[n].next = run
    last[n] = run
    runs.push(run)
  }
  const spans = []
  let end = 0
  for (const run of runs) {
    if (run.from < end || !run.next) continue
    let i = run.from
    while (i > 0 && text[i - 1] === '\\') i--
    if ((run.from - i) % 2) continue
    end = run.next.to
    spans.push({ from: run.from, to: end, code: text.slice(run.to, run.next.from) })
  }
  return spans
}

// Image matches arrive in source order. Walk the code spans only once,
// including when a single paragraph contains many lines and images.
function codeMatcher(text) {
  const spans = codeSpans(text)
  let i = 0
  return at => {
    while (i < spans.length && spans[i].to <= at) i++
    return i < spans.length && spans[i].from <= at
  }
}

// Attachment ranges in one source line for Qt and CodeMirror.
const IMAGE = new RegExp('!\\[((?:\\\\.|[^\\]\\\\])*)\\]' + TARGET, 'g')
export function attachmentImages(line, inCode) {
  const images = []
  if (!line.includes('![') || !line.includes('attachments/')) return images
  if (!inCode) inCode = codeMatcher(line)
  let m
  IMAGE.lastIndex = 0
  while ((m = IMAGE.exec(line))) {
    const name = attachmentName(m[2])
    if (!name || inCode(m.index)) continue
    let before = m.index
    while (before > 0 && line[before - 1] === '\\') before--
    if ((m.index - before) % 2) continue
    images.push({ from: m.index, to: IMAGE.lastIndex, name, alt: m[1].replace(/\\([\\[\]])/g, '$1') })
  }
  return images
}

// A span can cross lines within a paragraph. Ask the renderer where those
// paragraphs start and end, then match against the original source so Qt
// can still split the note at the exact image offsets.
export function previewAttachmentImages(lines) {
  const fenced = new Set()
  const byLine = []
  function paragraph(from, to) {
    if (to - from < 2) return
    const text = lines.slice(from, to).join('\n')
    if (!text.includes('`') || !text.includes('attachments/')) return
    const inCode = codeMatcher(text)
    let offset = 0
    for (let i = from; i < to; i++) {
      if (lines[i].includes('![')) byLine[i] = attachmentImages(lines[i], at => inCode(offset + at))
      offset += lines[i].length + 1
    }
  }
  if (lines.some(line => /`|~~~/.test(line))) renderBlocks(blockLines(lines), { fenced, paragraph, title: true })
  return lines.map((line, i) => fenced.has(i) ? [] : byLine[i] || attachmentImages(line))
}

// Match from the inside out. Independent strong/em replacements produce
// crossed HTML tags when both shortcuts apply to the same selection.
function emphasis(text) {
  const tokens = []
  const open = []
  const runs = /\*+|_+|~~/g
  let last = 0
  let m
  while ((m = runs.exec(text))) {
    tokens.push(text.slice(last, m.index))
    last = runs.lastIndex
    let marks = m[0]
    const before = text[m.index - 1] || ''
    const after = text[last] || ''
    if (marks.length <= 3 && /\S/.test(before) && !(marks[0] === '_' && /\w/.test(after))) {
      while (open.length && marks.startsWith(open[open.length - 1].mark)) {
        const { index, mark, tag } = open.pop()
        tokens[index] = '<' + tag + '>'
        tokens.push('</' + tag + '>')
        marks = marks.slice(mark.length)
      }
    }
    // Bold and strike shortcuts can select part of a word. Keep single
    // in-word stars and underscores literal, as in 2*3*4 or a_b_c.
    if (marks.length <= 3 && /\S/.test(after) && (!/\w/.test(before) || marks.startsWith('**') || marks === '~~')) {
      while (marks.length) {
        const mark = marks.slice(0, 2)
        const tag = mark === '~~' ? 'del' : mark.length === 2 ? 'strong' : 'em'
        open.push({ index: tokens.length, mark, tag })
        tokens.push(mark)
        marks = marks.slice(mark.length)
      }
    }
    tokens.push(marks)
  }
  tokens.push(text.slice(last))
  return tokens.join('')
}

export function renderInline(text, opts = {}) {
  const resolve = opts.resolveAttachment || defaultResolve
  // Keep opaque spans in the same scope as their containing link label.
  // When a span lands in an attribute, only use its escaped text, never HTML.
  const slots = []
  const hold = (html, plain = '') => '\u0000' + (slots.push({ html, plain }) - 1) + '\u0000'
  const restore = (s, key) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[+i][key])
  const attr = s => escapeHtml(restore(s, 'plain'))
  const target = url => escapeHtml(safeUrl(restore(url, 'plain'), resolve))
  function format(s) {
    s = emphasis(escapeHtml(s))
    s = s.replace(TAG, (_, pre, tag) => pre + '<span class="tag">#' + tag + '</span>')
    return restore(s.replace(/\n/g, '<br>'), 'html')
  }

  // Code is literal, including backslashes and Markdown escapes. Reserve
  // NUL for our internal placeholders even in imported text.
  text = text.replace(/\u0000/g, '\ufffd')
  let s = ''
  let last = 0
  for (const span of codeSpans(text)) {
    const code = span.code.replace(/\n/g, ' ').replace(/^ (.*\S.*) $/, '$1')
    s += text.slice(last, span.from) + hold('<code>' + escapeHtml(code) + '</code>', code)
    last = span.to
  }
  s += text.slice(last)
  s = s.replace(/\\\n/g, () => hold('<br>', '\n'))
  s = s.replace(/\\([\\`*_{}\[\]()#+\-.!~|<>])/g, (_, c) => hold(escapeHtml(c), c))
  s = s.replace(new RegExp('!\\[([^\\]]*)\\]' + TARGET, 'g'), (_, alt, url, title) =>
    hold('<img src="' + target(url) + '" alt="' + attr(alt) + '"'
      + (title ? ' title="' + attr(title) + '"' : '') + ' loading="lazy">', restore(alt, 'plain')))
  s = s.replace(new RegExp('\\[([^\\]]+)\\]' + TARGET, 'g'), (_, label, url, title) =>
    hold('<a href="' + target(url) + '"'
      + (title ? ' title="' + attr(title) + '"' : '')
      + ' target="_blank" rel="noopener">' + format(label) + '</a>'))
  // Autolinks and bare URLs. A balanced closing parenthesis belongs to the URL.
  const link = url => hold('<a href="' + attr(url) + '" target="_blank" rel="noopener">' + attr(url) + '</a>')
  s = s.replace(/<(https?:\/\/[^>\s]+)>/g, (_, url) => link(url))
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>\u0000]+)/g, (_, pre, url) => {
    let extra = (url.match(/\)/g) || []).length - (url.match(/\(/g) || []).length
    let end = url.length
    while (end && (/[.,;:!?'"]/.test(url[end - 1]) || (url[end - 1] === ')' && extra-- > 0))) end--
    return pre + link(url.slice(0, end)) + url.slice(end)
  })
  return format(s)
}

// ---------------------------------------------------------------- blocks

// The editor and the Qt image splitter also need to know which lines are
// literal. Keep the whole opening run: three ticks do not close four.
function openingFence(text) {
  const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(text)
  if (!m || (m[2][0] === '`' && m[3].includes('`'))) return null
  const lang = m[3].trim().split(/\s+/, 1)[0]
  return { indent: m[1].length, marker: m[2], lang: /^[\w+.-]+$/.test(lang) ? lang : '' }
}

function closesFence(text, marker) {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(text)
  return !!m && m[1].startsWith(marker)
}

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const QUOTE = /^ {0,3}> ?/
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)/
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

function indentOf(text) {
  return /^\s*/.exec(text)[0].length
}

function isBlank(line) {
  return line.text.trim() === ''
}

function blockMarker(t) {
  return openingFence(t) || HEADING.test(t) || RULE.test(t) || QUOTE.test(t) || ITEM.test(t)
}

function startsBlock(lines, i) {
  return blockMarker(lines[i].text) || tableHeader(lines, i)
}

function tableHeader(lines, i) {
  if (!lines[i].text.includes('|') || i + 1 >= lines.length || !TABLE_SEP.test(lines[i + 1].text)) return null
  const head = splitRow(lines[i].text)
  return head.length === splitRow(lines[i + 1].text).length ? head : null
}

function splitRow(text) {
  const t = text.trim()
  // Consume escaped pairs so a literal backslash before a separator does
  // not swallow it. In tables, \| is a literal pipe even in a code span.
  const cells = []
  let cell = ''
  for (let k = t.startsWith('|') ? 1 : 0; k < t.length; k++) {
    if (t[k] === '\\' && k + 1 < t.length) {
      if (t[k + 1] !== '|') cell += '\\'
      cell += t[++k]
    } else if (t[k] === '|') {
      cells.push(cell.trim())
      if (k === t.length - 1) return cells
      cell = ''
    } else cell += t[k]
  }
  cells.push(cell.trim())
  return cells
}

// Keep source line numbers and UTF-16 offsets when removing list, quote,
// indentation and checkbox prefixes.
function sliceLine(line, n) {
  return { text: line.text.slice(n), off: line.off + n, index: line.index }
}

function renderBlocks(lines, opts, tight = false, depth = 0) {
  // Pasted mail threads can contain thousands of quote markers. Render
  // the remainder literally instead of exhausting the JS or Qt stack.
  if (depth >= 32) {
    if (opts.fenced) {
      for (const line of lines) opts.fenced.add(line.index)
      return ''
    }
    return '<p>' + lines.map(line => escapeHtml(line.text)).join('<br>') + '</p>'
  }
  const inline = text => opts.fenced ? '' : renderInline(text, opts)
  let html = ''
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const t = line.text
    if (isBlank(line)) { i++; continue }

    let m
    if ((m = openingFence(t))) {
      const { marker, lang, indent } = m
      const body = []
      i++
      while (i < lines.length && !closesFence(lines[i].text, marker)) {
        const code = lines[i].text
        if (!opts.fenced) body.push(indent ? code.slice(Math.min(indent, indentOf(code))) : code)
        i++
      }
      if (opts.fenced) {
        const last = lines[Math.min(i, lines.length - 1)].index
        for (let k = line.index; k <= last; k++) opts.fenced.add(k)
      }
      i++ // closing fence (or end)
      html += '<pre><code' + (lang ? ' class="language-' + escapeHtml(lang) + '"' : '') + '>'
        + escapeHtml(body.join('\n')) + '</code></pre>'
      continue
    }
    if ((m = HEADING.exec(t))) {
      const level = m[1].length
      html += '<h' + level + '>' + inline(m[2] || '') + '</h' + level + '>'
      i++
      continue
    }
    if (RULE.test(t)) {
      html += '<hr>'
      i++
      continue
    }
    if (QUOTE.test(t)) {
      const inner = []
      while (i < lines.length && !isBlank(lines[i]) && (QUOTE.test(lines[i].text) || inner.length)) {
        const q = QUOTE.exec(lines[i].text)
        if (q) inner.push(sliceLine(lines[i], q[0].length))
        else if (startsBlock(lines, i)) break
        else inner.push(lines[i]) // lazy continuation
        i++
      }
      html += '<blockquote>' + renderBlocks(inner, opts, false, depth + 1) + '</blockquote>'
      continue
    }
    // A second marker on the same line is part of the item text. Only
    // a new source line can start a child list with its own checkbox.
    if (ITEM.test(t) && !(tight && i === 0)) {
      const r = renderList(lines, i, opts, depth)
      html += r.html
      i = r.next
      continue
    }
    const head = tableHeader(lines, i)
    if (head) {
      const aligns = splitRow(lines[i + 1].text).map(c =>
        c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : '')
      const cell = (tag, c, k) => '<' + tag + (aligns[k] ? ' style="text-align:' + aligns[k] + '"' : '') + '>'
        + inline(c) + '</' + tag + '>'
      html += '<table><thead><tr>' + head.map((c, k) => cell('th', c, k)).join('') + '</tr></thead><tbody>'
      i += 2
      while (i < lines.length && lines[i].text.includes('|') && !blockMarker(lines[i].text)) {
        const row = splitRow(lines[i].text)
        html += '<tr>' + head.map((_, k) => cell('td', row[k] || '', k)).join('') + '</tr>'
        i++
      }
      html += '</tbody></table>'
      continue
    }
    // Paragraph, or a setext heading when underlined with === or ---.
    const para = [t.trim()]
    i++
    let setext = 0
    while (i < lines.length && !isBlank(lines[i])) {
      const u = SETEXT.exec(lines[i].text)
      // "- " is a just-typed empty bullet. Keep the line above it intact.
      if (u && !/^ {0,3}-[ \t]+$/.test(lines[i].text)) { setext = u[1][0] === '=' ? 1 : 2; i++; break }
      if (startsBlock(lines, i)) break
      para.push(lines[i].text.trim())
      i++
    }
    const title = !setext && depth === 0 && opts.title && html === ''
    if (opts.paragraph) opts.paragraph(line.index + (title ? 1 : 0), line.index + para.length)
    if (setext) {
      html += '<h' + setext + '>' + inline(para.join('\n')) + '</h' + setext + '>'
      continue
    }
    if (title) {
      // A backslash hard break ending the title line has nothing left to break.
      html += '<p class="title">' + inline(para.shift().replace(/(^|[^\\])\\$/, '$1')) + '</p>'
      if (!para.length) continue
    }
    const inner = inline(para.join('\n'))
    // Keep an item compact unless its own paragraph has a block boundary.
    // A blank line inside a child list must not loosen its parent or siblings.
    const compact = tight && !html && !(i < lines.length && isBlank(lines[i]))
    html += compact ? inner : '<p>' + inner + '</p>'
  }
  return html
}

function renderList(lines, start, opts, depth) {
  const first = ITEM.exec(lines[start].text)
  const baseIndent = first[1].length
  const ordered = /\d/.test(first[2])
  const startNum = ordered ? parseInt(first[2], 10) : 1
  const items = []
  let i = start
  let blanks = 0

  while (i < lines.length) {
    const line = lines[i]
    if (isBlank(line)) { blanks++; i++; continue }
    const m = ITEM.exec(line.text)
    const indent = indentOf(line.text)
    if (indent <= baseIndent + 1 && RULE.test(line.text)) break
    if (m && m[1].length <= baseIndent + 1 && m[1].length >= baseIndent - 1 && (/\d/.test(m[2]) === ordered)) {
      // In a note an empty line separates groups. A single loose list
      // would put a paragraph gap after *every* item (or none, for tasks)
      // and ignore any new starting number in the second group.
      if (blanks) break
      const contentIndent = m[0].length
      items.push({ lines: [sliceLine(line, contentIndent)], contentIndent })
      i++
      continue
    }
    if (!items.length) break
    const item = items[items.length - 1]
    if (indent >= Math.min(item.contentIndent, baseIndent + 2)) {
      // Child content (nested list or continuation), de-indented.
      const cut = Math.min(indent, item.contentIndent)
      for (let j = i - blanks; j < i; j++) item.lines.push(lines[j])
      blanks = 0
      item.lines.push(sliceLine(line, cut))
      i++
      continue
    }
    if (!blanks && !isBlank(item.lines[item.lines.length - 1]) && !startsBlock(lines, i)) {
      item.lines.push(line) // lazy continuation
      i++
      continue
    }
    break
  }
  // Leave trailing blank lines for the caller.
  i -= blanks

  let html = ordered ? '<ol' + (startNum !== 1 ? ' start="' + startNum + '"' : '') + '>' : '<ul>'
  for (const item of items) {
    const head = item.lines[0]
    const task = /^\[([ xX])\](?=[ \t]|$)/.exec(head.text)
    let body = item.lines
    let prefix = ''
    let cls = ''
    if (task) {
      const checked = task[1] !== ' '
      prefix = '<input type="checkbox" class="task" data-off="' + head.off + '"' + (checked ? ' checked' : '') + '> '
      cls = ' class="task-item' + (checked ? ' done' : '') + '"'
      body = [sliceLine(head, head.text.length > 3 ? 4 : 3), ...item.lines.slice(1)]
    }
    html += '<li' + cls + '>' + prefix + renderBlocks(body, opts, true, depth + 1) + '</li>'
  }
  html += ordered ? '</ol>' : '</ul>'
  return { html, next: i }
}

function blockLines(sourceLines) {
  const lines = []
  let off = 0
  // Strip a trailing CR for block matching but count it in source offsets.
  // Leading tabs count as 4 spaces;
  // `off` is shifted back by the expansion, so `off + k` is exact for any
  // index past the leading whitespace, which is where offsets are taken.
  for (const text of sourceLines) {
    const lead = /^[ \t]*/.exec(text)[0]
    const expanded = lead.replace(/\t/g, '    ')
    lines.push({ text: expanded + text.slice(lead.length).replace(/\r$/, ''), off: off - (expanded.length - lead.length), index: lines.length })
    off += text.length + 1
  }
  return lines
}

// Qt needs literal regions for both Enter and attachment extraction. Use
// the same block boundaries, even inside lists/quotes or unclosed fences.
export function fencedLineIndices(lines) {
  const fenced = new Set()
  if (lines.some(line => /```|~~~/.test(line))) renderBlocks(blockLines(lines), { fenced })
  return fenced
}

export function renderMarkdown(src, opts = {}) {
  return renderBlocks(blockLines(src.split('\n')), opts)
}

// A note snippet as plain words, for the note list: no markup tokens ("-",
// "[x]", "|", "##", ":--", "---"), no emphasis marks, links as their text.
// The same rules as the TUI's plainSnippet (src/tui/model.zig).
export function plainSnippet(raw) {
  const out = []
  for (const word of String(raw || '').split(/\s+/)) {
    if (!word || /^[-*+>|#:[\]`=~]+$/.test(word) || /^\[[xX]\]$/.test(word)) continue
    let w = ''
    for (let i = 0; i < word.length; i++) {
      const c = word[i]
      if (c === '*' || c === '`' || c === '~' || c === '[') continue
      if (c === '!' && word[i + 1] === '[') continue
      if (c === ']' && word[i + 1] === '(') {
        const close = word.indexOf(')', i)
        i = close < 0 ? word.length : close
        continue
      }
      if (c === '_' && (i === 0 || i + 1 === word.length)) continue
      w += c
    }
    if (w) out.push(w)
  }
  return out.join(' ')
}

// Toggles the task checkbox whose `[` is at `off`. Returns the edit
// { pos, del, ins } for the source, or null when there is no checkbox there.
export function toggleTaskEdit(src, off) {
  const box = src.slice(off, off + 3)
  if (box === '[ ]') return { pos: off + 1, del: 1, ins: 'x' }
  if (box === '[x]' || box === '[X]') return { pos: off + 1, del: 1, ins: ' ' }
  return null
}
