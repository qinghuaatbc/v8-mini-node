# v8-mini-node

A learning project: embed real V8 in a C++ host and build up, piece by
piece, toward the same shape Node.js itself has (V8 for JS execution +
libuv for the event loop + a thin C++ binding layer between them).

**Status: working - event loop, real TCP, real (async + sync) file I/O,
a require()/CommonJS module system with real built-in modules, and a
REPL.**

```
$ ./build/v8_mini_node
v8-mini-node REPL - Ctrl+D to exit
> const net = require("net");
> const server = net.createServer((socket) => {
    socket.on("data", (data) => socket.write("echo: " + data));
  });
> server.listen(9000);
> print("listening");
listening
```

`net`/`fs`/`events` are not native bindings - they're real built-in
*modules* (`src/lib/net.js`, `src/lib/fs.js`, `src/lib/events.js`, only
reachable via `require()`), wrapping raw C++ primitives
(`_tcpListen`/`_onTcpData`/`_tcpWrite`/`_readFile`) the same way real
Node's own `lib/net.js` wraps a much thinner C++ layer underneath it.
See "The JS bootstrap and built-in modules" below.

```
$ cat script.js
const { greet } = require("./greeter");   // a real file, relative require
print(greet("v8-mini-node"));

$ ./build/v8_mini_node ./script.js
hello, v8-mini-node!
```

```
$ ./build/v8_mini_node 'print("sync first"); setTimeout(() => print("async, later"), 300); print("sync second");'
sync first
sync second
async, later
```

Synchronous code runs to completion first, *then* the event loop takes
over and fires the timer callback - the actual mechanism behind every
`setTimeout`/`fs.readFile`/socket callback in real Node, built here from
three real, independent libraries (V8 + libuv + GNU readline) with
nothing borrowed from Node's own source.

## Layout

- `src/main.cc` — V8 `Isolate` + `Context` + a `uv_loop_t`. Exposes
  native bindings to JS: `print`, `setTimeout` (true globals, no
  `require()` needed, matching real Node/browsers), plus internal
  underscore-prefixed primitives (`_tcpListen`/`_onTcpData`/
  `_onTcpClose`/`_tcpWrite`/`_readFile`/`__readFileSync`) that
  `src/lib/*.js` build on - every callback re-enters V8 from a fresh
  `Isolate::Scope`/`HandleScope`/`Context::Scope`, since libuv fires
  them with no JS anywhere on the native call stack. See `TUTORIAL.md`
  for a full line-by-line read of this file.
- `src/prelude.js` — the bootstrap: pure JS, runs once before any user
  code (same `Context`). Defines `require()` itself - nothing else
  (`net`, `fs`, `events`) is a bare global anymore, only reachable via
  `require("net")` etc. See "The JS bootstrap and built-in modules"
  below.
- `src/lib/*.js` — the actual built-in *modules* (`events.js`, `net.js`,
  `fs.js`, `os.js`, `path.js`, `assert.js`, `buffer.js`), each a real
  CommonJS module (`module.exports = {...}`) wrapping the raw primitives
  from `main.cc` into something that reads like real Node -
  `net.createServer`, an `EventEmitter`, `fs.readFile`/`readFileSync`,
  `os.platform`/`hostname`/`cpuCount`/`totalmem`/`freemem`/`uptime`, a
  `Buffer` class (a real subclass of V8's own native `Uint8Array`).
  `path.js`/`assert.js` are the exceptions with no native binding
  underneath at all - pure JS/string logic needs no OS interaction.
  `console` is a true global (set up directly in `src/prelude.js`, not a
  `src/lib/` file) - `console.log`/`.info` *are* `print` itself (not a
  wrapper), `console.error`/`.warn` go to stderr via a new native
  (`_printErr`), matching real Node's stdout/stderr split.
- `setup.sh` — one-time: fetches + builds V8 itself (`~/v8-src/v8`,
  outside this repo - it's toolchain, not source you'd want in git
  history), and clones libuv's + GNU readline's source. Slow (network + a
  multi-GB C++ compile); safe to re-run.
- `build.sh` — builds libuv and readline (if not already built) and *this
  project* against an already-built V8, including generating
  `src/prelude_js.h` from `prelude.js` + every file in `src/lib/`. Fast
  (seconds) once `setup.sh` has run once.
- `third_party/libuv/`, `third_party/readline/` — both built from source
  rather than via Homebrew - see "Why libuv/readline are built from
  source" below. Not part of this project's own code, kept out of git
  history the same way V8 itself is.
- `build-gn.patch` — a small addition to V8's own `BUILD.gn` that adds a
  `v8_mini_node` GN target (linking libuv + readline + ncurses too) next
  to V8's own `v8_hello_world` sample. See "Why not CMake" below for why
  this exists instead of a normal `CMakeLists.txt`.

## Quick start

```sh
./setup.sh    # one-time, slow (fetches + builds V8 from source)
./build.sh    # builds this project, fast after setup.sh has run once
./build/v8_mini_node                                                  # REPL
./build/v8_mini_node 'print("sync"); setTimeout(() => print("async, later"), 300);'  # one-shot
./build/v8_mini_node ./some/script.js                                 # run a real file (require() works)
```

## Testing

```sh
./test.sh   # after ./build.sh - a smoke test, not a full suite
```

Runs a handful of real assertions against the already-built binary:
sync-before-async `setTimeout` ordering, a real TCP echo over
`/dev/tcp`, a real HTTP request via `curl`, and a real spawned
`echo` child process. Everything else in this project's own
verification history (WebSocket handshakes, MQTT pub/sub, the
pipe-direction and exit-race `child_process` bugs) was checked by hand
during development - see "What went wrong along the way" below - and
isn't reproduced here, to keep this script dependency-free (no Python
required). It exists so a future change that breaks one of these four
things fails loudly instead of only being caught by someone noticing
by hand.

## The JS bootstrap and built-in modules

`src/prelude.js` (the bootstrap) runs once, in the same `Context`,
before any user script or REPL input - this is the "Node bakes
`lib/internal/bootstrap/*.js` into the binary and runs it at startup"
idea, minus the V8 `SnapshotCreator` optimization real Node also does on
top (pre-executing and freezing the resulting heap state into the
binary itself, so it doesn't need to be re-parsed on every process start
- out of scope here; the bootstrap is just plain source text parsed
fresh every run). `build.sh` generates `src/prelude_js.h` from it (a C++
raw string literal, `kBootstrapSource`) plus one more raw string per file
in `src/lib/` (`kBuiltinModules[]`, an `{id, source}` table) so
everything ships baked into the binary rather than being read from a
file path at runtime. `main.cc` builds a JS object (`__builtinSources`)
from that table before running the bootstrap, which is what
`require()`'s bare-specifier lookup (`require("net")`) actually reads.

The whole point: `net.createServer` is not a native binding - `main.cc`
only exposes raw, ugly, underscore-prefixed primitives (`_tcpListen`,
`_onTcpData`, `_onTcpClose`, `_tcpWrite` - a global callback each,
connections identified by a plain integer). `src/lib/net.js` wraps them
in a small `EventEmitter` (`src/lib/events.js`) and a
`net.createServer((socket) => {...})` API that reads like real Node -
**zero new C++** for any of it. This mirrors how real Node's own
`lib/net.js` is a few thousand lines of real JS sitting on top of a
deliberately thin C++ binding layer, and how `require()` itself
(`lib/internal/modules/cjs/loader.js` in real Node) is JS too, not C++.

`require()`'s own design is a direct callback to Oak's own
`runtime/loader.js`: wrap a file's source in a function receiving
`module`/`exports`/`require`, execute it, return `module.exports`. Oak
does that via `vm.runInContext()` since it runs *inside* real Node; this
project has no `vm` module to reach for (we're one level further down -
we *are* the engine host), so `new Function(...)` does the same "turn a
source string into a callable function" job via a plain JS mechanism
instead. Deliberately not supported, unlike real `require()`/Oak's own:
`node_modules` resolution and anything not either a relative path or one
of the three built-ins above - Oak can lean on real Node's own
`require()` for npm packages; nothing here provides an equivalent.

## Why not CMake

The first version of this project used a normal `CMakeLists.txt` linking
against `libv8_monolith.a` with the system's clang. It failed at *link*
time with pages of `"missing vtable"` errors for
`std::__Cr::basic_ostream` and friends.

The `__Cr` is the tell: V8 (like Chromium) can build against its own
vendored, **ABI-namespaced** libc++ (`use_custom_libcxx=true`) instead of
the system one - every standard-library symbol gets compiled into
`std::__Cr::something` instead of plain `std::something`, specifically so
it never collides with whatever libc++ is already on the machine. That's
exactly what our V8 build ended up using (see "What went wrong" below) -
so `libv8_monolith.a` only contains `std::__Cr::*` symbols. A separate
CMake project compiled with the plain system compiler produces ordinary
`std::*` symbols. Two genuinely different, incompatible sets of symbol
names - not a flag CMake can fix after the fact.

Rather than hand-replicate V8's exact compiler/linker flags (its own
bundled clang, `-nostdinc++` + `-isystem .../buildtools/third_party/libc++`,
matching `-D` defines, etc.) outside of GN, `build-gn.patch` just adds our
source file as a real GN target (`v8_mini_node`, copied straight from how
V8 defines its own `v8_hello_world` sample two lines above it in
`BUILD.gn`). GN already knows the correct recipe - we just ask it to also
build our file with it.

## What went wrong along the way (kept as a debugging log - genuinely
instructive for anyone else doing this)

1. **`v8gen.py arm64.release` alone builds an arm64 *simulator*, not a
   native build** - and doesn't even define a `v8_monolith` target. Fix:
   use `arm64.release.sample` instead (V8's own dedicated embedder-sample
   GN config, `infra/mb/mb_config.pyl`'s `'sample'` mixin) - it's the one
   that actually sets `v8_monolithic=true`.
2. **`v8_enable_sandbox` assertion failure** - `assert(!v8_enable_sandbox
   || use_safe_libcxx)`. V8 has its own feature literally named "sandbox"
   (in-process memory-safety hardening, e.g. compressed/isolated heap
   pointers) - a completely different concept from Oak's `vm.Context`
   sandboxing or this project's own embedding "sandbox" terminology, just
   an unfortunate name collision. Fix: `v8_enable_sandbox = false` (not
   needed for a basic embedder).
3. **`use_custom_libcxx=false` (the sample config's default) fails to
   compile V8 itself** - `"visibility does not match previous
   declaration"` inside the *system* SDK's own libc++ headers
   (`MacOSX26.4.sdk` here - a very new SDK). V8's pinned/bundled clang
   version and this particular SDK's libc++ headers don't agree on some
   attribute annotation. Fix: `use_custom_libcxx = true` - use V8's own
   vendored libc++ instead of the system one (Chromium's normal default;
   the sample config turning it off was the actual outlier). This is also
   the fix that later required build-gn.patch instead of CMake - see
   above.
4. **Undefined `temporal_rs_*` symbols at link time** - V8's newer
   Temporal API (JS's new date/time standard) is implemented via a Rust
   crate (`temporal_rs`/`temporal_capi`), compiled to a separate `.rlib`
   that `libv8_monolith.a` does *not* bundle. Not needed for this project.
   Fix: `v8_enable_temporal_support = false`, sidestepping the whole Rust
   link line rather than trying to reproduce it.
5. **`ld64.lld: error: libuv.a(core.c.o) has version 26.0.0, which is
   newer than target minimum of 13.0.0`** - see "Why libuv/readline are
   built from source" below.
6. **The exact same version error again, for `libreadline.a`** when the
   REPL's line editing was added - same fix, build readline from source
   too.
7. **`readline`'s own missing symbols**: `tputs`/`tgetent`/`tgoto`/... -
   readline's terminal-capability layer needs a real termcap/terminfo
   implementation underneath it, which its own `./configure` didn't wire
   up automatically here. Fix: add `-lncurses` (a stub for it ships in
   the SDK, `usr/lib/libncurses.tbd`) to `v8_mini_node`'s `libs`.
8. **A freshly-`cp`'d copy of the built binary got killed instantly
   (SIGKILL, exit 137, no error message)** even though `codesign -dv` on
   the original and the copy looked identical. Apple Silicon's AMFI/
   Gatekeeper provenance tracking doesn't always accept a copied
   executable's embedded ad-hoc signature as still valid at the new path.
   Fix: `codesign --sign - --force` the copy directly (plus `xattr -c` to
   drop whatever the copy itself picked up) - `build.sh` does this
   automatically now.
9. **`print()`'s output silently vanished from a backgrounded server's
   log file**, despite real TCP traffic (visible on the connecting
   client's own end) having gone through it. Cause: stdio is fully
   block-buffered whenever stdout isn't a terminal (e.g. redirected to a
   log file) - `Print()` never called `fflush`, so output sat in that
   buffer and was lost when the process was killed before the buffer
   happened to fill on its own. Fix: `fflush(stdout)` at the end of
   `Print()`. A real bug, caught by actually testing a long-running
   server, not a hypothetical.

### Why libuv/readline are built from source

Adding `setTimeout` needed libuv; adding real REPL line-editing needed
GNU readline. The obvious move for both, `brew install libuv`/
`brew install readline` and link the prebuilt result, failed the same
way - worth calling out on its own since it's a different kind of
problem than the compiler/ABI issues above:

`ld64.lld: error: libuv.a(core.c.o) has version 26.0.0, which is newer
than target minimum of 13.0.0`. Homebrew's prebuilt binaries bake *this
machine's actual OS* (macOS 26 here) into every object file's
`LC_BUILD_VERSION` load command. V8's own project-wide build targets a
much older `-mmacos-version-min=13.0` for broad compatibility, and `lld`
refuses to link anything claiming to need a newer minimum than that -
even a plain C library with nothing version-specific about it.

The instinct fix - override `-mmacos-version-min` for just the
`v8_mini_node` GN target via its own `ldflags` - didn't work, and *why*
it didn't is the more interesting part: GN places an invoker's `ldflags`
*before* the toolchain config's own flags on the final clang command
line, so the project-wide `13.0` still ends up as the last (and thus
winning) occurrence of that flag. Flag order matters and isn't something
a target can reliably win against its own toolchain config.

Actual fix, both times: build the dependency from source ourselves with
a matching deployment target (`-DCMAKE_OSX_DEPLOYMENT_TARGET=13.0` for
libuv's CMake build, `CFLAGS="-mmacosx-version-min=13.0"` for readline's
autotools build), sidestepping the version check entirely instead of
fighting it.

## What each concept maps to in real Node

| This project | Real Node.js |
|---|---|
| `v8::Isolate` (one per process here) | Also one per Node process (the `node` binary's main isolate) |
| `v8::Context` | What each `vm.Context`/`vm.createContext()` you've seen in Oak's `runtime/loader.js` actually creates under the hood |
| `FunctionTemplate` exposing `print` | How Node exposes every built-in (`process.binding`, and modern `internalBinding`) — a C++ function made callable from JS |
| `eval()` working with zero extra code | It's an ECMAScript-spec builtin V8 provides automatically in any Context - unlike `print`, nothing to register |
| `uv_loop_t` + `uv_run()` after the initial script | Node's own event loop - the thing that keeps a `node script.js` process alive after synchronous code finishes, until nothing is left to wait on |
| `setTimeout`'s `uv_timer_t` + re-entering V8 from `OnTimerFired` | Exactly how Node's C++ layer calls back into JS from *any* async completion (a timer, a socket read, a finished `fs` operation) - a fresh `HandleScope`/`Context::Scope` every time, since the callback fires with no JS anywhere on the native call stack |
| `isolate->SetData(0, &state)` / `GetData(0)` | Node's own `Environment*` is reachable the same way - stashed on the isolate so any C++ callback, however it gets invoked, can find its way back to the JS world it belongs to |
| `_tcpListen`/`_onTcpData`/`_tcpWrite`/`_readFile` (raw, underscore-prefixed) | The kind of thin, unglamorous C++ binding real Node's `src/node_*.cc` files are - not meant to be pretty, meant to be wrapped, and not meant to be called by user code directly |
| `src/lib/net.js`'s `net.createServer`, `src/lib/fs.js`'s `fs.readFile` | Real Node's `lib/net.js`/`lib/fs.js` - the actual friendly API is JS, sitting on a deliberately thin native layer |
| `src/prelude.js`'s `require()` | Real Node's own `lib/internal/modules/cjs/loader.js` - the module loader itself is JS, not C++, in both |
| `kBootstrapSource` + `kBuiltinModules[]` (generated from `prelude.js` + `src/lib/*.js`) | Real Node's own build bakes `lib/internal/bootstrap/*.js` + `lib/*.js` into the binary the same way (`js2c`-style), then goes further with a V8 `SnapshotCreator` to also pre-execute it - the pre-execution/freezing part is the one piece not replicated here |
| readline-driven REPL | Node's own REPL - both need real line editing (arrow-key history) on top of raw stdin, which a plain blocking read doesn't give you for free |

The connection back to the Oak conversation: Oak's `runtime/loader.js`
uses `vm.Context` (this project's `v8::Context`, several layers up) to
sandbox driver code inside the *already-running* Node process - a process
whose event loop is exactly what's now running in this project too, just
without Node's several thousand lines of JS/C++ wiring on top of it.

## Status

- [x] `~/depot_tools` cloned
- [x] V8 fetched to `~/v8-src/v8`
- [x] `v8_monolith` built (arm64, release, custom libc++, no sandbox, no
      Temporal)
- [x] This project builds and runs against it (via GN, not CMake)
- [x] libuv event loop wired in - `setTimeout` proves real async
      execution order (sync code first, callback later, via a real C
      event loop re-entering V8)
- [x] Real TCP (`_tcpListen`/`_onTcpData`/`_onTcpClose`/`_tcpWrite`) - a
      real listening socket, real accepted connections, real reads/writes
- [x] An interactive REPL (readline-backed, real arrow-key history)
- [x] Real file I/O - `_readFile` (async, via `uv_fs_*`, looping reads
      until EOF) and `__readFileSync` (blocking `std::ifstream`) - both
      exposed as `fs.readFile`/`fs.readFileSync`
- [x] A `require()`/CommonJS module loader (`src/prelude.js`) - the
      direct callback to the Oak conversation this project grew out of
      (Oak's own `runtime/loader.js` does exactly this with
      `vm.Context`). Supports relative (`./x`/`../x`) file requires,
      circular-require safety (cache before executing), and
      `__filename`/`__dirname`
- [x] Real built-in *modules* (`src/lib/net.js`, `fs.js`, `events.js`,
      `os.js`, `path.js`), only reachable via `require("net")` etc. - not
      bare globals anymore, matching real Node's own `require('fs')`
      model instead of dumping everything on `globalThis`
- [x] Loading the entry script from a real file
      (`v8_mini_node ./script.js`, `require()` works relative to it)
- [x] `os` (platform/hostname/cpuCount/totalmem/freemem/uptime, each a
      thin wrapper over a libuv function) and `path` (pure JS string
      manipulation, no native binding needed at all)
- [x] `process` as a true global object (matching real Node - not
      `require()`'d): `argv`, `env`, `platform`, `cwd()`, `exit(code)`
- [x] `clearTimeout`/`setInterval`/`clearInterval` - `setTimeout`
      originally had no way to cancel or repeat; timers now carry a real
      id (same "plain integer handle" shape TCP connections use)
- [x] `console` (true global, `.log`/`.info` are `print` itself,
      `.error`/`.warn` go to stderr via a new `_printErr` native),
      `assert` (pure JS), and a real `Buffer` class (`src/lib/buffer.js`,
      subclassing V8's own native `Uint8Array`, with two new natives -
      `_utf8ToBytes`/`_bytesToUtf8` - doing the actual string<->bytes
      conversion so it's backed by V8's real UTF-8 handling, not a
      hand-rolled JS codec)
- [x] Seven more built-ins: `util` (`format`, and `promisify` - this
      project's first use of V8's native `Promise`, no new C++ needed
      for it), `crypto` (SHA-256 via macOS's CommonCrypto + `randomBytes`
      via `uv_random`), `timers`/`v8`/`perf_hooks` (thin, mostly
      one-liner wrappers), `querystring`/`url` (pure JS, built on
      `encodeURIComponent`/`decodeURIComponent` - more ECMAScript
      builtins V8 already provides), and `string_decoder` (correctly
      holds back a UTF-8 character split across two chunk boundaries
      rather than mangling it - verified against an actual split
      3-byte character, not just the easy all-ASCII case)
- [x] `http` (`src/lib/http.js`) - a real, working HTTP/1.1 server
      built entirely in JS on top of `net`, no new native binding for
      the protocol itself (only `_tcpClose`, since responding required
      teaching the server side how to hang up a connection at all -
      before this, only a *client* disconnecting could ever end one).
      Verified against real `curl` GET/POST requests, not just
      hand-fed strings. Deliberately no keep-alive/pipelining/chunked
      bodies - every response closes the connection
- [x] TCP switched from delivering UTF-8-decoded strings to real bytes
      (`main.cc`'s `OnRead`/`TcpWrite`, `net.js`'s `toBytes()` boundary) -
      a real, load-bearing bug fix, not a hypothetical: the old
      string-based approach silently corrupted anything that wasn't
      valid UTF-8, and separately, `http.js`'s body-length tracking used
      to compare a *decoded string's* `.length` against `Content-Length`
      (a *byte* count) - confirmed broken with an actual `curl -d` body
      containing a multi-byte character, which hung forever waiting for
      bytes that had already fully arrived. Both fixed together
- [x] `modules/websocket.js` - a real RFC 6455 WebSocket server (SHA-1 +
      hand-rolled base64 handshake, real frame masking/unmasking, built
      on the now-byte-accurate `net`) - verified against a real
      handshake + a masked client frame containing multi-byte UTF-8,
      not just hand-fed bytes. Deliberately **not** one of the built-ins
      in `src/lib/` - loaded via a relative `require("../modules/websocket")`
      instead, the same way a real npm package (the actual `ws` package,
      for instance) would be loaded from `node_modules` - demonstrating
      that `require()`'s relative-path support already *is* this
      project's "third-party module" story, with zero changes needed to
      it or to `build.sh`. One new native primitive was still needed
      regardless of where the JS lives: `_cryptoSha1Bytes` (CommonCrypto
      again, same as `crypto`'s SHA-256, just returning raw digest bytes
      instead of hex)
- [x] `modules/mqtt.js` - a minimal MQTT 3.1.1 *broker* (other clients
      CONNECT/SUBSCRIBE/PUBLISH to it - not a client library for
      talking to someone else's broker), same `modules/`-as-third-party-
      package treatment as WebSocket. Needed **zero** new native
      bindings at all - MQTT's wire format has no cryptographic
      handshake step the way WebSocket did, just length-prefixed binary
      structure on top of what `net`/`buffer` already provide. QoS 0
      only, real `+`/`#` wildcard topic matching. Verified against a
      hand-rolled Python client: two separate connections, one
      subscribing to `sensors/+/temperature`, the other publishing to
      `sensors/kitchen/temperature` with a multi-byte UTF-8 payload -
      correctly wildcard-matched and routed across connections, payload
      byte-perfect
- [x] Multiple TCP servers in one process (`main.cc`'s `ListenServer`) -
      `_tcpListen` used to be a *single* global `uv_tcp_t` with a
      *single* global `on_connection`/`on_data`/`on_close`, so starting
      a second `net.createServer()` (an HTTP server plus a WebSocket
      server, say) silently broke the first one the instant `.listen()`
      was called a second time. Confirmed as a real, reproducible bug -
      `curl` against the first server got no response at all - not a
      hypothetical, once this project actually had three different
      TCP-based modules (`http`, `websocket`, `mqtt`) that could
      plausibly run side by side. Each server now gets its own id and
      its own callbacks; verified with HTTP + WebSocket servers running
      simultaneously, both still fully functional (a real handshake and
      message round-trip on the WS side, a real `curl` response on the
      HTTP side)
- [x] `child_process` (`src/lib/child_process.js` + `main.cc`'s
      `ChildProcess`/`Spawn`/etc.) - real OS subprocesses via libuv's
      `uv_spawn`, with `stdin`/`stdout`/`stderr` piping and `.kill()`.
      Two real bugs found and fixed while building this, both against
      actual spawned processes, not hypotheticals:
      (1) the child's `exit` event could fire *before* all buffered
      stdout had been read off its pipe (a real race - a short-lived
      `echo` could exit before libuv got around to reading what it
      wrote) - fixed by only emitting `exit` once the process has
      exited AND both stdout/stderr pipes have independently reached
      real EOF; (2) `UV_READABLE_PIPE`/`UV_WRITABLE_PIPE` describe pipe
      direction from the **child's** perspective, not the parent's -
      had stdin/stdout backwards on the first pass (reasoning about our
      own end instead of the child's), which produced a pipe that
      looked structurally fine but failed outright the moment
      `uv_read_start` tried to use it (`ENOTCONN`). Verified against
      real spawned processes: `echo` (args + stdout), `cat` (stdin
      piping, including a multi-byte UTF-8 payload echoed back exactly),
      `sh -c` (independent stdout/stderr + a real non-zero exit code),
      and `sleep 30` + `.kill()` (real SIGTERM, `exit code: null,
      signal: 15` matching real Node's own either/or code/signal shape)
- [ ] An `npm`-style `node_modules` resolution algorithm for bare-specifier
      `require("something-not-built-in")`; `tls`/`https`,
      `worker_threads`, `cluster`, `inspector` - all deliberately out of
      scope, see "The JS bootstrap and built-in modules" above and the
      conversation this came from for why

## License

MIT - see [LICENSE](LICENSE).
