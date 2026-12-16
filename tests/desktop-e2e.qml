// Run with tools/desktop-e2e.sh. The same NotesView backs both the bar
// dropdown and main window. Exercise it with both sets of layout options.
import qs.Commons as Commons
import QtQuick
import QtTest
import Quickshell
import "plugin"
import "plugin/qml" as O

ShellRoot {
  id: root
  property bool dropdown: true
  property string note: ""
  property var temporaryService: null
  readonly property string original: "Test\u00a0📒\r\n\r\n- alpha\r\n- beta\r\n\r\n- gamma\r\n- delta"
  readonly property string task: "\r\n- [ ] reply"

  Service {
    id: service
    Component.onCompleted: {
      if (!Quickshell.env("OMAJOT_TEST_BIN") || Quickshell.env("OMAJOT_NO_LINK") !== "1") {
        console.error("Use tools/desktop-e2e.sh for an isolated test daemon")
        Qt.quit()
        return
      }
      configure("", Quickshell.env("XDG_DATA_HOME") + "/test", Quickshell.env("OMAJOT_TEST_BIN"))
    }
  }
  FloatingWindow {
    // Offscreen windows can keep their initial size for their lifetime.
    // Exercise the real viewport dimensions inside a fixed-size host.
    implicitWidth: 1180
    implicitHeight: 760
    visible: true
    color: Commons.Color.background
    // Rescanning plugins detaches the service just before unloading the
    // widget. The test runner fails on callbacks into a destroyed view.
    Loader {
      id: temporary
      active: false
      sourceComponent: O.NotesView {
        visible: false
        width: 1000
        height: 600
        service: root.temporaryService
      }
    }
    O.NoteEditor {
      id: other
      service: service
      visible: false
      mode: "split"
      width: 420
      height: 600
    }
    O.NotesView {
      id: view
      width: root.dropdown ? 1000 : 1180
      height: root.dropdown ? 600 : 760
      service: service
      active: true
      showWindowButton: root.dropdown
      contentMargin: root.dropdown ? 0 : 14
      sidebarWidth: root.dropdown ? 190 : 210
      listWidth: root.dropdown ? 240 : 270
      TestEvent { id: input }
    }
  }

  function check(ok, label) {
    if (ok) return
    steps.stop()
    Qt.quit()
    throw new Error("Desktop " + label + " at step " + steps.step)
  }

  function press(key, mods) {
    check(input.keyClick(key, mods || Qt.NoModifier, 5), "key delivery")
  }

  function clickTask(item) {
    if (!item.visible) return false
    if (item.linkAt && item.textFormat === Text.RichText) {
      for (var y = 0; y < item.height; y += 2)
        for (var x = 0; x < Math.min(item.width, 80); x += 2)
          if (item.linkAt(x, y) === "task:7")
            return input.mouseClick(item, x, y, Qt.LeftButton, Qt.NoModifier, 5)
    }
    for (var child of item.children) if (clickTask(child)) return true
    return false
  }

  Timer {
    id: steps
    property int step: 0
    interval: 180
    running: true
    repeat: true
    onTriggered: {
      if (service.daemonState !== "ready") return
      var doc = service.docs[root.note]
      switch (step) {
      case 0:
        root.check(view.foreground === Commons.Color.foreground, "theme foreground")
        service.createNote(null, root.original, function(id) {
          root.note = id
          view.show(JSON.stringify({note: id}))
        })
        break
      case 1:
        if (!doc) return
        other.noteId = root.note
        break
      case 2:
        if (!other.loaded) return
        root.check(other.currentText === service.docText(root.note), "two open editors")
        view.mode = "preview"
        root.press(Qt.Key_Return)
        root.check(view.typing && view.mode !== "preview", "edit from preview")
        root.press(Qt.Key_End, Qt.ControlModifier)
        root.press(Qt.Key_Return, Qt.ShiftModifier)
        root.check(doc.text === root.original + "\r\n", "Shift+Enter without a marker")
        root.press(Qt.Key_Z, Qt.ControlModifier)
        root.check(doc.text === root.original, "undo line break without rewriting the title")
        root.press(Qt.Key_Return)
        root.check(doc.text === root.original + "\r\n- ", "single Enter")
        root.press(Qt.Key_Return)
        root.check(doc.text === root.original + "\r\n", "exit list")
        root.press(Qt.Key_Z, Qt.ControlModifier)
        root.check(doc.text === root.original + "\r\n- ", "undo exit")
        root.press(Qt.Key_Backspace)
        root.check(doc.text === root.original + "\r\n", "remove empty marker")
        root.press(Qt.Key_Escape)
        root.check(!view.typing, "return to list")
        service.applyEdit(root.note, {pos: service.docText(root.note).length, del: 0, ins: "- [ ] reply"})
        view.mode = "split"
        break
      case 3:
        root.check(doc.text === root.original + root.task, "source before toggle")
        root.check(other.currentText === service.docText(root.note), "second editor after typing")
        root.check(root.clickTask(view), "preview task hit")
        break
      case 4:
        root.check(doc.text === root.original + root.task.replace("[ ]", "[x]"), "task source")
        root.check(other.currentText === service.docText(root.note), "second editor after click")
        if (doc.pending.length) return
        view.mode = "preview"
        root.press(Qt.Key_Z, Qt.ControlModifier)
        root.check(doc.text === root.original + root.task, "undo while reading preview")
        root.press(Qt.Key_Y, Qt.ControlModifier)
        root.check(doc.text === root.original + root.task.replace("[ ]", "[x]"), "redo while reading preview")
        other.noteId = ""
        view.selectNote("")
        view.selectNote(root.note)
        break
      case 5:
        if (!doc) return
        root.check(doc.text === root.original + root.task.replace("[ ]", "[x]"), "reopened source")
        view.mode = "preview"
        view.newNote()
        break
      case 6:
        if (view.selectedNoteId === root.note || !view.typing) return
        root.check(view.mode !== "preview", "new note from preview")
        root.press(Qt.Key_A)
        root.check(service.docText(view.selectedNoteId) === "a", "typing in new note")
        root.press(Qt.Key_Return)
        root.press(Qt.Key_Minus)
        root.press(Qt.Key_Space)
        root.check(service.docText(view.selectedNoteId) === "a\n- ", "fresh marker")
        root.press(Qt.Key_V, Qt.ControlModifier)
        break
      case 7:
        if (service.docText(view.selectedNoteId) === "a\n- ") return
        root.check(service.docText(view.selectedNoteId) === "a\n- four\n- five", "paste into fresh marker")
        root.press(Qt.Key_Z, Qt.ControlModifier)
        root.check(service.docText(view.selectedNoteId) === "a\n- ", "undo list paste")
        root.press(Qt.Key_Backspace)
        service.applyEdit(view.selectedNoteId, {pos: 2, del: 0, ins: "> - first"})
        root.press(Qt.Key_End, Qt.ControlModifier)
        for (var marker of ["> - ", "> ", ""]) {
          root.press(Qt.Key_Return)
          root.check(service.docText(view.selectedNoteId) === "a\n> - first\n" + marker, "quoted list exit")
        }
        root.press(Qt.Key_Z, Qt.ControlModifier)
        root.check(service.docText(view.selectedNoteId) === "a\n> - first\n> ", "undo quote exit")
        root.press(Qt.Key_Backspace)
        root.check(service.docText(view.selectedNoteId) === "a\n> - first\n", "backspace on empty quote")
        root.temporaryService = service
        temporary.active = true
        temporary.item.selectNote(root.note)
        break
      case 8:
        root.check(temporary.item.selectedNoteId === root.note, "selection before unloading")
        root.temporaryService = null
        temporary.active = false
        break
      case 9:
        if (root.dropdown) {
          root.dropdown = false
          step = 0
          return
        }
        console.log("DESKTOP E2E PASS")
        Qt.quit()
        break
      }
      step++
    }
  }
}
