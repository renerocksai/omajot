//! Markdown → libvaxis cells for the preview pane of `omajot tui`. Line-based like the web
//! app's renderer: headings, paragraphs (a newline is a line break), inline
//! bold/italic/code/strike/links/#tags, lists and task boxes, quotes, fenced
//! code, tables, rules and images (Kitty graphics, else a placeholder line).
//!
//! Two passes: measure (commit = false, in a tall window) for the content
//! height, then draw with the window shifted up by the scroll offset; rows
//! above and below the pane are clipped by libvaxis.
const std = @import("std");
const vaxis = @import("vaxis");
const Theme = @import("theme.zig").Theme;
const MarkdownLine = @import("model.zig").MarkdownLine;

const Style = vaxis.Style;
const Segment = vaxis.Segment;
const Window = vaxis.Window;

pub const glyph = struct {
    pub const task_open = "\u{f096}";
    pub const task_done = "\u{f14a}";
    pub const image = "\u{f03e}";
};

/// Pictures for `![alt](attachments/…)` lines, transmitted once per path.
pub const Images = struct {
    ctx: *anyopaque,
    get: *const fn (ctx: *anyopaque, path: []const u8) Picture,

    pub const Picture = union(enum) {
        image: vaxis.Image,
        /// The terminal has no Kitty graphics.
        no_graphics,
        /// Not on this computer (yet), or not a picture omajot can read.
        missing,
    };
};

/// A drawn checkbox: where it is in the pane (rows after scrolling, so the
/// ones above the pane are negative) and its line in the note, for clicks.
pub const TaskHit = struct { row: i32, col: u16, width: u16, line: usize };

const Ctx = struct {
    win: Window,
    tasks: ?*std.ArrayList(TaskHit) = null,
    arena: std.mem.Allocator,
    theme: Theme,
    commit: bool,
    row: u16 = 0,
    images: ?Images,
    scroll: u16,

    fn usedRows(res: Window.PrintResult) u16 {
        // vaxis has already advanced past a line filling the last column.
        // An empty item still needs its own row for the bullet.
        return res.row +| @as(u16, @intFromBool(res.col > 0 or res.row == 0));
    }

    /// Print segments at `indent`, word-wrapped; advances the row.
    fn line(self: *Ctx, segs: []const Segment, indent: u16) void {
        const child = self.win.child(.{ .x_off = indent, .y_off = self.row });
        // vaxis adds the entire word's width to the current column in u16.
        // Very long pastes (e.g. data URIs) must wrap one grapheme at a time.
        const long = for (segs) |s| {
            if (s.text.len > std.math.maxInt(u16) - child.width) break true;
        } else false;
        self.row +|= usedRows(child.print(segs, .{ .wrap = if (long) .grapheme else .word, .commit = self.commit }));
    }

    // Measure only as far as the right edge. A heading or table cell can
    // be longer than the u16 width returned by gwidth.
    fn visibleWidth(self: *Ctx, segs: []const Segment) u16 {
        return self.win.print(segs, .{ .wrap = .none, .commit = false }).col;
    }

    // A vaxis cell stores a single grapheme's width in a byte. A long run
    // of joined emoji can exceed that on terminals counting each codepoint.
    // Replace only the unrepresentable glyph in the displayed text.
    fn cellText(self: *Ctx, raw: []const u8) ![]const u8 {
        if (raw.len <= 255 or self.win.screen.width_method == .unicode) return raw;
        var iter = vaxis.unicode.graphemeIterator(raw);
        var out: std.ArrayList(u8) = .empty;
        var start: usize = 0;
        while (iter.next()) |g| {
            if (g.len <= 255 or (g.len <= 65535 and self.win.gwidth(g.bytes(raw)) <= 255)) continue;
            try out.appendSlice(self.arena, raw[start..g.start]);
            try out.appendSlice(self.arena, "�");
            start = g.start + g.len;
        }
        if (start == 0) return raw;
        try out.appendSlice(self.arena, raw[start..]);
        return out.items;
    }

    fn segments(self: *Ctx, text: []const u8, style: Style) ![]Segment {
        const segs = try inlineSegments(self.arena, text, style, self.theme);
        for (segs) |*s| s.text = try self.cellText(s.text);
        return segs;
    }

    fn marker(self: *Ctx, col: u16, text: []const u8, fg: [3]u8) u16 {
        if (self.commit) {
            const child = self.win.child(.{ .x_off = col, .y_off = self.row });
            _ = child.print(&.{.{ .text = text, .style = .{ .fg = self.theme.c(fg) } }}, .{ .wrap = .none });
        }
        return col + self.win.gwidth(text) + 1;
    }

    fn codeLine(self: *Ctx, raw: []const u8, label: bool) !void {
        const t = self.theme;
        const code = if (std.mem.findScalar(u8, raw, '\t') == null) raw else try std.mem.replaceOwned(u8, self.arena, raw, "\t", "    ");
        const segment: Segment = .{ .text = try self.cellText(code), .style = .{ .fg = t.c(if (label) t.muted else t.fg), .bg = t.c(t.bg_code), .italic = label } };
        const child = self.win.child(.{ .x_off = 2, .y_off = self.row });
        const count = usedRows(child.print(&.{segment}, .{ .wrap = .grapheme, .commit = false }));
        if (self.commit) {
            for (self.row..self.row +| count) |r| {
                for (0..self.win.width) |col| self.win.writeCell(@intCast(col), @intCast(r), .{ .style = .{ .bg = t.c(t.bg_code) } });
            }
            _ = child.print(&.{segment}, .{ .wrap = .grapheme });
        }
        self.row +|= count;
    }

    fn heading(self: *Ctx, level: usize, title: []const u8) !void {
        const t = self.theme;
        const fg = if (level == 1) t.accent else if (level == 2) t.fg else t.muted;
        const segs = try self.segments(title, .{ .bold = true, .fg = t.c(fg) });
        self.line(segs, 0);
        if (level != 1) return;
        if (self.commit) {
            for (0..self.visibleWidth(segs)) |col|
                self.win.writeCell(@intCast(col), self.row, .{ .char = .{ .grapheme = "━", .width = 1 }, .style = .{ .fg = t.c(t.border) } });
        }
        self.row +|= 1;
    }
};

fn setextLevel(line: MarkdownLine) ?usize {
    const s = std.mem.trimEnd(u8, line.text, " \t");
    if (s.len == 0 or (s[0] != '=' and s[0] != '-')) return null;
    // Typing "- " on the line under a title starts a bullet.
    if (s.len == 1 and s[0] == '-' and line.text.len > 1) return null;
    if (std.mem.trimStart(u8, s, s[0..1]).len > 0) return null;
    return if (s[0] == '=') 1 else 2;
}

fn isRule(s: []const u8) bool {
    if (s.len < 3 or std.mem.findScalar(u8, "-*_", s[0]) == null) return false;
    var count: usize = 0;
    for (s) |c| {
        if (c == s[0]) count += 1 else if (c != ' ' and c != '\t') return false;
    }
    return count >= 3;
}

fn isWordByte(b: u8) bool {
    return std.ascii.isAlphanumeric(b) or b >= 0x80;
}

// Backtick runs must match exactly. Shorter or longer runs inside are literal.
fn codeEnd(s: []const u8, ticks: usize) ?usize {
    var i = ticks;
    while (std.mem.findScalarPos(u8, s, i, '`')) |j| {
        i = j + 1;
        while (i < s.len and s[i] == '`') i += 1;
        if (i - j == ticks) return j;
    }
    return null;
}

const Link = struct { label: []const u8, uri: []const u8, end: usize };

fn parseLink(s: []const u8) ?Link {
    // A linked image may nest once. Stop at other opening brackets so
    // unmatched runs such as "[[[" don't keep scanning to the end.
    const close = if (std.mem.startsWith(u8, s, "[![")) blk: {
        const inner = std.mem.findAnyPos(u8, s, 3, "[]") orelse return null;
        const img = linkTarget(s[2..], inner - 2) orelse return null;
        break :blk 2 + img.end;
    } else std.mem.findAnyPos(u8, s, 1, "[]") orelse return null;
    return linkTarget(s, close);
}

fn linkTarget(s: []const u8, close: usize) ?Link {
    if (close + 1 >= s.len or s[close] != ']' or s[close + 1] != '(') return null;
    var depth: usize = 0;
    var quoted = false;
    for (s[close + 2 ..], close + 2..) |c, i| {
        if (c == '"') quoted = !quoted;
        if (quoted) continue;
        if (c == '(') {
            if (depth != 0) return null; // one balanced pair, as in the web preview
            depth += 1;
        }
        if (c != ')') continue;
        if (depth > 0) {
            depth -= 1;
            continue;
        }
        var uri = std.mem.trim(u8, s[close + 2 .. i], " \t");
        if (std.mem.find(u8, uri, " \"")) |title| uri = std.mem.trimEnd(u8, uri[0..title], " \t");
        if (uri.len >= 2 and uri[0] == '<' and uri[uri.len - 1] == '>') uri = uri[1 .. uri.len - 1];
        if (uri.len == 0) return null;
        return .{ .label = s[1..close], .uri = uri, .end = i + 1 };
    }
    return null;
}

// An unmatched marker (or e.g. 2 * 3 and snake_case) is ordinary text.
fn closingMark(text: []const u8, open: usize, n: usize, misses: *[5]usize) ?usize {
    if (open + n >= text.len or std.ascii.isWhitespace(text[open + n])) return null;
    const marker = text[open];
    if (open > 0 and isWordByte(text[open - 1]) and (marker == '_' or n == 1)) return null;
    // Remember a failed search for each of *, **, _, __ and ~~ so a
    // pasted series of unclosed markers never rescans the same suffix.
    const slot = if (marker == '*') n - 1 else if (marker == '_') n + 1 else 4;
    if (misses[slot] >= text.len) return null;
    var i = open + n;
    while (i + n <= text.len) : (i += 1) {
        if (text[i] == '\\') {
            i += 1;
            continue;
        }
        if (text[i] == '`') {
            const ticks = text.len - i - std.mem.trimStart(u8, text[i..], "`").len;
            if (codeEnd(text[i..], ticks)) |end| {
                i += end + ticks - 1;
                continue;
            }
        }
        if (text[i] == '[') {
            if (parseLink(text[i..])) |link| {
                i += link.end - 1;
                continue;
            }
        }
        if (text[i] != marker) continue;
        const from = i;
        while (i + 1 < text.len and text[i + 1] == marker) i += 1;
        const run = i + 1 - from;
        if (from == open + n or run < n or (run == 2 and n == 1) or std.ascii.isWhitespace(text[from - 1])) continue;
        if (marker == '_' and i + 1 < text.len and isWordByte(text[i + 1])) continue;
        // The outer delimiter closes last in ***combined emphasis***.
        return i + 1 - n;
    }
    misses[slot] = text.len;
    return null;
}

/// Inline markup of one line → styled segments (slices into `text`).
pub fn inlineSegments(arena: std.mem.Allocator, text: []const u8, base: Style, theme: Theme) std.mem.Allocator.Error![]Segment {
    var out: std.ArrayList(Segment) = .empty;
    var bold: ?usize = null;
    var italic: ?usize = null;
    var strike: ?usize = null;
    var misses: [5]usize = @splat(0);
    var start: usize = 0;
    var i: usize = 0;
    const cur = struct {
        fn style(b: Style, bo: ?usize, it: ?usize, sk: ?usize) Style {
            var s = b;
            s.bold = s.bold or bo != null;
            s.italic = s.italic or it != null;
            s.strikethrough = s.strikethrough or sk != null;
            return s;
        }
    };
    while (i < text.len) {
        const rest = text[i..];
        const flush = struct {
            fn f(list: *std.ArrayList(Segment), a: std.mem.Allocator, t: []const u8, s: Style) !void {
                if (t.len > 0) try list.append(a, .{ .text = t, .style = s });
            }
        }.f;
        if (rest[0] == '\\' and rest.len > 1 and std.ascii.isPunctuation(rest[1])) {
            try flush(&out, arena, text[start..i], cur.style(base, bold, italic, strike));
            try flush(&out, arena, rest[1..2], cur.style(base, bold, italic, strike));
            i += 2;
            start = i;
            continue;
        }
        if (rest[0] == '*' or rest[0] == '_' or std.mem.startsWith(u8, rest, "~~")) {
            const n: usize = if (rest.len > 1 and rest[1] == rest[0] and italic != i) 2 else 1;
            const end = if (rest[0] == '~') &strike else if (n == 2) &bold else &italic;
            const limit = @min(bold orelse text.len, italic orelse text.len, strike orelse text.len);
            const close = if (end.* == null) closingMark(text[0..limit], i, n, &misses) else null;
            if (end.* != i and close == null) {
                i += n;
                continue;
            }
            try flush(&out, arena, text[start..i], cur.style(base, bold, italic, strike));
            end.* = close;
            i += n;
            start = i;
            continue;
        }
        if (rest[0] == '`') {
            const ticks = rest.len - std.mem.trimStart(u8, rest, "`").len;
            if (codeEnd(rest, ticks)) |end| {
                try flush(&out, arena, text[start..i], cur.style(base, bold, italic, strike));
                var s = base;
                s.fg = theme.c(theme.accent);
                s.bg = theme.c(theme.bg_code);
                var code = rest[ticks..end];
                if (code.len > 2 and code[0] == ' ' and code[code.len - 1] == ' ' and std.mem.trim(u8, code, " ").len > 0)
                    code = code[1 .. code.len - 1];
                try out.append(arena, .{ .text = code, .style = s });
                i += end + ticks;
                start = i;
                continue;
            }
            i += ticks;
            continue;
        }
        const picture = std.mem.startsWith(u8, rest, "![");
        if (rest[0] == '[' or picture) link: {
            const ref = parseLink(rest[@intFromBool(picture)..]) orelse break :link;
            try flush(&out, arena, text[start..i], cur.style(base, bold, italic, strike));
            var s = cur.style(base, bold, italic, strike);
            s.fg = theme.c(theme.accent);
            s.ul_style = .single;
            if (ref.label.len == 0) {
                try out.append(arena, .{ .text = if (picture) "image" else ref.uri, .style = s, .link = .{ .uri = ref.uri } });
            } else {
                const linked = try inlineSegments(arena, ref.label, s, theme);
                for (linked) |*segment| segment.link.uri = ref.uri;
                try out.appendSlice(arena, linked);
            }
            i += ref.end + @as(usize, @intFromBool(picture));
            start = i;
            continue;
        }
        // Bare URLs at a word start, and <url> autolinks.
        const angle = rest[0] == '<';
        const url_at = if (angle) rest[1..] else rest;
        if ((std.mem.startsWith(u8, url_at, "https://") or std.mem.startsWith(u8, url_at, "http://")) and
            (angle or i == 0 or text[i - 1] == ' ' or text[i - 1] == '(' or text[i - 1] == '\t'))
        url: {
            const from = i + @intFromBool(angle);
            var end = from;
            while (end < text.len and text[end] != ' ' and text[end] != '\t' and text[end] != '<' and text[end] != '>') end += 1;
            if (angle) {
                if (end >= text.len or text[end] != '>') break :url;
            } else {
                // Only balanced parentheses belong to a URL in parentheses.
                const open = std.mem.countScalar(u8, text[from..end], '(');
                var close = std.mem.countScalar(u8, text[from..end], ')');
                while (end > from) : (end -= 1) {
                    const c = text[end - 1];
                    if (std.mem.findScalar(u8, ".,;:!?'\"", c) != null) continue;
                    if (c == ')' and close > open) {
                        close -= 1;
                        continue;
                    }
                    break;
                }
            }
            if (end - from <= "https://".len) break :url;
            try flush(&out, arena, text[start..i], cur.style(base, bold, italic, strike));
            var s = cur.style(base, bold, italic, strike);
            s.fg = theme.c(theme.accent);
            s.ul_style = .single;
            try out.append(arena, .{ .text = text[from..end], .style = s, .link = .{ .uri = text[from..end] } });
            i = end + @intFromBool(angle);
            start = i;
            continue;
        }
        if (rest[0] == '#' and (i == 0 or std.ascii.isWhitespace(text[i - 1]) or text[i - 1] == '(')) tag: {
            var j = i + 1;
            var letter = false;
            while (j < text.len and (isWordByte(text[j]) or text[j] == '-' or text[j] == '_' or text[j] == '/')) : (j += 1)
                letter = letter or std.ascii.isAlphabetic(text[j]) or text[j] >= 0x80 or text[j] == '_';
            if (!letter) break :tag;
            try flush(&out, arena, text[start..i], cur.style(base, bold, italic, strike));
            var s = base;
            s.fg = theme.c(theme.accent);
            s.bg = theme.c(theme.bg_code);
            try out.append(arena, .{ .text = text[i..j], .style = s });
            i = j;
            start = i;
            continue;
        }
        i += 1;
    }
    if (start < text.len) try out.append(arena, .{ .text = text[start..], .style = cur.style(base, bold, italic, strike) });
    return out.items;
}

fn cells(line: []const u8) []const u8 {
    var t = std.mem.trimEnd(u8, MarkdownLine.parse(line).text, " \t");
    if (t.len > 0 and t[0] == '|') t = t[1..];
    if (std.mem.endsWith(u8, t, "|") and !std.mem.endsWith(u8, t, "\\|")) t = t[0 .. t.len - 1];
    return t;
}

fn nextCell(rest: *?[]const u8) ?[]const u8 {
    const row = rest.* orelse return null;
    var i: usize = 0;
    while (i < row.len) : (i += 1) {
        if (row[i] == '\\' and i + 1 < row.len) {
            i += 1;
        } else if (row[i] == '|') {
            rest.* = row[i + 1 ..];
            return std.mem.trim(u8, row[0..i], " \t");
        }
    }
    rest.* = null;
    return std.mem.trim(u8, row, " \t");
}

fn startsTable(header: []const u8, separator: []const u8) bool {
    if (std.mem.findScalar(u8, header, '|') == null or MarkdownLine.parse(header).quotes != MarkdownLine.parse(separator).quotes) return false;
    var head: ?[]const u8 = cells(header);
    var sep: ?[]const u8 = cells(separator);
    while (nextCell(&sep)) |part| {
        if (nextCell(&head) == null) return false;
        var dashes = part;
        if (std.mem.startsWith(u8, dashes, ":")) dashes = dashes[1..];
        if (std.mem.endsWith(u8, dashes, ":")) dashes = dashes[0 .. dashes.len - 1];
        if (dashes.len == 0 or std.mem.trimStart(u8, dashes, "-").len != 0) return false;
    }
    return head == null;
}

fn table(ctx: *Ctx, rows: []const []const u8) !void {
    const t = ctx.theme;
    var widths: [16]u16 = @splat(0);
    var alignment: [16]enum { left, center, right } = @splat(.left);
    var ncols: usize = 0;
    var sep: ?[]const u8 = cells(rows[1]);
    while (nextCell(&sep)) |part| {
        if (ncols == alignment.len) break;
        if (std.mem.endsWith(u8, part, ":")) alignment[ncols] = if (part[0] == ':') .center else .right;
        ncols += 1;
    }
    // Cells carry inline markup: width = the rendered segments, not the source.
    const Cell = struct { segs: []Segment, width: u16 };
    var parsed: std.ArrayList([]const Cell) = .empty;
    for (rows, 0..) |r, index| {
        if (index == 1) continue; // only the separator, never data containing dashes
        var cs: std.ArrayList(Cell) = .empty;
        var rest: ?[]const u8 = cells(r);
        while (nextCell(&rest)) |c| {
            if (cs.items.len == ncols) break;
            const segs = try ctx.segments(c, .{ .fg = t.c(t.fg), .bold = index == 0 });
            const w = ctx.visibleWidth(segs);
            widths[cs.items.len] = @max(widths[cs.items.len], w);
            try cs.append(ctx.arena, .{ .segs = segs, .width = w });
        }
        try parsed.append(ctx.arena, cs.items);
    }
    const border: Style = .{ .fg = t.c(t.border) };
    for (parsed.items, 0..) |cs, ri| {
        var segs: std.ArrayList(Segment) = .empty;
        try segs.append(ctx.arena, .{ .text = "│ ", .style = border });
        for (0..ncols) |ci| {
            const cell: Cell = if (ci < cs.len) cs[ci] else .{ .segs = &.{}, .width = 0 };
            const gap = widths[ci] - cell.width;
            const left = switch (alignment[ci]) {
                .left => 0,
                .center => gap / 2,
                .right => gap,
            };
            if (left > 0) try segs.append(ctx.arena, .{ .text = try spaces(ctx.arena, left) });
            try segs.appendSlice(ctx.arena, cell.segs);
            if (gap > left) try segs.append(ctx.arena, .{ .text = try spaces(ctx.arena, gap - left) });
            try segs.append(ctx.arena, .{ .text = " │ ", .style = border });
        }
        const child = ctx.win.child(.{ .y_off = ctx.row });
        _ = child.print(segs.items, .{ .wrap = .none, .commit = ctx.commit });
        ctx.row +|= 1;
        if (ri == 0) {
            var rule: std.ArrayList(u8) = .empty;
            try rule.appendSlice(ctx.arena, "├");
            for (0..ncols) |ci| {
                for (0..@as(usize, widths[ci]) + 2) |_| try rule.appendSlice(ctx.arena, "─");
                try rule.appendSlice(ctx.arena, if (ci + 1 == ncols) "┤" else "┼");
            }
            const rc = ctx.win.child(.{ .y_off = ctx.row });
            _ = rc.print(&.{.{ .text = rule.items, .style = border }}, .{ .wrap = .none, .commit = ctx.commit });
            ctx.row +|= 1;
        }
    }
}

fn spaces(arena: std.mem.Allocator, n: u16) ![]const u8 {
    const buf = try arena.alloc(u8, n);
    @memset(buf, ' ');
    return buf;
}

pub const rows_for_image: u16 = 12;

fn image(ctx: *Ctx, alt: []const u8, path: []const u8) !void {
    const picture: Images.Picture = if (ctx.images) |imgs| imgs.get(imgs.ctx, path) else .no_graphics;
    switch (picture) {
        .image => |img| {
            // Only draw a picture that fits the pane completely: a Kitty image
            // cut at an edge needs pixel clipping.
            if (ctx.commit and ctx.row >= ctx.scroll and ctx.win.height -| ctx.row >= rows_for_image) {
                const area = ctx.win.child(.{ .y_off = ctx.row, .width = @min(ctx.win.width, 64), .height = rows_for_image });
                img.draw(area, .{ .scale = .contain }) catch {};
            }
            ctx.row +|= rows_for_image;
        },
        .no_graphics, .missing => {
            const s: Style = .{ .fg = ctx.theme.c(ctx.theme.muted), .italic = true };
            ctx.line(&.{
                .{ .text = glyph.image ++ "  ", .style = s },
                .{ .text = if (alt.len > 0) try ctx.cellText(alt) else "picture", .style = s },
                .{ .text = if (picture == .missing) "  (not on this computer yet)" else "  (this terminal shows no pictures)", .style = .{ .fg = ctx.theme.c(ctx.theme.border), .italic = true } },
            }, 0);
        },
    }
}

/// Draws (commit) or measures `text`; returns the content height in rows.
/// With `tasks`, a drawing pass records where each checkbox went.
pub fn render(win: Window, arena: std.mem.Allocator, text: []const u8, theme: Theme, scroll: u16, commit: bool, images: ?Images, tasks: ?*std.ArrayList(TaskHit)) !u16 {
    var content = win;
    if (commit) {
        content.y_off = win.y_off - @as(i17, scroll);
        content.parent_y_off = @min(win.parent_y_off - @as(i17, scroll), 0);
        content.height = win.height +| scroll;
    } else content.height = 60000;
    var ctx: Ctx = .{ .win = content, .arena = arena, .theme = theme, .commit = commit, .images = images, .scroll = scroll, .tasks = if (commit) tasks else null };
    const t = theme;
    var lines: std.ArrayList([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, text, '\n');
    while (it.next()) |l| try lines.append(arena, std.mem.trimEnd(u8, l, "\r"));

    var i: usize = 0;
    var blank = false;
    // Number each ordered list from its first marker. A nested list does
    // not reset the parent's sequence.
    var next_number: [MarkdownLine.max_indent + 1]?u32 = @splat(null);
    var continuation: ?u16 = null;
    var previous_quotes: usize = 0;
    while (i < lines.items.len) : (i += 1) {
        const raw = lines.items[i];
        const line = MarkdownLine.parse(raw);
        const l = line.text;
        const indent = line.indent;
        if (l.len == 0 and line.quotes == 0) {
            blank = true;
            continue;
        }
        if (blank and ctx.row > 0) ctx.row +|= 1;
        if (ctx.row >= content.height) break;
        if (line.quotes != previous_quotes) @memset(&next_number, null);
        const previous_body = if (!blank and previous_quotes == line.quotes) continuation else null;
        continuation = null;
        previous_quotes = line.quotes;
        @memset(next_number[indent + 1 ..], null);
        const item = line.listItem();
        const previous_number = if (!blank) next_number[indent] else null;
        next_number[indent] = null;
        blank = false;

        const quote_cols = @as(u16, @min(6, line.quotes)) * 2;
        ctx.win = if (quote_cols > 0) content.child(.{ .x_off = quote_cols }) else content;
        const first_row = ctx.row;
        defer if (commit and quote_cols > 0) {
            for (first_row..ctx.row) |r| {
                var x: u16 = 0;
                while (x < quote_cols) : (x += 2)
                    content.writeCell(x, @intCast(r), .{ .char = .{ .grapheme = "▌", .width = 1 }, .style = .{ .fg = t.c(t.accent) } });
            }
        };
        if (l.len == 0) {
            ctx.row +|= 1;
            continue;
        }
        if (line.fence()) |fence| {
            if (fence.lang.len > 0) try ctx.codeLine(fence.lang, true);
            i += 1;
            while (i < lines.items.len) : (i += 1) {
                var code = lines.items[i];
                const inside = MarkdownLine.parse(code);
                if (fence.closes(inside)) break;
                if (inside.quotes < fence.quotes) {
                    i -= 1; // the quote ended before a closing fence
                    break;
                }
                for (0..fence.quotes) |_| {
                    code = code[std.mem.findScalar(u8, code, '>').? + 1 ..];
                    if (code.len > 0 and code[0] == ' ') code = code[1..];
                }
                try ctx.codeLine(code, false);
            }
            continue;
        }
        if (l[0] == '#') { // heading
            var level: usize = 0;
            while (level < l.len and l[level] == '#') level += 1;
            if (level <= 6 and (level == l.len or l[level] == ' ' or l[level] == '\t')) {
                var title = std.mem.trimEnd(u8, l[level..], " \t");
                const cut = std.mem.trimEnd(u8, title, "#");
                if (cut.len > 0 and std.ascii.isWhitespace(cut[cut.len - 1])) title = cut;
                try ctx.heading(level, std.mem.trim(u8, title, " \t"));
                continue;
            }
        }
        if (isRule(l)) {
            if (ctx.commit) for (0..ctx.win.width) |col| ctx.win.writeCell(@intCast(col), ctx.row, .{ .char = .{ .grapheme = "─", .width = 1 }, .style = .{ .fg = t.c(t.border) } });
            ctx.row += 1;
            continue;
        }
        if (item == null and i + 1 < lines.items.len and startsTable(raw, lines.items[i + 1])) {
            var end = i + 2;
            while (end < lines.items.len) : (end += 1) {
                const row = MarkdownLine.parse(lines.items[end]);
                if (row.quotes != line.quotes or std.mem.findScalar(u8, row.text, '|') == null or row.listItem() != null or row.fence() != null) break;
            }
            try table(&ctx, lines.items[i..end]);
            i = end - 1;
            continue;
        }
        if (item == null and i + 1 < lines.items.len) {
            const next = MarkdownLine.parse(lines.items[i + 1]);
            if (next.quotes == line.quotes) {
                if (setextLevel(next)) |level| {
                    try ctx.heading(level, l);
                    i += 1;
                    continue;
                }
            }
        }
        if (std.mem.startsWith(u8, l, "![")) img: {
            const ref = parseLink(l[1..]) orelse break :img;
            // A standalone attachment may occupy a block. Inline images
            // and remote images keep their alt text, link and surrounding prose.
            if (!std.mem.startsWith(u8, ref.uri, "attachments/") or std.mem.trim(u8, l[1 + ref.end ..], " \t").len != 0) break :img;
            try image(&ctx, ref.label, ref.uri);
            continue;
        }
        if (item) |li| {
            var x = indent;
            if (li.number) |first| {
                const ordinal = previous_number orelse first;
                next_number[indent] = ordinal + 1;
                x = ctx.marker(x, try std.fmt.allocPrint(arena, "{d}.", .{ordinal}), t.muted);
            }
            var base: Style = .{ .fg = t.c(t.fg) };
            if (li.task) |at| {
                const done = l[at] != ' ';
                const box = if (done) glyph.task_done else glyph.task_open;
                if (ctx.tasks) |list| try list.append(arena, .{
                    .row = @as(i32, ctx.row) - scroll,
                    .col = quote_cols + x,
                    .width = ctx.win.gwidth(box),
                    .line = i,
                });
                x = ctx.marker(x, box, if (done) t.accent else t.muted);
                if (done) base = .{ .fg = t.c(t.muted), .strikethrough = true };
            } else if (li.number == null) {
                x = ctx.marker(x, "•", t.muted);
            }
            const segs = try ctx.segments(li.body, base);
            ctx.line(segs, x);
            if (li.body.len > 0) continuation = x;
            continue;
        }
        const base: Style = if (quote_cols > 0) .{ .fg = t.c(t.muted), .italic = true } else .{ .fg = t.c(t.fg), .bold = ctx.row == 0 };
        const segs = try ctx.segments(l, base);
        // An unmarked continuation stays under the item's text, until a
        // blank line or a new block closes the list.
        continuation = previous_body;
        if (previous_body != null) next_number[indent] = previous_number;
        ctx.line(segs, @max(indent, previous_body orelse 0));
    }
    return ctx.row;
}

test "inline segments: bare URLs and <url> are links" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const segs = try inlineSegments(arena.allocator(), "see https://a.example/x_y_z. and (https://b.example/p) <https://c.example/q> (https://w.example/A_(b)).", .{}, .{});
    var links: std.ArrayList([]const u8) = .empty;
    for (segs) |sg| if (sg.link.uri.len > 0) try links.append(arena.allocator(), sg.link.uri);
    try std.testing.expectEqual(@as(usize, 4), links.items.len);
    try std.testing.expectEqualStrings("https://a.example/x_y_z", links.items[0]);
    try std.testing.expectEqualStrings("https://b.example/p", links.items[1]);
    try std.testing.expectEqualStrings("https://c.example/q", links.items[2]);
    try std.testing.expectEqualStrings("https://w.example/A_(b)", links.items[3]);
    // No italics from the underscores inside a URL.
    for (segs) |sg| try std.testing.expect(!sg.style.italic);
}

test "inline segments" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const segs = try inlineSegments(arena.allocator(), "a **b** `c` [d](https://e) #tag Grüße 🎉", .{}, .{});
    var bold = false;
    var link = false;
    var tag = false;
    for (segs) |s| {
        if (s.style.bold and std.mem.eql(u8, s.text, "b")) bold = true;
        if (std.mem.eql(u8, s.link.uri, "https://e")) link = true;
        if (std.mem.eql(u8, s.text, "#tag")) tag = true;
    }
    try std.testing.expect(bold and link and tag);
}

test "inline segments preserve literal punctuation, code and link labels" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const segs = try inlineSegments(arena,
        \\2 * 3 = 6, snake_case, \*literal\*, `` a ` b ``, [`x` and **y**](https://a/b_(c) "title"), **open
    , .{}, .{});
    var shown: std.ArrayList(u8) = .empty;
    var linked: std.ArrayList(u8) = .empty;
    for (segs) |s| {
        try shown.appendSlice(arena, s.text);
        if (s.link.uri.len > 0) {
            try std.testing.expectEqualStrings("https://a/b_(c)", s.link.uri);
            try linked.appendSlice(arena, s.text);
        }
    }
    try std.testing.expectEqualStrings("2 * 3 = 6, snake_case, *literal*, a ` b, x and y, **open", shown.items);
    try std.testing.expectEqualStrings("x and y", linked.items);
    const picture = try inlineSegments(arena, "[![plot](p.png)](https://example.test/full)", .{}, .{});
    try std.testing.expectEqual(@as(usize, 1), picture.len);
    try std.testing.expectEqualStrings("plot", picture[0].text);
    try std.testing.expectEqualStrings("https://example.test/full", picture[0].link.uri);
    const emphasis = try inlineSegments(arena, "***both*** and *a **b** c* end", .{}, .{});
    shown.clearRetainingCapacity();
    for (emphasis) |s| {
        try shown.appendSlice(arena, s.text);
        if (std.mem.eql(u8, s.text, "both") or std.mem.eql(u8, s.text, "b")) try std.testing.expect(s.style.italic and s.style.bold);
    }
    try std.testing.expectEqualStrings("both and a b c end", shown.items);
    try std.testing.expect(!emphasis[emphasis.len - 1].style.italic);
}

fn testWindow(screen: *vaxis.Screen) Window {
    return .{ .x_off = 0, .y_off = 0, .parent_x_off = 0, .parent_y_off = 0, .width = screen.width, .height = screen.height, .screen = screen };
}

/// Columns of the cells in `row` that hold `g`.
fn columnsOf(arena: std.mem.Allocator, screen: *vaxis.Screen, row: u16, g: []const u8) ![]u16 {
    var out: std.ArrayList(u16) = .empty;
    var col: u16 = 0;
    while (col < screen.width) : (col += 1) {
        const cell = screen.readCell(col, row) orelse continue;
        if (std.mem.eql(u8, cell.char.grapheme, g)) try out.append(arena, col);
    }
    return out.items;
}

test "render: widths, wrapping, table columns line up" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 30, .cols = 40, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const win = testWindow(&screen);
    const text =
        \\# Grüße aus Lisboa
        \\
        \\one two three four five six seven eight nine ten eleven twelve
        \\
        \\| Day | Plan |
        \\|-----|------|
        \\| Thu | **Alfama** |
        \\| Fri | 日本語 und Straße |
        \\
        \\- [x] done
        \\- [ ] open
    ;
    const measured = try render(win, arena, text, .{}, 0, false, null, null);
    var tasks: std.ArrayList(TaskHit) = .empty;
    const drawn = try render(win, arena, text, .{}, 0, true, null, &tasks);
    try std.testing.expectEqual(measured, drawn);
    // Both checkboxes are recorded for clicks: pane rows and note lines.
    try std.testing.expectEqual(@as(usize, 2), tasks.items.len);
    try std.testing.expectEqual(TaskHit{ .row = 11, .col = 0, .width = 1, .line = 9 }, tasks.items[0]);
    try std.testing.expectEqual(@as(usize, 10), tasks.items[1].line);
    // Title, underline, blank, paragraph (2 rows at 40 columns), blank,
    // table (header, rule, 2 rows), blank, 2 tasks.
    try std.testing.expectEqual(@as(u16, 13), drawn);
    // Table: the borders of every row sit in the same columns, although
    // cells hold bold text, umlauts and wide CJK characters.
    const header = try columnsOf(arena, &screen, 6, "│");
    try std.testing.expectEqual(@as(usize, 3), header.len);
    for ([_]u16{ 8, 9 }) |row| try std.testing.expectEqualSlices(u16, header, try columnsOf(arena, &screen, row, "│"));
    // The rule's crossings match the borders too.
    try std.testing.expectEqualSlices(u16, header[1..2], try columnsOf(arena, &screen, 7, "┼"));
    // The heading underline is as wide as the heading (16 columns).
    try std.testing.expectEqual(@as(usize, 16), (try columnsOf(arena, &screen, 1, "━")).len);
}

test "render: scrolled drawing clips above the pane" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 5, .cols = 20, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const win = testWindow(&screen);
    const text = "a\nb\nc\nd\ne\nf\ng\nh";
    try std.testing.expectEqual(@as(u16, 8), try render(win, arena, text, .{}, 0, false, null, null));
    _ = try render(win, arena, text, .{}, 3, true, null, null);
    try std.testing.expectEqualStrings("d", screen.readCell(0, 0).?.char.grapheme);
    try std.testing.expectEqualStrings("h", screen.readCell(0, 4).?.char.grapheme);
}

test "render: bullets filling a row stay tight and intentional gaps survive" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 12, .cols = 10, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const win = testWindow(&screen);
    const text = "- 12345678\n- b\n- \n\t \n- [ ] c\n- [x] d\n";
    try std.testing.expectEqual(@as(u16, 6), try render(win, arena, text, .{}, 0, false, null, null));
    var tasks: std.ArrayList(TaskHit) = .empty;
    try std.testing.expectEqual(@as(u16, 6), try render(win, arena, text, .{}, 0, true, null, &tasks));
    for (0..3) |r| try std.testing.expectEqualStrings("•", screen.readCell(0, @intCast(r)).?.char.grapheme);
    try std.testing.expectEqual(@as(usize, 2), tasks.items.len);
    try std.testing.expectEqual(@as(i32, 4), tasks.items[0].row);
    try std.testing.expectEqual(@as(i32, 5), tasks.items[1].row);
}

test "render: list links, quotes, numbered tasks and fenced literals have distinct click targets" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 20, .cols = 48, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const win = testWindow(&screen);
    const text = "- [x](https://e.test)\n- [ ]suffix\n~~~~\n~~~\n- [ ] example\n~~~~\n> - [x] quoted\n3) [ ] todo\n1) again\n\n1) first";
    var tasks: std.ArrayList(TaskHit) = .empty;
    _ = try render(win, arena, text, .{}, 0, true, null, &tasks);
    try std.testing.expectEqualStrings("https://e.test", screen.readCell(2, 0).?.link.uri);
    try std.testing.expectEqual(@as(usize, 2), tasks.items.len);
    try std.testing.expectEqual(TaskHit{ .line = 6, .row = 4, .col = 2, .width = 1 }, tasks.items[0]);
    try std.testing.expectEqual(TaskHit{ .line = 7, .row = 5, .col = 3, .width = 1 }, tasks.items[1]);
    try std.testing.expectEqualStrings("3", screen.readCell(0, 5).?.char.grapheme);
    try std.testing.expectEqualStrings(glyph.task_open, screen.readCell(3, 5).?.char.grapheme);
    try std.testing.expectEqualStrings("4", screen.readCell(0, 6).?.char.grapheme);
    try std.testing.expectEqualStrings("1", screen.readCell(0, 8).?.char.grapheme);
}

test "render: real tables, escaped pipes, rules and quoted tables" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 12, .cols = 40, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const text = "| plain text\n* * *\nA | Amount\n---|---:\nx\\|y | 2\n- [ ] note | body\n> | A | B |\n> | - | - |\n> | - | - |";
    try std.testing.expectEqual(@as(u16, 9), try render(testWindow(&screen), arena, text, .{}, 0, true, null, null));
    try std.testing.expectEqualStrings("|", screen.readCell(0, 0).?.char.grapheme);
    try std.testing.expectEqualStrings("─", screen.readCell(0, 1).?.char.grapheme);
    try std.testing.expectEqualStrings("|", screen.readCell(3, 4).?.char.grapheme);
    try std.testing.expectEqualStrings("2", screen.readCell(13, 4).?.char.grapheme);
    try std.testing.expectEqualStrings(glyph.task_open, screen.readCell(0, 5).?.char.grapheme);
    try std.testing.expectEqualStrings("│", screen.readCell(2, 8).?.char.grapheme);
    try std.testing.expectEqualStrings("-", screen.readCell(4, 8).?.char.grapheme);
}

test "render: title then empty bullet, setext headings and inline images" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 12, .cols = 40, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const text = "Title\n- \n\n# **Hi** ###\nSub\n---\n![alt](https://img.test) caption";
    try std.testing.expectEqual(@as(u16, 7), try render(testWindow(&screen), arena, text, .{}, 0, true, null, null));
    try std.testing.expect(screen.readCell(0, 0).?.style.bold);
    try std.testing.expectEqualStrings("•", screen.readCell(0, 1).?.char.grapheme);
    try std.testing.expectEqual(@as(usize, 2), (try columnsOf(arena, &screen, 4, "━")).len);
    try std.testing.expect(screen.readCell(0, 5).?.style.bold);
    try std.testing.expectEqualStrings("https://img.test", screen.readCell(0, 6).?.link.uri);
    try std.testing.expectEqualStrings("c", screen.readCell(4, 6).?.char.grapheme);
}

test "render: nested numbering and scrolled task rows track their original lines" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 5, .cols = 16, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const text = "9. one\n\t1. child\n\t1. two\n1. next\n\n> - [ ] quoted\n- [x] last";
    var tasks: std.ArrayList(TaskHit) = .empty;
    _ = try render(testWindow(&screen), arena, text, .{}, 2, true, null, &tasks);
    try std.testing.expectEqualStrings("2", screen.readCell(4, 0).?.char.grapheme);
    try std.testing.expectEqualStrings("1", screen.readCell(0, 1).?.char.grapheme);
    try std.testing.expectEqualStrings("0", screen.readCell(1, 1).?.char.grapheme);
    try std.testing.expectEqual(@as(usize, 2), tasks.items.len);
    try std.testing.expectEqual(TaskHit{ .line = 5, .row = 3, .col = 2, .width = 1 }, tasks.items[0]);
    try std.testing.expectEqual(TaskHit{ .line = 6, .row = 4, .col = 0, .width = 1 }, tasks.items[1]);
    screen.clear();
    _ = try render(testWindow(&screen), arena, "1. item\nmore\n1. next\n\ntext", .{}, 0, true, null, null);
    try std.testing.expectEqualStrings("m", screen.readCell(3, 1).?.char.grapheme);
    try std.testing.expectEqualStrings("2", screen.readCell(0, 2).?.char.grapheme);
    try std.testing.expectEqualStrings("t", screen.readCell(0, 4).?.char.grapheme);
}

test "render: code preserves indentation, blank lines and continuation past the right edge" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 10, .cols = 10, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const text = "````\n\t1234\n\n12345678abc\n```\n- [x] a\n````\n- [ ] b";
    const win = testWindow(&screen);
    var tasks: std.ArrayList(TaskHit) = .empty;
    try std.testing.expectEqual(@as(u16, 7), try render(win, arena, text, .{}, 0, false, null, null));
    try std.testing.expectEqual(@as(u16, 7), try render(win, arena, text, .{}, 0, true, null, &tasks));
    try std.testing.expectEqualStrings("1", screen.readCell(6, 0).?.char.grapheme);
    try std.testing.expectEqualStrings("a", screen.readCell(2, 3).?.char.grapheme);
    try std.testing.expectEqualStrings("-", screen.readCell(2, 5).?.char.grapheme);
    try std.testing.expectEqual(@as(usize, 1), tasks.items.len);
    try std.testing.expectEqual(TaskHit{ .line = 7, .row = 6, .col = 0, .width = 1 }, tasks.items[0]);
}

test "render: deeply nested quotes in a narrow pane preserve the task column" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 6, .cols = 16, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const text = ">>>> - [x] short\n>>>>>>>>>>>> - [ ] 界\n- [ ] end";
    var tasks: std.ArrayList(TaskHit) = .empty;
    try std.testing.expectEqual(@as(u16, 3), try render(testWindow(&screen), arena, text, .{}, 0, true, null, &tasks));
    try std.testing.expectEqual(@as(usize, 3), tasks.items.len);
    try std.testing.expectEqual(@as(u16, 8), tasks.items[0].col);
    try std.testing.expectEqual(@as(u16, 12), tasks.items[1].col);
    try std.testing.expectEqualStrings("界", screen.readCell(14, 1).?.char.grapheme);
    try std.testing.expectEqualStrings(glyph.task_open, screen.readCell(0, 2).?.char.grapheme);
}

test "render: long pasted data in prose, headings and tables can exceed 65535 columns" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 5, .cols = 64, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    const win = testWindow(&screen);
    const blob = try arena.alloc(u8, 65536);
    @memset(blob, 'a');
    const text = try std.mem.concat(arena, u8, &.{ "data:image/png;base64,", blob, "\n# ", blob, "\n| Key |\n| --- |\n| ", blob, " |\n- [ ] after" });
    // Data URI (1025 rows), heading and underline (1025), table (3), task.
    const measured = try render(win, arena, text, .{}, 0, false, null, null);
    try std.testing.expectEqual(@as(u16, 2054), measured);
    var tasks: std.ArrayList(TaskHit) = .empty;
    _ = try render(win, arena, text, .{}, measured - win.height, true, null, &tasks);
    try std.testing.expectEqualStrings("━", screen.readCell(63, 0).?.char.grapheme);
    try std.testing.expectEqualStrings("a", screen.readCell(2, 3).?.char.grapheme);
    try std.testing.expectEqual(@as(usize, 1), tasks.items.len);
    try std.testing.expectEqual(@as(i32, 4), tasks.items[0].row);
}

test "render: only an unrepresentable joined glyph gets a display fallback" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var screen = try vaxis.Screen.init(std.testing.allocator, .{ .rows = 5, .cols = 40, .x_pixel = 0, .y_pixel = 0 });
    defer screen.deinit(std.testing.allocator);
    screen.width_method = .wcwidth;
    var text: std.ArrayList(u8) = .empty;
    try text.appendSlice(arena, "A");
    for (0..256) |_| try text.appendSlice(arena, "👩\u{200D}");
    try text.appendSlice(arena, "👧B 👩‍🚀");
    const before = try arena.dupe(u8, text.items);
    _ = try render(testWindow(&screen), arena, text.items, .{}, 0, true, null, null);
    try std.testing.expectEqualStrings("A", screen.readCell(0, 0).?.char.grapheme);
    try std.testing.expectEqualStrings("�", screen.readCell(1, 0).?.char.grapheme);
    try std.testing.expectEqualStrings("B", screen.readCell(2, 0).?.char.grapheme);
    try std.testing.expectEqualStrings("👩‍🚀", screen.readCell(4, 0).?.char.grapheme);
    try std.testing.expectEqualStrings(before, text.items);
}

test "inline segments: repeated unmatched markers stay literal without hiding other styles" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var text: std.ArrayList(u8) = .empty;
    for (0..3000) |_| try text.appendSlice(arena, "*x [x]( ");
    const literal_len = text.items.len;
    try text.appendSlice(arena, "**bold** and _italic_");
    const segs = try inlineSegments(arena, text.items, .{}, .{});
    try std.testing.expectEqualStrings(text.items[0..literal_len], segs[0].text);
    try std.testing.expect(segs[1].style.bold);
    try std.testing.expect(segs[segs.len - 1].style.italic);
}
