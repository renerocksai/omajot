// omajot plugin model: everything that can be decided without a compositor.
//
// The QML files stay presentational; text diffing, patch transformation,
// undo, list continuation, the note index, and preview rendering live here so
// `node --test tests/` covers them. Positions are UTF-16 code units, the same
// units QString, JS strings and the daemon protocol use (docs/PROTOCOL.md §1).

import { previewAttachmentImages, attachmentName, fencedLineIndices, renderMarkdown, plainSnippet as markdownPlainSnippet } from "./web/src/markdown.js"
import { continueListLine, listPrefix, pasteListAtMarker, removeListPrefix } from "./web/src/list.js"
import { displayText, sourceEdit, displayEdit, displayOffset, sourceOffset } from "./web/src/newlines.js"
import { wrapSelection } from "./web/src/format.js"
export { wrapSelection, displayText, sourceEdit, displayEdit, displayOffset, sourceOffset }

export const PLUGIN_ID = "io.github.renerocksai.omajot"
// No built-in hub: each user runs their own. "" = let the daemon use its config.
export const DEFAULT_HUB_URL = ""
export const DEFAULT_DATA_SUBDIR = "omajot"

export const SOURCE_ALL = "all"
export const SOURCE_PINNED = "pinned"
export const SOURCE_UNFILED = "unfiled"
export const SOURCE_FOLDER = "folder"
export const SOURCE_TAG = "tag"
export const SOURCE_TRASH = "trash"

// Typing within this window at a contiguous position is one undo step.
export const UNDO_COALESCE_MS = 1200
export const MAX_UNDO = 500
export const MAX_IMAGE_PIXELS_PER_SIDE = 4096
export const RESTART_BACKOFF_MS = [500, 1000, 2000, 5000, 10000, 30000]

// Nerd Font / Font Awesome glyphs, as escapes so no editor can drop them.
export const GLYPH = {
  note: "\uf249",
  pin: "\uf08d",
  add: "\uf067",
  newNote: "\uf044",
  preview: "\uf06e",
  source: "\uf121",
  split: "\uf0db",
  window: "\uf2d0",
  folder: "\uf07b",
  folderOpen: "\uf07c",
  tag: "\uf02b",
  trash: "\uf1f8",
  all: "\uf01c",
  unfiled: "\uf15c",
  restore: "\uf0e2",
  rename: "\uf040",
  close: "\uf00d",
  move: "\uf08e",
  menu: "\uf0c9",
  // Task boxes in the preview (Font Awesome square-o / check-square).
  phone: "\uf10b",
  webApp: "\uf0ac",
  terminal: "\uf120",
  taskOpen: "\uf096",
  taskDone: "\uf14a"
}

// --- settings ---------------------------------------------------------------

export function normalizeHubUrl(value) {
  const url = String(value === undefined || value === null ? "" : value).trim().replace(/\/+$/, "")
  if (!/^https?:\/\/[^\s/?#@]+(:\d+)?(\/[^\s?#]*)?$/.test(url)) return DEFAULT_HUB_URL
  return url
}

function stripTrailingSlash(path) {
  return path.length > 1 ? path.replace(/\/+$/, "") : path
}

// `<dataHome>/omajot`, where dataHome is $XDG_DATA_HOME or ~/.local/share.
// An explicit setting wins; "~/" expands to the home directory.
export function dataDirectory(setting, home, xdgDataHome) {
  const homeDir = stripTrailingSlash(String(home || ""))
  const explicit = String(setting === undefined || setting === null ? "" : setting).trim()
  if (explicit !== "") {
    if (explicit === "~") return homeDir
    if (explicit.slice(0, 2) === "~/") return stripTrailingSlash(homeDir + explicit.slice(1))
    if (explicit.charAt(0) === "/") return stripTrailingSlash(explicit)
  }
  const xdg = String(xdgDataHome || "").trim()
  const base = xdg.charAt(0) === "/" ? stripTrailingSlash(xdg) : homeDir + "/.local/share"
  return base + "/" + DEFAULT_DATA_SUBDIR
}

// Qt's baseUrl resolves relative paths against the *directory* only when the
// URL ends in "/" (spikes/qml/REPORT.md).
export function directoryUrl(path) {
  const clean = stripTrailingSlash(String(path || ""))
  return "file://" + encodeURI(clean) + "/"
}

// An empty hub setting passes no --hub, so the daemon uses "hub" from
// ~/.config/omajot/config.json, else its built-in default.
export function daemonArgv(binary, hubUrl, dataDir) {
  const argv = [String(binary), "daemon"]
  const hub = normalizeHubUrl(hubUrl)
  if (hub !== "") argv.push("--hub", hub)
  argv.push("--data", String(dataDir))
  return argv
}

export function restartDelay(attempt) {
  const i = Math.max(0, Math.min(RESTART_BACKOFF_MS.length - 1, Math.floor(Number(attempt) || 0)))
  return RESTART_BACKOFF_MS[i]
}

// --- protocol lines ---------------------------------------------------------

// Parses one stdout line from the daemon. Returns null for anything that is
// not a JSON object, so log noise on stdout cannot crash the service.
export function parseLine(line) {
  const text = String(line === undefined || line === null ? "" : line).trim()
  if (text === "" || text.charAt(0) !== "{") return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value) ? value : null
  } catch (error) {
    return null
  }
}

export function requestLine(id, cmd, fields) {
  const message = { id: id, cmd: cmd }
  const extra = fields || {}
  for (const key in extra) {
    if (key !== "id" && key !== "cmd") message[key] = extra[key]
  }
  return JSON.stringify(message) + "\n"
}

// --- text edits -------------------------------------------------------------
//
// An edit is {pos, del, ins}: remove `del` units at `pos`, then insert `ins`
// there. Everything below is expressed in those three numbers.

export function applyEdit(text, edit) {
  const source = String(text)
  const pos = Math.max(0, Math.min(source.length, edit.pos))
  const end = Math.max(pos, Math.min(source.length, pos + edit.del))
  return source.slice(0, pos) + (edit.ins || "") + source.slice(end)
}

function isHighSurrogate(code) { return code >= 0xd800 && code <= 0xdbff }
function isLowSurrogate(code) { return code >= 0xdc00 && code <= 0xdfff }

// The single contiguous change turning `before` into `after`: common prefix,
// then common suffix. `hint` (the caret after the change) lets a keystroke at
// the end of a long note skip the full prefix scan, and ambiguous runs
// ("aa" -> "aaa") resolve towards the caret like an editor would.
export function diffText(before, after, hint) {
  const a = String(before)
  const b = String(after)
  if (a === b) return null
  const max = Math.min(a.length, b.length)
  // With a caret, the change cannot start after caret - growth: that bound
  // resolves "aa" -> "aaa" at the caret.
  const caret = Number(hint)
  const limit = hint !== undefined && isFinite(caret)
    ? Math.max(0, Math.min(max, caret - Math.max(0, b.length - a.length))) : max
  let start = 0
  // One native comparison skips most of a long note's unchanged prefix.
  if (limit > 256 && a.slice(0, limit - 1) === b.slice(0, limit - 1)) start = limit - 1
  while (start < limit && a.charCodeAt(start) === b.charCodeAt(start)) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--
    endB--
  }
  // Never split a surrogate pair: widen the edit to whole code points.
  if (start > 0 && isHighSurrogate(a.charCodeAt(start - 1))) start--
  if (endA < a.length && isLowSurrogate(a.charCodeAt(endA))) { endA++; endB++ }
  return { pos: start, del: endA - start, ins: b.slice(start, endB) }
}

// --- transform (mirrors src/core/ot.zig) --------------------------------------
//
// Edits and patches cross on the wire, so both sides transform, Jupiter style
// (docs/PROTOCOL.md §1 "Editing"). This is a line-for-line port of
// `xform` / `xformPrim` from src/core/ot.zig: the engine and this client must
// resolve every conflict identically. Remote (engine-side) changes win ties.
//
// A primitive is {kind: "ins"|"del", pos, len, text, tag}; `tag` is the edit
// seq or patch pseq and is copied to both halves of a split.

export function insPrim(pos, text, tag) {
  return { kind: "ins", pos: pos, len: 0, text: String(text), tag: tag || 0 }
}

export function delPrim(pos, len, tag) {
  return { kind: "del", pos: pos, len: len, text: "", tag: tag || 0 }
}

function emptyPrim(p) {
  return p.kind === "ins" ? p.text.length === 0 : p.len === 0
}

function copyPrim(p) {
  return { kind: p.kind, pos: p.pos, len: p.len, text: p.text, tag: p.tag }
}

// A client edit {pos, del, ins} as primitives: delete first, then insert.
export function primsFromEdit(pos, del, ins, tag) {
  const out = []
  if (del > 0) out.push(delPrim(pos, del, tag))
  if (ins && ins.length > 0) out.push(insPrim(pos, ins, tag))
  return out
}

function one(p) {
  return emptyPrim(p) ? [] : [p]
}

function two(p, q) {
  if (emptyPrim(p)) return one(q)
  if (emptyPrim(q)) return one(p)
  return [p, q]
}

// Insert `i` against delete `d`, both on the same text.
function insVsDel(i, d) {
  const dEnd = d.pos + d.len
  const moved = copyPrim(i)
  if (i.pos <= d.pos) {
    const d2 = copyPrim(d)
    d2.pos += i.text.length
    return { i: one(moved), d: one(d2) }
  }
  if (i.pos >= dEnd) {
    moved.pos -= d.len
    return { i: one(moved), d: one(copyPrim(d)) }
  }
  // Insert inside the deleted range: the text survives at the range start,
  // the delete splits around it.
  moved.pos = d.pos
  const before = delPrim(d.pos, i.pos - d.pos, d.tag)
  const after = delPrim(d.pos + i.text.length, dEnd - i.pos, d.tag)
  return { i: one(moved), d: two(before, after) }
}

function delVsDel(a, b) {
  const aEnd = a.pos + a.len
  const bEnd = b.pos + b.len
  const lo = Math.max(a.pos, b.pos)
  const hi = Math.min(aEnd, bEnd)
  const overlap = hi > lo ? hi - lo : 0
  const r = copyPrim(a)
  r.len = a.len - overlap
  r.pos = a.pos <= b.pos ? a.pos : (a.pos >= bEnd ? a.pos - b.len : b.pos)
  return r
}

export function xformPrim(a, b, aWins) {
  if (a.kind === "ins") {
    if (b.kind === "ins") {
      const a2 = copyPrim(a)
      const b2 = copyPrim(b)
      if (a.pos < b.pos || (a.pos === b.pos && aWins)) b2.pos += a.text.length
      else a2.pos += b.text.length
      return { a: one(a2), b: one(b2) }
    }
    const r = insVsDel(a, b)
    return { a: r.i, b: r.d }
  }
  if (b.kind === "ins") {
    const r = insVsDel(b, a)
    return { a: r.d, b: r.i }
  }
  return { a: one(delVsDel(a, b)), b: one(delVsDel(b, a)) }
}

// Transform two sequences made concurrently on the same text: `a` rewritten
// to apply after `b`, and `b` rewritten to apply after `a`.
export function xform(a, b, aWins) {
  if (a.length === 0 || b.length === 0) return { a: a.map(copyPrim), b: b.map(copyPrim) }
  if (a.length === 1 && b.length === 1) return xformPrim(a[0], b[0], aWins)
  if (a.length > 1) {
    const first = xform(a.slice(0, 1), b, aWins)
    const rest = xform(a.slice(1), first.b, aWins)
    return { a: first.a.concat(rest.a), b: rest.b }
  }
  const first = xform(a, b.slice(0, 1), aWins)
  const rest = xform(first.a, b.slice(1), aWins)
  return { a: rest.a, b: first.b.concat(rest.b) }
}

// Applies one primitive; returns null when it does not fit the text.
export function applyPrim(text, p) {
  if (p.pos < 0 || p.pos > text.length) return null
  if (p.kind === "ins") return text.slice(0, p.pos) + p.text + text.slice(p.pos)
  if (p.pos + p.len > text.length) return null
  return text.slice(0, p.pos) + text.slice(p.pos + p.len)
}

// The {pos, del, ins} piece a TextArea applies with remove()/insert().
export function primToPiece(p) {
  return p.kind === "ins" ? { pos: p.pos, del: 0, ins: p.text } : { pos: p.pos, del: p.len, ins: "" }
}

// Where `index` lands after `p`; `afterInsert` decides an insert exactly at it.
export function mapThroughPrim(index, p, afterInsert) {
  if (p.kind === "ins") {
    if (index > p.pos || (index === p.pos && afterInsert)) return index + p.text.length
    return index
  }
  if (index <= p.pos) return index
  if (index >= p.pos + p.len) return index - p.len
  return p.pos
}

// --- documents --------------------------------------------------------------
//
// One per open note, shared by every view of that note. `seq` numbers this
// client's edits; `pending` holds their primitives until the engine has
// applied them (a patch's `base` says how far it got); `ack` is the last
// patch `pseq` applied here, sent with every edit so the engine can
// transform an edit that crossed a patch in flight.

export function newDoc(note, text, seq, pseq) {
  return {
    note: String(note),
    text: String(text || ""),
    seq: Math.max(0, Math.floor(Number(seq) || 0)),
    ack: Math.max(0, Math.floor(Number(pseq) || 0)),
    pending: [],
    undo: [],
    redo: [],
    patches: 0,
    lastEditAt: 0,
    lastPatchAt: 0
  }
}

function coalesces(prev, entry, nowMs) {
  if (!prev || prev.stale || nowMs - prev.at > UNDO_COALESCE_MS) return false
  const typing = prev.removed === "" && entry.removed === "" && entry.inserted.length >= 1
    && entry.inserted.length <= 2 && prev.inserted.length > 0
    && entry.pos === prev.pos + prev.inserted.length
    // A word boundary starts a new step: "a b" undoes as "b", then "a ".
    && !(/\s$/.test(prev.inserted) && !/\s/.test(entry.inserted))
  const erasing = prev.inserted === "" && entry.inserted === "" && entry.removed.length <= 2
    && (entry.pos + entry.removed.length === prev.pos || entry.pos === prev.pos)
  return typing || erasing
}

function recordUndo(doc, edit, removed, nowMs) {
  const entry = { pos: edit.pos, removed: removed, inserted: edit.ins || "", at: nowMs }
  const prev = doc.undo.length > 0 ? doc.undo[doc.undo.length - 1] : null
  if (coalesces(prev, entry, nowMs)) {
    if (entry.removed === "") {
      prev.inserted += entry.inserted
    } else if (entry.pos + entry.removed.length === prev.pos) {
      prev.removed = entry.removed + prev.removed
      prev.pos = entry.pos
    } else {
      prev.removed += entry.removed
    }
    prev.at = nowMs
  } else {
    doc.undo.push(entry)
    if (doc.undo.length > MAX_UNDO) doc.undo.shift()
  }
  doc.redo = []
}

function nextEdit(doc, edit) {
  doc.seq += 1
  const out = { seq: doc.seq, ack: doc.ack, pos: edit.pos, del: edit.del, ins: edit.ins || "" }
  const prims = primsFromEdit(out.pos, out.del, out.ins, doc.seq)
  for (let i = 0; i < prims.length; i++) doc.pending.push(prims[i])
  doc.text = applyEdit(doc.text, out)
  return out
}

// A view changed its text to `newText`. Returns the edit to send, or null.
export function docLocalEdit(doc, newText, nowMs, caret) {
  const edit = diffText(doc.text, newText, caret)
  if (!edit) return null
  return docApplyLocal(doc, edit, nowMs)
}

// An edit decided by code (list continuation, paste, …) rather than typing.
export function docApplyLocal(doc, edit, nowMs) {
  if (edit.del === 0 && !(edit.ins && edit.ins.length)) return null
  const removed = doc.text.slice(edit.pos, edit.pos + edit.del)
  recordUndo(doc, edit, removed, nowMs || 0)
  doc.lastEditAt = nowMs || 0
  return nextEdit(doc, edit)
}

// The engine applied edit `seq`.
export function docAck(doc, seq) {
  doc.pending = doc.pending.filter(function (p) { return p.tag > seq })
}

function shiftStack(stack, p) {
  for (let i = 0; i < stack.length; i++) {
    const entry = stack[i]
    const start = mapThroughPrim(entry.pos, p, true)
    const end = mapThroughPrim(entry.pos + entry.inserted.length, p, false)
    // A remote change inside the entry's own text makes it unsafe to invert.
    if (end - start !== entry.inserted.length) entry.stale = true
    entry.pos = start
  }
}

// Applies a §1 `patch` event. Returns {pieces, resync}: the pieces every view
// applies, in order, with remove()/insert(); resync is true when the patch
// cannot belong to this document (the service then reloads the note).
export function docApplyPatch(doc, patch, nowMs) {
  const base = Math.max(0, Math.floor(Number(patch.base) || 0))
  const keep = doc.pending.filter(function (p) { return p.tag > base })
  const pseq = Math.max(0, Math.floor(Number(patch.pseq) || 0))
  const pos = Number(patch.pos)
  const del = Number(patch.del)
  if (!(pos >= 0 && del >= 0)) return { pieces: [], resync: true }
  const r = xform(primsFromEdit(pos, del, patch.ins || "", pseq), keep, true)
  let text = doc.text
  for (let i = 0; i < r.a.length; i++) {
    text = applyPrim(text, r.a[i])
    if (text === null) return { pieces: [], resync: true }
  }
  doc.text = text
  doc.pending = r.b
  if (pseq > 0) doc.ack = pseq
  for (let j = 0; j < r.a.length; j++) {
    shiftStack(doc.undo, r.a[j])
    shiftStack(doc.redo, r.a[j])
  }
  doc.patches += 1
  doc.lastPatchAt = nowMs || 0
  return { pieces: r.a.map(primToPiece), resync: false }
}

// Replaces the text wholesale after (re)opening; history no longer lines up.
export function docReset(doc, text, seq, pseq) {
  doc.text = String(text || "")
  doc.seq = Math.max(doc.seq, Math.floor(Number(seq) || 0))
  doc.ack = Math.max(0, Math.floor(Number(pseq) || 0))
  doc.pending = []
  doc.undo = []
  doc.redo = []
}

function invert(doc, from, to) {
  while (from.length > 0) {
    const entry = from.pop()
    if (entry.stale) continue
    if (doc.text.slice(entry.pos, entry.pos + entry.inserted.length) !== entry.inserted) continue
    to.push({ pos: entry.pos, removed: entry.inserted, inserted: entry.removed, at: 0 })
    const out = nextEdit(doc, { pos: entry.pos, del: entry.inserted.length, ins: entry.removed })
    out.caret = entry.pos + entry.removed.length
    return out
  }
  return null
}

// Undo inverts this client's own last step only; remote text is never touched.
export function docUndo(doc) { return invert(doc, doc.undo, doc.redo) }
export function docRedo(doc) { return invert(doc, doc.redo, doc.undo) }

// --- editing helpers --------------------------------------------------------

export function lineBounds(text, pos) {
  const source = String(text)
  const start = source.lastIndexOf("\n", Math.max(0, pos - 1)) + 1
  let end = source.indexOf("\n", pos)
  if (end < 0) end = source.length
  return { start: pos === 0 ? 0 : start, end: end }
}

// The editor supplies LF text and offsets. Keep Enter and task recognition
// identical to the web editor, including quote prefixes and blank items.
function inFence(text, end) {
  if (!/```|~~~/.test(text)) return false
  const lines = text.slice(0, end).split("\n")
  return fencedLineIndices(lines).has(lines.length - 1)
}

export function continueList(text, caret) {
  return editListLine(text, caret, continueListLine)
}

export function backspaceList(text, caret) {
  return editListLine(text, caret, removeListPrefix)
}

export function pasteEdit(text, from, to, clipboard) {
  const ins = displayText(clipboard)
  if (from === to) {
    const line = lineBounds(text, from)
    if (line.end === from) {
      const list = pasteListAtMarker(text.slice(line.start, from), ins)
      if (list !== null && !inFence(text, from)) return { pos: line.start, del: to - line.start, ins: list }
    }
  }
  return { pos: from, del: to - from, ins }
}

function editListLine(text, caret, operation) {
  const bounds = lineBounds(text, caret)
  const result = operation(text.slice(bounds.start, bounds.end), caret - bounds.start)
  if (!result || inFence(text, bounds.end)) return null
  result.edit.pos += bounds.start
  result.caret += bounds.start
  return result
}

// Toggles the checkbox on (0-based) line lineIndex. Returns an edit or null.
export function toggleTaskAtLine(text, lineIndex) {
  if (lineIndex < 0) return null
  let start = 0
  for (let i = 0; i < lineIndex; i++) {
    const next = text.indexOf("\n", start)
    if (next < 0) return null
    start = next + 1
  }
  const end = lineBounds(text, start).end
  const p = listPrefix(text.slice(start, end).replace(/\r$/, ""))
  if (!p || !p.task || inFence(text, end)) return null
  const at = start + p.quote.length + p.indent.length + p.marker.length + p.space.length
  return { pos: at + 1, del: 1, ins: p.task === "[ ]" ? "x" : " " }
}

// Tags: `#` + letters/digits/_/-//, at line start or after whitespace, outside
// code, and not a heading. Mirrors the §1 definition the engine uses.
// Letters from the common scripts, spelled out: Qt's JS engine has no \\p{L}.
const TAG_LETTERS = "A-Za-z0-9_\\-/\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u024F\\u0370-\\u03FF"
  + "\\u0400-\\u04FF\\u0590-\\u05FF\\u0600-\\u06FF\\u0900-\\u097F\\u3040-\\u30FF\\u4E00-\\u9FFF\\uAC00-\\uD7AF"
const TAG_BODY = "[" + TAG_LETTERS + "]"
const TAG_RE = new RegExp("(^|\\s)#(" + TAG_BODY + "+)", "g")

export function extractTags(text) {
  const source = String(text || "")
  const found = {}
  const lines = source.split("\n")
  let fenced = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue }
    if (fenced) continue
    const prose = line.replace(/`[^`]*`/g, " ")
    TAG_RE.lastIndex = 0
    let match
    while ((match = TAG_RE.exec(prose)) !== null) {
      const tag = match[2].replace(/[\/\-]+$/, "").toLowerCase()
      if (tag !== "" && !/^\d+$/.test(tag)) found[tag] = true
    }
  }
  return Object.keys(found).sort()
}

// The partial tag being typed at the caret ("#pro|" -> "pro"), or null.
export function tagPrefixAt(text, caret) {
  const before = String(text).slice(0, caret)
  const match = new RegExp("(^|\\s)#(" + TAG_BODY + "*)$").exec(before)
  if (!match) return null
  const lineStart = before.lastIndexOf("\n") + 1
  // "# " at a line start is a heading being typed, not a tag.
  if (match[2] === "" && before.length - 1 === lineStart && before.slice(lineStart) === "#") return ""
  return match[2]
}

export function tagCompletions(prefix, allTags, limit) {
  if (prefix === null || prefix === undefined) return []
  const p = String(prefix).toLowerCase()
  const out = []
  for (let i = 0; i < allTags.length && out.length < (limit || 6); i++) {
    const tag = String(allTags[i].tag || allTags[i])
    if (tag.indexOf(p) === 0 && tag !== p) out.push(tag)
  }
  return out
}

// --- note index -------------------------------------------------------------

export function noteTitle(note) {
  const title = note && note.title ? plainLine(note.title) : ""
  return title !== "" ? title : "New note"
}

export function upsertNotes(notes, updates) {
  const byId = {}
  const out = []
  for (let i = 0; i < notes.length; i++) {
    byId[notes[i].id] = out.length
    out.push(notes[i])
  }
  for (let j = 0; j < updates.length; j++) {
    const note = updates[j]
    if (!note || !note.id) continue
    if (byId[note.id] !== undefined) out[byId[note.id]] = note
    else {
      byId[note.id] = out.length
      out.push(note)
    }
  }
  return out
}

// Pinned first, then most recently updated.
export function sortNotes(notes) {
  return notes.slice().sort(function (a, b) {
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1
    return (Number(b.updated) || 0) - (Number(a.updated) || 0)
  })
}

export function tagCounts(notes) {
  const counts = {}
  for (let i = 0; i < notes.length; i++) {
    if (notes[i].trashed) continue
    const tags = notes[i].tags || []
    for (let j = 0; j < tags.length; j++) counts[tags[j]] = (counts[tags[j]] || 0) + 1
  }
  return Object.keys(counts).sort().map(function (tag) { return { tag: tag, count: counts[tag] } })
}

// Folders as a depth-first list with direct (`count`) and subtree (`total`)
// note counts. A parent that does not exist, or a cycle, puts the folder at
// the top level.
export function folderTree(folders, notes) {
  const byId = {}
  for (let i = 0; i < folders.length; i++) byId[folders[i].id] = folders[i]
  function effectiveParent(folder) {
    const seen = {}
    seen[folder.id] = true
    const parent = folder.parent && byId[folder.parent] ? folder.parent : null
    let cursor = parent
    while (cursor) {
      if (seen[cursor]) return null
      seen[cursor] = true
      const up = byId[cursor].parent
      cursor = up && byId[up] ? up : null
    }
    return parent
  }
  const children = {}
  const roots = []
  for (let j = 0; j < folders.length; j++) {
    const parent = effectiveParent(folders[j])
    if (parent) (children[parent] = children[parent] || []).push(folders[j])
    else roots.push(folders[j])
  }
  const direct = {}
  for (let k = 0; k < notes.length; k++) {
    if (notes[k].trashed || !notes[k].folder) continue
    direct[notes[k].folder] = (direct[notes[k].folder] || 0) + 1
  }
  function byName(a, b) { return String(a.name).localeCompare(String(b.name)) }
  const out = []
  function visit(folder, depth) {
    const row = { id: folder.id, name: folder.name, parent: folder.parent || null,
      depth: depth, count: direct[folder.id] || 0, total: 0 }
    out.push(row)
    let total = row.count
    const kids = (children[folder.id] || []).slice().sort(byName)
    for (let c = 0; c < kids.length; c++) total += visit(kids[c], depth + 1)
    row.total = total
    return total
  }
  roots.sort(byName)
  for (let r = 0; r < roots.length; r++) visit(roots[r], 0)
  return out
}

// All folder ids under `id`, including itself.
export function folderSubtree(tree, id) {
  const ids = {}
  let depth = -1
  for (let i = 0; i < tree.length; i++) {
    if (depth < 0) {
      if (tree[i].id === id) { depth = tree[i].depth; ids[id] = true }
      continue
    }
    if (tree[i].depth <= depth) break
    ids[tree[i].id] = true
  }
  return ids
}

export function notesForSource(notes, kind, id, tree) {
  const out = []
  const subtree = kind === SOURCE_FOLDER ? folderSubtree(tree || [], id) : null
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]
    if (kind === SOURCE_TRASH) { if (note.trashed) out.push(note); continue }
    if (note.trashed) continue
    if (kind === SOURCE_PINNED && !note.pinned) continue
    if (kind === SOURCE_UNFILED && note.folder) continue
    if (kind === SOURCE_FOLDER && !(note.folder && subtree[note.folder])) continue
    if (kind === SOURCE_TAG && (note.tags || []).indexOf(id) < 0) continue
    out.push(note)
  }
  return out
}

// Titles and snippets filter instantly; `bodyIds` widens that with the
// engine's full-text `search` result.
export function filterNotes(notes, query, bodyIds) {
  const q = plainLine(query).toLowerCase()
  if (q === "") return notes
  const hits = bodyIds || {}
  return notes.filter(function (note) {
    if (hits[note.id]) return true
    return String(note.title || "").toLowerCase().indexOf(q) >= 0
      || String(note.snippet || "").toLowerCase().indexOf(q) >= 0
      || (note.tags || []).some(function (t) { return ("#" + t).indexOf(q) >= 0 })
  })
}

export function findNote(notes, id) {
  for (let i = 0; i < notes.length; i++) if (notes[i].id === id) return notes[i]
  return null
}

export function idSet(ids) {
  const out = {}
  for (let i = 0; i < (ids || []).length; i++) out[ids[i]] = true
  return out
}

// --- formatting -------------------------------------------------------------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function toMillis(value) {
  if (value instanceof Date) return value.getTime()
  const n = Number(value)
  return isFinite(n) ? n : Date.now()
}

function formatAbsolute(ms, nowMs) {
  const date = new Date(ms)
  const stamp = date.getDate() + " " + MONTHS[date.getMonth()]
  const sameYear = date.getFullYear() === new Date(nowMs).getFullYear()
  return sameYear ? stamp : stamp + " " + date.getFullYear()
}

export function formatUpdated(ms, now) {
  const stamp = Number(ms)
  if (!isFinite(stamp) || stamp <= 0) return ""
  const nowMs = toMillis(now)
  const diff = nowMs - stamp
  if (diff < 0) return formatAbsolute(stamp, nowMs)
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return minutes + "m ago"
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + "h ago"
  const days = Math.floor(hours / 24)
  if (days < 7) return days + "d ago"
  return formatAbsolute(stamp, nowMs)
}

export function plainLine(text) {
  return String(text === undefined || text === null ? "" : text).replace(/\s+/g, " ").trim()
}

// The note list's snippet: plain words, as in the web app and the TUI.
export function plainSnippet(text) {
  return markdownPlainSnippet(text)
}

export function syncLabel(state, pending) {
  const n = Math.max(0, Number(pending) || 0)
  if (state === "online") return n > 0 ? "Syncing " + n : "Synced"
  if (state === "connecting") return "Connecting…"
  if (state === "offline") return n > 0 ? "Offline · " + n + " unsent" : "Offline"
  return "Starting…"
}

// --- preview ----------------------------------------------------------------
//
// Qt's Markdown renderer paints nothing for file:// images inside a Text in
// the shell (found in omajop), so images are lifted into their own segments
// and drawn by Image items. Each text segment keeps the line where it starts,
// so previewHtml can make its checkboxes `task:<line>` links that toggle the
// checkbox in the source.

export function attachmentUrl(dataDir, relative) {
  const rel = String(relative || "")
  if (!attachmentName(rel)) return ""
  return "file://" + encodeURI(stripTrailingSlash(String(dataDir)) + "/" + rel).replace(/[?#]/g, encodeURIComponent)
}

export function splitPreview(text, dataDir) {
  const source = String(text || "")
  if (!source.includes("attachments/")) return source.trim() ? [{ kind: "text", text: source, line: 0 }] : []
  const lines = source.split("\n")
  const byLine = previewAttachmentImages(lines)
  const segments = []
  let buffer = []
  let bufferLine = 0
  function flush(nextLine) {
    const chunk = buffer.join("\n")
    if (chunk.trim() !== "") segments.push({ kind: "text", text: chunk, line: bufferLine })
    buffer = []
    bufferLine = nextLine
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (buffer.length === 0) bufferLine = i
    const images = byLine[i]
    let last = 0
    for (const image of images) {
      const piece = line.slice(last, image.from)
      last = image.to
      if (piece.trim() !== "") buffer.push(piece)
      flush(i)
      const url = attachmentUrl(dataDir, "attachments/" + image.name)
      segments.push({ kind: "image", url: url, title: image.alt })
    }
    const tail = line.slice(last)
    if (!images.length || tail.trim() !== "") buffer.push(tail)
  }
  flush(lines.length)
  return segments
}

// Links a reader may open from a note: http(s) only, no credentials, no
// control characters. task: links are handled by the panel itself.
export function externalLinkUrl(link) {
  const url = String(link === undefined || link === null ? "" : link).trim()
  if (url === "" || /[\u0000-\u001f\u007f\s]/.test(url)) return ""
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)
  if (!scheme) return ""
  const name = scheme[1].toLowerCase()
  if (name !== "http" && name !== "https") return ""
  const authority = url.slice(scheme[0].length).split(/[/?#]/)[0]
  if (authority === "" || authority.indexOf("@") !== -1) return ""
  return url
}

// The local path of a `file://` link (`file:///p` or `file://localhost/p`,
// percent-decoded), "" for anything else. Opening it is up to the user
// (a confirmation) and tools/open-file.sh (no programs).
export function fileLinkPath(link) {
  const text = String(link === undefined || link === null ? "" : link).trim()
  const m = /^file:\/\/(?:localhost)?(\/[^?#]*)/i.exec(text)
  if (!m || m[1].length < 2) return ""
  let path
  try { path = decodeURIComponent(m[1]) } catch (e) { return "" }
  return /[\u0000-\u001f]/.test(path) ? "" : path
}

export function taskLine(link) {
  const match = /^task:(\d{1,7})$/.exec(String(link || ""))
  return match ? parseInt(match[1], 10) : -1
}

// --- preview HTML ------------------------------------------------------------
//
// The preview uses the web app's renderer (web/src/markdown.js), so the plugin
// and the web app read markdown the same way: the title line, line breaks,
// code, tables, checklists and #tags. Qt's rich text knows only a subset of
// HTML and CSS and no class selectors, so the renderer's HTML gets inline
// styles here. Raw HTML in a note is already escaped by the renderer.

function htmlColor(value) {
  const text = String(value || "").trim()
  return /^#[0-9a-fA-F]{3,8}$/.test(text) ? text : ""
}

function px(value, fallback) {
  const size = Math.round(Number(value))
  return isFinite(size) && size >= 6 && size <= 96 ? size : fallback
}

function quoteFamily(name) {
  return "'" + String(name || "").replace(/['"<>;]/g, "") + "'"
}

// The renderer's lists, parsed (they nest, so no single regex fits):
// render(tag, attrs, items [{ attrs, body }], gapAfter, depth) returns each list's HTML;
// bodies already have their nested lists rendered.
function transformLists(html, render) {
  const TAG_RE = /<(\/?)(ul|ol|li)\b([^>]*)>/g
  let pos = 0
  function next() {
    TAG_RE.lastIndex = pos
    return TAG_RE.exec(html)
  }
  // Text up to the next closing tag (consumed) or the end; lists inside rendered.
  function content(depth) {
    let out = ""
    for (;;) {
      const m = next()
      if (!m) { out += html.slice(pos); pos = html.length; return out }
      out += html.slice(pos, m.index)
      pos = m.index + m[0].length
      if (m[1] === "/") return out
      if (m[2] !== "li") out += list(m[2], m[3], depth)
    }
  }
  function list(tag, attrs, depth) {
    const items = []
    for (;;) {
      const m = next()
      if (!m) break
      pos = m.index + m[0].length
      if (m[1] === "/") break
      if (m[2] === "li") items.push({ attrs: m[3], body: content(depth + 1) })
    }
    // A sublist followed immediately by the next parent item needs no
    // extra margin. Two sublists separated in the source still need one.
    return render(tag, attrs, items, depth === 0 || html.slice(pos, pos + 5) !== "</li>", depth)
  }
  return content(0)
}

// options: { startLine, title, textColor, mutedColor, linkColor, background,
//   codeBackground, borderColor, fontSizePx, monoFamily }. Checkboxes become `task:<line>`
// links (line numbers in the whole note, from startLine).
export function previewHtml(markdown, options) {
  const o = options || {}
  const source = String(markdown === undefined || markdown === null ? "" : markdown)
  const text = htmlColor(o.textColor) || "#dddddd"
  const muted = htmlColor(o.mutedColor) || text
  const link = htmlColor(o.linkColor) || text
  const codeBg = htmlColor(o.codeBackground) || "#222222"
  const pageBg = htmlColor(o.background) || "#000000"
  const border = htmlColor(o.borderColor) || muted
  const size = px(o.fontSizePx, 14)
  const mono = quoteFamily(o.monoFamily || "monospace")
  const startLine = Math.max(0, Math.floor(Number(o.startLine) || 0))
  const gap = Math.round(size * 0.7)
  // Qt ignores margins on tables. An empty paragraph after a code box, table,
  // quote or rule keeps the gap; a 1 px one before it keeps the margin of the
  // paragraph above (Qt drops a paragraph's margin right before a table).
  const spacer = '<p style="margin-top:0;margin-bottom:0;font-size:' + Math.max(4, Math.round(gap * 0.8)) + 'px">&nbsp;</p>'
  const lead = '<p style="margin-top:0;margin-bottom:0;font-size:1px">&nbsp;</p>'

  let html = renderMarkdown(source, { title: o.title === true, resolveAttachment: function (name) { return "attachments/" + name } })

  // Checkboxes are emitted in source order. Count newlines just once even
  // when a long note contains hundreds of tasks.
  let line = startLine
  let nextBreak = source.indexOf("\n")
  html = html.replace(/<input type="checkbox" class="task" data-off="(\d+)"( checked)?> ?/g, function (whole, off, checked) {
    while (nextBreak >= 0 && nextBreak < Number(off)) {
      line++
      nextBreak = source.indexOf("\n", nextBreak + 1)
    }
    const glyph = checked ? GLYPH.taskDone : GLYPH.taskOpen
    return '<a href="task:' + line + '" style="text-decoration:none;color:' + (checked ? link : text)
      + '"><span style="font-family:' + mono + '">' + glyph + "</span></a>&nbsp;&nbsp;"
  })
  html = html.replace(/<li class="task-item done">/g, '<li style="color:' + muted + '">')
  html = html.replace(/<li class="task-item">/g, "<li>")
  html = transformLists(html, function (tag, attrs, items, gapAfter, depth) {
    const box = /^(<a href="task:[^"]*"[^>]*><span[^>]*>[^<]*<\/span><\/a>)(?:&nbsp;)*\s*/
    // Inside a native Qt list a block's background extends behind its
    // bullet, turning a 3px quote bar into a wide stripe. Give these
    // blocks the same separate marker column as checklists.
    const tableLayout = items.some(function (item) { return box.test(item.body) || /<(?:blockquote|pre|hr|table)\b/.test(item.body) })
    if (!tableLayout) {
      // Qt drops empty <li> nodes, including a bullet just made by Enter.
      const style = ' style="margin-top:0;margin-bottom:' + (gapAfter ? gap : 0) + 'px;color:' + text + '">'
      return "<" + tag + attrs + style + items.map(function (item) {
        return "<li" + item.attrs + ">" + (item.body || "&nbsp;") + "</li>"
      }).join("") + "</" + tag + ">"
    }
    // Qt draws a bullet whatever list-style-type says: a checklist becomes a
    // table, checkbox | text. Wrapped lines and nested lists (in the text
    // cell) then indent under the text.
    const start = /start="(\d+)"/.exec(attrs)
    const first = start ? Number(start[1]) : 1
    const markerWidth = tag === "ol" ? 1 + String(first + items.length - 1).length * 0.7 : 1.7
    const rows = items.map(function (item, index) {
      const m = box.exec(item.body)
      let body = m ? item.body.slice(m[0].length) : item.body
      let marker = m ? m[1] : "&bull;"
      if (tag === "ol") {
        marker = first + index + "."
        // A task keeps its number and its clickable box.
        if (m) body = body.startsWith("<p>") ? "<p>" + m[0] + body.slice(3) : item.body
      }
      // Qt lays out nested tables repeatedly. At deeper levels keep
      // the marker (including the task link) in the text flow instead.
      if (depth >= 4) return "<div" + item.attrs + ">" + marker + "&nbsp;&nbsp;" + body + "</div>"
      return '<tr><td valign="top" width="' + Math.round(size * markerWidth) + '">' + marker + "</td><td" + item.attrs + ">"
        + body + "</td></tr>"
    })
    if (depth >= 4) return '<div style="margin-left:' + (depth < 6 ? size : 0) + 'px;color:' + text + '">' + rows.join("") + "</div>" + (gapAfter ? spacer : "")
    // An auto-sized table makes Qt wrap a nested checklist to the width of
    // the parent label, sometimes only one or two characters per line.
    const table = '<table width="100%" cellspacing="0" cellpadding="1" style="color:' + text + '">' + rows.join("") + "</table>"
    return gapAfter ? lead + table + spacer : table
  })

  // Remote images are not fetched: they become links. (Attachments are
  // lifted out by splitPreview before this.)
  html = html.replace(/<img src="([^"]*)" alt="([^"]*)"[^>]*>/g, function (whole, src, alt) {
    return '<a href="' + src + '">' + (alt || "image") + "</a>"
  })

  html = html.replace(/<a href="([^"]*)"[^>]*>/g, function (whole, href) {
    if (/^task:/.test(href)) return whole
    return '<a href="' + href + '" style="color:' + link + '">'
  })

  // Code blocks: a tinted box. Inline code: the mono font on a tint.
  html = html.replace(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/g, function (whole, code) {
    // Qt strips newlines at cell edges. Keep explicit blank code lines.
    if (code.startsWith("\n")) code = "&#8203;" + code
    if (code.endsWith("\n")) code += "&#8203;"
    return lead + '<table width="100%" cellspacing="0" cellpadding="' + Math.round(size * 0.7) + '" bgcolor="' + codeBg + '"><tr><td style="white-space:pre-wrap;font-family:' + mono + ";font-size:" + Math.round(size * 0.9)
      + 'px">' + code + "</td></tr></table>" + spacer
  })
  html = html.replace(/<code>/g, '<code style="font-family:' + mono + ";font-size:" + Math.round(size * 0.9)
    + "px;background-color:" + codeBg + '">&#8202;')
  html = html.replace(/<\/code>/g, "&#8202;</code>")

  html = html.replace(/<span class="tag">/g, '<span style="color:' + link + ";background-color:" + codeBg + '">')
  html = html.replace(/<del>/g, '<s style="color:' + muted + '">').replace(/<\/del>/g, "</s>")

  // Quotes: an accent bar on the left, muted text. Qt draws a table's margin
  // inside its background. Keep a gap between quoted paragraphs, but none
  // at the edges or the bar would not line up with the text.
  html = html.replace(/<blockquote>[\s\S]*?<\/blockquote>/g, function (quote) {
    return quote.replace(/<\/p><p>/g, '</p><p style="margin-top:' + gap + 'px;margin-bottom:0">')
      .replace(/<p>/g, '<p style="margin-top:0;margin-bottom:0">')
  })
  // Qt stretches no cell background to the row height, so the bar is an
  // accent table around a page-coloured one, 3 px apart on the left.
  // Only the outer quote needs this pair of tables. Native indentation
  // inside it avoids exponential layout cost on deeply quoted text.
  const quoteStart = lead + '<table width="100%" cellspacing="0" cellpadding="0" bgcolor="' + link
    + '"><tr><td style="padding-left:3px"><table width="100%" cellspacing="0" cellpadding="0" bgcolor="' + pageBg
    + '"><tr><td style="padding-left:' + Math.round(size * 0.8) + "px;color:" + muted + '">'
  let quoteDepth = 0
  html = html.replace(/<\/?blockquote>/g, function (tag) {
    if (tag === "<blockquote>") return quoteDepth++ === 0 ? quoteStart : '<div style="margin-left:' + (quoteDepth <= 4 ? size : 0) + 'px">'
    return --quoteDepth === 0 ? "</td></tr></table></td></tr></table>" + spacer : "</div>"
  })

  // The rule: a 2 px line in the muted colour, like the web app.
  html = html.replace(/<hr>/g, lead + '<table width="100%" cellspacing="0" cellpadding="0"><tr><td style="font-size:1px" height="2" bgcolor="'
    + muted + '"></td></tr></table>' + spacer)

  html = html.replace(/<table><thead>([\s\S]*?)<\/tbody><\/table>/g, function (whole, body) {
    return lead + '<table border="1" cellspacing="0" cellpadding="' + Math.round(size * 0.4) + '" style="border-collapse:collapse;border-color:'
      + border + '"><thead>' + body + "</tbody></table>" + spacer
  })
  html = html.replace(/<th>|<th style="/g, function (m) { return m === "<th>" ? '<th align="left">' : '<th align="left" style="' })

  const heading = { 1: 1.6, 2: 1.35, 3: 1.15, 4: 1.05, 5: 1, 6: 1 }
  html = html.replace(/<h([1-6])>/g, function (whole, level) {
    return "<h" + level + ' style="font-size:' + Math.round(size * heading[level]) + "px;font-weight:700;margin-top:"
      + Math.round(size * 1.1) + "px;margin-bottom:" + Math.round(size * 0.4) + 'px">'
  })
  html = html.replace(/<p class="title">/g, '<p style="font-size:' + Math.round(size * 1.55)
    + 'px;font-weight:700;margin-top:0;margin-bottom:' + Math.round(size * 0.35) + 'px">')
  html = html.replace(/<p>/g, '<p style="margin-top:0;margin-bottom:' + gap + "px;line-height:" + Math.round(size * 1.45) + 'px">')

  // No spacers at the edges of a segment.
  if (html.indexOf(lead) === 0) html = html.slice(lead.length)
  if (html.slice(-spacer.length) === spacer) html = html.slice(0, -spacer.length)
  return '<div style="color:' + text + ";font-size:" + size + 'px">' + html + "</div>"
}
