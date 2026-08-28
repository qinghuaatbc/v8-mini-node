#!/usr/bin/env bash
# A smoke test, not a real test suite - runs the already-built binary
# against a handful of real assertions (sync/async ordering, a real TCP
# echo over /dev/tcp, a real HTTP request via curl, a real spawned
# child process) so a change that breaks one of these fails loudly
# instead of only being caught the next time someone happens to try it
# by hand. Deliberately no test framework, no new dependency beyond
# bash/curl - both already assumed by this project's own instructions.
#
# What this does NOT cover: WebSocket/MQTT (their own verification -
# see README.md - used a hand-rolled Python client; not reproduced here
# to keep this script dependency-free), and it doesn't rebuild V8 or
# this project - run ./build.sh first if you've changed anything.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$ROOT/build/v8_mini_node"
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"; jobs -p | xargs -r kill 2>/dev/null' EXIT

pass=0
fail=0

ok() { echo "  ok   - $1"; pass=$((pass + 1)); }
bad() { echo "  FAIL - $1"; fail=$((fail + 1)); }

# macOS doesn't ship GNU coreutils' `timeout` - poll for a PID to exit
# on its own instead, up to a max wait, then kill it if it hasn't.
wait_up_to() {
  local seconds="$1" pid="$2" waited=0
  while kill -0 "$pid" 2>/dev/null; do
    sleep 0.2
    waited=$((waited + 1))
    if [ "$waited" -ge $((seconds * 5)) ]; then
      kill "$pid" 2>/dev/null
      return 1
    fi
  done
  return 0
}

if [ ! -x "$BIN" ]; then
  echo "error: $BIN not found - run ./setup.sh (once) then ./build.sh first"
  exit 1
fi

echo "== sync/async ordering =="
out="$("$BIN" 'print("A"); setTimeout(() => print("C"), 10); print("B");' 2>&1)"
if [ "$out" = "$(printf 'A\nB\nC')" ]; then
  ok "setTimeout fires after synchronous code, not before"
else
  bad "expected A/B/C order, got: $out"
fi

echo "== real TCP echo (net.js, /dev/tcp) =="
PORT=19301
cat > "$TMPDIR/echo.js" <<'EOF'
const net = require("net");
net.createServer((socket) => {
  socket.on("data", (data) => socket.write("echo:" + data));
}).listen(19301);
EOF
"$BIN" "$TMPDIR/echo.js" &
echo_pid=$!
for i in $(seq 1 20); do
  (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && exec 3<&- 3>&- && break
  sleep 0.2
done
if exec 3<>"/dev/tcp/127.0.0.1/$PORT" 2>/dev/null; then
  printf 'ping' >&3
  reply=""
  IFS= read -r -t 2 -n 9 reply <&3
  exec 3<&- 3>&-
  if [ "$reply" = "echo:ping" ]; then
    ok "TCP server echoed real bytes back correctly"
  else
    bad "expected 'echo:ping', got: '$reply'"
  fi
else
  bad "could not connect to TCP echo server on port $PORT"
fi
kill "$echo_pid" 2>/dev/null

echo "== real HTTP request (http.js, curl) =="
PORT=19302
cat > "$TMPDIR/http.js" <<'EOF'
const http = require("http");
http.createServer((req, res) => {
  res.end("hello from v8-mini-node");
}).listen(19302);
EOF
"$BIN" "$TMPDIR/http.js" &
http_pid=$!
body=""
for i in $(seq 1 20); do
  body="$(curl -s --max-time 1 "http://127.0.0.1:$PORT/" 2>/dev/null)"
  [ -n "$body" ] && break
  sleep 0.2
done
if [ "$body" = "hello from v8-mini-node" ]; then
  ok "http.js server answered a real curl GET"
else
  bad "expected 'hello from v8-mini-node', got: '$body'"
fi
kill "$http_pid" 2>/dev/null

echo "== real child process (child_process.js, spawn echo) =="
cat > "$TMPDIR/child.js" <<'EOF'
const { spawn } = require("child_process");
const child = spawn("echo", ["hello-child"]);
let out = "";
child.stdout.on("data", (d) => (out += d.toString()));
child.on("exit", (code, signal) => {
  print("RESULT:" + code + ":" + signal + ":" + out.trim());
  process.exit(0);
});
EOF
"$BIN" "$TMPDIR/child.js" > "$TMPDIR/child.out" 2>&1 &
child_pid=$!
wait_up_to 5 "$child_pid"
result="$(grep '^RESULT:' "$TMPDIR/child.out" || true)"
if [ "$result" = "RESULT:0:null:hello-child" ]; then
  ok "spawn('echo') produced the right exit code and stdout"
else
  bad "expected RESULT:0:null:hello-child, got: '$result'"
fi

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
