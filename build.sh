#!/usr/bin/env bash
# Builds v8_mini_node against an already-built V8 (run setup.sh first),
# then copies the resulting binary into ./build/ for convenience.
#
# This does NOT use CMake for v8_mini_node itself - see README.md's "Why
# not CMake" section for why a plain CMake + system-clang build fails to
# link against libv8_monolith.a (ABI mismatch from V8's custom, namespaced
# libc++). Instead this adds v8_mini_node as a real GN target inside the
# V8 checkout itself (build-gn.patch), reusing V8's own already-correct
# toolchain wiring - the same approach V8's own samples/hello-world.cc
# uses. libuv (the event loop) *is* built via its own CMake, separately -
# see "Why libuv is built from source" below.
set -euo pipefail

V8_ROOT="$HOME/v8-src/v8"
OUT_DIR="out.gn/arm64.release.sample"
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIBUV_DIR="$PROJECT_DIR/third_party/libuv"
READLINE_DIR="$PROJECT_DIR/third_party/readline"
READLINE_INSTALL="$PROJECT_DIR/third_party/readline-install"

if [ ! -d "$V8_ROOT" ]; then
  echo "V8 checkout not found at $V8_ROOT - run setup.sh first." >&2
  exit 1
fi

export PATH="$HOME/depot_tools:$PATH"

# --- libuv --------------------------------------------------------------
# Why built from source instead of `brew install libuv`: Homebrew's
# prebuilt libuv.a/.dylib bakes this machine's actual OS (macOS 26 here)
# into every object file's LC_BUILD_VERSION load command. V8's own
# project-wide build target is a much older -mmacos-version-min=13.0 (for
# broad compatibility), and lld refuses to link a dependency that claims
# to need a newer minimum than the target - even though in practice a
# plain C library like libuv has no real version-specific API usage that
# would matter here. Overriding just *our* GN target's own
# -mmacos-version-min didn't work either (GN places invoker ldflags
# *before* the toolchain config's own flags, so the project-wide 13.0
# still won as the last, winning occurrence). Building libuv ourselves
# with a matching deployment target sidesteps both problems cleanly.
if [ ! -f "$LIBUV_DIR/build/libuv.a" ]; then
  if [ ! -d "$LIBUV_DIR" ]; then
    echo "libuv source not found - run setup.sh first." >&2
    exit 1
  fi
  echo "Building libuv (matching V8's -mmacos-version-min=13.0)..."
  ( cd "$LIBUV_DIR" && \
    cmake -S . -B build -DCMAKE_OSX_DEPLOYMENT_TARGET=13.0 \
      -DCMAKE_OSX_ARCHITECTURES=arm64 -DLIBUV_BUILD_SHARED=OFF \
      -DBUILD_TESTING=OFF -DCMAKE_BUILD_TYPE=Release && \
    cmake --build build -j"$(sysctl -n hw.ncpu)" )
fi

# --- readline -------------------------------------------------------------
# Same "LC_BUILD_VERSION too new" problem as libuv above, hit again with
# Homebrew's prebuilt readline - built from source with a matching
# deployment target here too. Used for the REPL's line editing (arrow-key
# history, Ctrl+A/Ctrl+E) - see README.md's "Why readline is built from
# source" for the fuller story, including the ncurses link dependency
# readline's own terminal-capability layer needs.
if [ ! -f "$READLINE_INSTALL/lib/libreadline.a" ]; then
  if [ ! -d "$READLINE_DIR" ]; then
    echo "readline source not found - run setup.sh first." >&2
    exit 1
  fi
  echo "Building readline (matching V8's -mmacos-version-min=13.0)..."
  ( cd "$READLINE_DIR" && \
    CC=clang CFLAGS="-arch arm64 -mmacosx-version-min=13.0 -O2" \
    LDFLAGS="-mmacosx-version-min=13.0" \
    ./configure --disable-shared --enable-static && \
    make -j"$(sysctl -n hw.ncpu)" && \
    make install prefix="$READLINE_INSTALL" )
fi

# --- prelude.js + src/lib/*.js -> prelude_js.h ---------------------------
# Embeds src/prelude.js (the bootstrap - defines require() itself) and
# every file under src/lib/ (real built-in *modules* - net, fs, events -
# only reachable via require(), same as real Node's own lib/net.js etc.)
# into the binary as C++ raw string literals. This is the "bake the JS
# into the executable at build time" idea real Node uses for its own
# lib/*.js built-ins (js2c-style, minus the V8 SnapshotCreator
# optimization on top - see README.md/the conversation this came from
# for why that part's out of scope here).
#
# main.cc #includes the generated header, runs kBootstrapSource once
# before any user code (defining require()), and builds a JS object from
# kBuiltinModules so require()'s built-in lookup (see prelude.js) has
# something to find "net"/"fs"/"events" in - all before the user's own
# script/REPL input ever runs, in the same Context.
python3 - "$PROJECT_DIR/src/prelude.js" "$PROJECT_DIR/src/lib" "$PROJECT_DIR/src/prelude_js.h" <<'PYEOF'
import sys, os
bootstrap_path, lib_dir, out_path = sys.argv[1], sys.argv[2], sys.argv[3]

def emit_raw_string(f, var_name, js, delim):
    assert (")" + delim + '"') not in js, f"{var_name}: source contains the raw-string delimiter {delim} - pick a different one"
    f.write(f'constexpr const char* {var_name} = R"{delim}(\n')
    f.write(js)
    f.write(f'\n){delim}";\n')

bootstrap_js = open(bootstrap_path, "r", encoding="utf-8").read()
lib_files = sorted(f for f in os.listdir(lib_dir) if f.endswith(".js"))

with open(out_path, "w", encoding="utf-8") as f:
    f.write("// Generated by build.sh from prelude.js + src/lib/*.js - do not edit directly.\n")
    emit_raw_string(f, "kBootstrapSource", bootstrap_js, "BOOTSTRAP")
    f.write("\n")
    f.write("struct BuiltinModule { const char* id; const char* source; };\n")
    var_names = []
    for i, filename in enumerate(lib_files):
        module_id = filename[:-3]  # "net.js" -> "net"
        var_name = f"kBuiltin_{module_id}"
        var_names.append((module_id, var_name))
        js = open(os.path.join(lib_dir, filename), "r", encoding="utf-8").read()
        # A short numeric delimiter (not the module name, e.g. not
        # "BUILTIN_PERF_HOOKS") - C++ raw string delimiters are capped
        # at 16 characters, which "BUILTIN_QUERYSTRING" and
        # "BUILTIN_PERF_HOOKS" both blow past. Confirmed the hard way:
        # this used to be module-name-derived and silently produced a
        # header GCC/Clang refused to parse the moment a long enough
        # module name showed up.
        emit_raw_string(f, var_name, js, f"MOD{i}")
    f.write("\nconstexpr BuiltinModule kBuiltinModules[] = {\n")
    for module_id, var_name in var_names:
        f.write(f'  {{ "{module_id}", {var_name} }},\n')
    f.write("};\n")
    f.write(f"constexpr int kBuiltinModuleCount = {len(var_names)};\n")
PYEOF

# --- v8_mini_node (via GN, inside the V8 checkout) -----------------------
cp "$PROJECT_DIR/src/main.cc" "$V8_ROOT/samples/v8_mini_node.cc"
cp "$PROJECT_DIR/src/prelude_js.h" "$V8_ROOT/samples/prelude_js.h"

# Apply the BUILD.gn patch (adds the v8_mini_node GN target + libuv
# linking) if it isn't already applied - idempotent, re-running is safe.
if ! grep -q '"v8_mini_node"' "$V8_ROOT/BUILD.gn"; then
  echo "Applying build-gn.patch..."
  (cd "$V8_ROOT" && git apply "$PROJECT_DIR/build-gn.patch")
fi

if [ ! -f "$V8_ROOT/$OUT_DIR/obj/libv8_monolith.a" ]; then
  echo "V8 hasn't been built yet - run setup.sh first (this is the slow part)." >&2
  exit 1
fi

echo "Regenerating GN + building v8_mini_node..."
( cd "$V8_ROOT" && gn gen "$OUT_DIR" --check && ninja -C "$OUT_DIR" v8_mini_node )

mkdir -p "$PROJECT_DIR/build"
cp "$V8_ROOT/$OUT_DIR/v8_mini_node" "$PROJECT_DIR/build/v8_mini_node"

# A plain `cp` on Apple Silicon can leave the copy unable to launch at
# all (SIGKILL, exit 137, no error message) - AMFI/Gatekeeper's
# provenance tracking for a freshly-copied executable doesn't always
# accept the original's embedded ad-hoc signature as still valid at the
# new path, even though `codesign -dv` on both looks identical. Re-adhoc-
# signing the copy directly (and dropping any xattr it picked up from the
# copy itself) fixes it - confirmed necessary here, not a hypothetical.
codesign --sign - --force "$PROJECT_DIR/build/v8_mini_node"
xattr -c "$PROJECT_DIR/build/v8_mini_node" 2>/dev/null || true

echo ""
echo "Done. Try:"
echo "  ./build/v8_mini_node 'print(\"sync\"); setTimeout(() => print(\"async, later\"), 300);'"
