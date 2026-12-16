#!/bin/bash
# Real NotesView, service and Qt keyboard/mouse events against a private
# daemon. Run inside an Omarchy session after zig build (needs QtTest).
set -euo pipefail
cd "$(dirname "$0")/.."
OMAJOT_TEST_BIN=$(realpath "${1:-zig-out/bin/omajot}")
export OMAJOT_TEST_BIN
test -x "$OMAJOT_TEST_BIN"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME=$tmp/home XDG_RUNTIME_DIR=$tmp/run XDG_DATA_HOME=$tmp/data XDG_CONFIG_HOME=$tmp/config XDG_CACHE_HOME=$tmp/cache
mkdir -m 700 "$HOME" "$XDG_RUNTIME_DIR" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$tmp/qs"
export OMAJOT_NO_LINK=1 QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software
unset HYPRLAND_INSTANCE_SIGNATURE
if [[ -n ${DISPLAY:-} ]]; then unset WAYLAND_DISPLAY; fi
# The real daemon calls wl-paste. Keep both that input and the notes private.
cat > "$tmp/wl-paste" <<'PASTE'
#!/bin/bash
if [[ $1 == --list-types ]]; then
  echo text/plain
else
  printf '%s\r\n%s' '- four' '- five'
fi
PASTE
chmod +x "$tmp/wl-paste"
export PATH="$tmp:$PATH"
for dir in Commons Ui; do ln -s "${OMARCHY_PATH:-/usr/share/omarchy}/shell/$dir" "$tmp/qs/$dir"; done
ln -s "$PWD" "$tmp/qs/plugin"
cp tests/desktop-e2e.qml "$tmp/qs/shell.qml"
timeout 20 qs --no-color -p "$tmp/qs" 2>&1 | tee "$tmp/test.log"
grep -q 'DESKTOP E2E PASS' "$tmp/test.log"
! grep -qE 'WARN scene: @plugin/|ERROR scene:' "$tmp/test.log"
