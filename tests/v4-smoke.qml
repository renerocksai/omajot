// Loads Model.mjs in Qt's own JS engine (V4), which lacks some syntax node
// accepts (\p{…} escapes, for one). Run: tools/v4-smoke.sh
import QtQuick
import "../Model.mjs" as Model

QtObject {
  // Measure the rendered RichText, not just the HTML. Qt drops empty list
  // items and handles margins and nested tables differently from a browser.
  readonly property Text preview: Text {
    width: 280
    textFormat: Text.RichText
    wrapMode: Text.Wrap
    font.family: "sans-serif"
    font.pixelSize: 15
  }

  function previewHeight(markdown) {
    preview.text = Model.previewHtml(markdown, { fontSizePx: 15 })
    preview.forceLayout()
    return preview.implicitHeight
  }

  Component.onCompleted: {
    var failures = []
    function check(name, got, want) {
      if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(name + ": " + JSON.stringify(got))
    }
    check("tags", Model.extractTags("#Work #grüße `#no` #end-"), ["end", "grüße", "work"])
    check("prefix", Model.tagPrefixAt("see #pro", 8), "pro")
    check("diff", Model.diffText("aa", "aaa", 1), { pos: 0, del: 0, ins: "a" })
    var doc = Model.newDoc("n", "ab", 0, 0)
    Model.docApplyLocal(doc, { pos: 1, del: 0, ins: "L" }, 0)
    check("patch", Model.docApplyPatch(doc, { base: 0, pseq: 1, pos: 1, del: 0, ins: "P" }).pieces, [{ pos: 1, del: 0, ins: "P" }])
    check("tie", doc.text, "aPLb")
    check("split", Model.xformPrim(Model.insPrim(3, "X", 0), Model.delPrim(1, 4, 7), false).b.length, 2)
    check("preview", Model.splitPreview("- [ ] a", "/d")[0], { kind: "text", text: "- [ ] a", line: 0 })
    var image = "![shot](attachments/" + "a".repeat(64) + ".png)"
    var segments = Model.splitPreview("````\n```\n" + image + "\n````\n`" + image + "`\n" + image, "/d")
    check("literal images", segments.map(segment => segment.kind), ["text", "image"])
    // The web renderer in V4: tags (no \\p{L} there), table cells (no lookbehind), tasks.
    var html = Model.previewHtml("T\n\n#grüße x\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [ ] t", { title: true })
    check("preview tag", html.indexOf(">#grüße</span>") > 0, true)
    check("preview table", html.indexOf(">a</th><th") > 0, true)
    check("preview task", html.indexOf('href="task:8"') > 0, true)
    var pair = previewHeight("- a\n- b")
    var gap = previewHeight("- a\n\n- b") - pair
    check("visible list gap", gap > 0, true)
    check("only one list gap", previewHeight("- a\n- b\n\n- c\n- d") - previewHeight("- a\n- b\n- c\n- d"), gap)
    check("empty bullet", previewHeight("- a\n- "), pair)
    check("compact nested list", previewHeight("- a\n  - b\n- c"), previewHeight("- a\n- b\n- c"))
    check("ordered gap", previewHeight("1. a\n\n1. b") > previewHeight("1. a\n2. b"), true)
    check("checklist gap", previewHeight("- [ ] a\n\n- [ ] b") > previewHeight("- [ ] a\n- [ ] b"), true)
    check("nested task width", previewHeight("- [ ] a\n  - [ ] inbox"), previewHeight("- [ ] a\n  - [ ] b"))
    check("quoted paragraphs", previewHeight("> a\n>\n> b") > previewHeight("> a\n> b"), true)
    check("deep quote stays legible", previewHeight("> ".repeat(20) + "A deeply quoted line"), previewHeight("> A deeply quoted line"))
    var deepTasks = []
    for (var k = 0; k < 20; k++) deepTasks.push("  ".repeat(k) + "- [ ] task")
    check("deep task list", previewHeight(deepTasks.join("\n")) > pair * 8, true)
    check("deep task links", preview.text.indexOf('href="task:19"') > 0, true)
    check("code wraps", previewHeight("```\n" + "Z".repeat(75) + "\n```") > previewHeight("```\nZ\n```"), true)
    var code = previewHeight("```\nZ\n```")
    check("code leading blank", previewHeight("```\n\nZ\n```") > code, true)
    check("code trailing blank", previewHeight("```\nZ\n\n```") > code, true)
    // Verify the actual hit targets, including a quote and a numbered task.
    var note = "- [ ] a\n  - [x] b\n\n- [ ] c\n\n3. [ ] x\n\n> - [ ] q"
    var height = previewHeight(note)
    var hits = {}
    for (var y = 0; y < height; y += 3) {
      for (var x = 0; x < preview.width; x += 3) {
        var target = Model.taskLine(preview.linkAt(x, y))
        if (target >= 0) hits[target] = true
      }
    }
    check("visible task links", Object.keys(hits), ["0", "1", "3", "5", "7"])
    check("quoted task edit", Model.applyEdit(note, Model.toggleTaskAtLine(note, 7)), note.replace("[ ] q", "[x] q"))
    // Adding a checkbox to one group must not shift all its bullet text
    // to the left compared with the plain group above.
    height = previewHeight("- [A](https://a)\n- B\n\n- [A](https://b)\n- [ ] C")
    var left = {}
    for (var row = 0; row < height; row += 2) {
      for (var col = 0; col < 80; col++) {
        var link = preview.linkAt(col, row)
        if (link && !left[link]) left[link] = col
      }
    }
    check("mixed group alignment", left["https://a"] > 0 && left["https://a"] === left["https://b"], true)
    check("format", Model.formatUpdated(Date.now() - 120000, Date.now()), "2m ago")
    check("glyph", Model.GLYPH.pin.charCodeAt(0), 0xf08d)
    console.log(failures.length === 0 ? "V4 SMOKE PASS" : "V4 SMOKE FAIL " + failures.join(" | "))
    Qt.exit(failures.length === 0 ? 0 : 1)
  }
}
