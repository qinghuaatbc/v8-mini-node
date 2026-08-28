#!/usr/bin/env bash
# One-time toolchain setup: depot_tools -> fetch V8 -> gclient sync ->
# configure -> build v8_monolith (+ this project's v8_mini_node target).
# Long-running (network-bound fetch, then a CPU-bound compile) - run this
# detached (nohup ... &) and tail setup.log for progress. Safe to re-run:
# every step is idempotent/skips if already done.
set -euo pipefail

DEPOT_TOOLS="$HOME/depot_tools"
V8_SRC_DIR="$HOME/v8-src"
V8_ROOT="$V8_SRC_DIR/v8"
OUT_DIR="out.gn/arm64.release.sample"
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== [1/5] depot_tools ==="
if [ ! -d "$DEPOT_TOOLS" ]; then
  git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git "$DEPOT_TOOLS"
else
  echo "already present at $DEPOT_TOOLS"
fi
export PATH="$DEPOT_TOOLS:$PATH"

echo "=== [2/5] fetch v8 source ==="
mkdir -p "$V8_SRC_DIR"
cd "$V8_SRC_DIR"
if [ ! -d "$V8_ROOT" ]; then
  fetch v8
else
  echo "already present at $V8_ROOT"
fi

echo "=== [3/5] gclient sync (pulls third_party deps) ==="
cd "$V8_ROOT"
git checkout main
gclient sync

echo "=== [4/5] configure v8_monolith (release, arm64) ==="
# Plain "arm64.release" builds an arm64 *simulator* (simulate_arm64 mixin,
# no v8_monolith target at all). "arm64.release.sample" is V8's own
# embedder-sample config (infra/mb/mb_config.pyl's 'sample' mixin), which
# sets v8_monolithic=true is_component_build=false
# v8_use_external_startup_data=false and defines the v8_monolith target.
if [ ! -f "$OUT_DIR/args.gn" ]; then
  tools/dev/v8gen.py arm64.release.sample

  # v8_enable_sandbox defaults to true and asserts it needs "safe libc++"
  # (use_safe_libcxx), which the sample config's use_custom_libcxx=false
  # doesn't set up. v8_enable_sandbox is V8's own separate in-process
  # memory-safety hardening feature (unrelated to Oak's or this project's
  # use of the word "sandbox") - not needed for a learning embedder.
  echo "v8_enable_sandbox = false" >> "$OUT_DIR/args.gn"

  # The sample config's use_custom_libcxx=false uses the SYSTEM SDK's
  # libc++ headers - on a very new macOS SDK (26.4 here) these conflict
  # with V8's pinned/older clang ("visibility does not match previous
  # declaration"). Switching back to V8's own bundled libc++ (Chromium's
  # default, and what the sample config overrides away for no strong
  # reason) avoids that SDK/toolchain skew entirely.
  sed -i '' 's/use_custom_libcxx = false/use_custom_libcxx = true/' "$OUT_DIR/args.gn"

  # Temporal API support pulls in a Rust dependency (temporal_rs /
  # temporal_capi) whose .rlib isn't bundled into libv8_monolith.a, so an
  # embedder linking against the monolith gets undefined `temporal_rs_*`
  # symbols unless it also manually links those .rlib files. Not needed
  # for this project - disable it instead of fighting the Rust link line.
  echo "v8_enable_temporal_support = false" >> "$OUT_DIR/args.gn"

  gn gen "$OUT_DIR" --check
fi

echo "=== [5/5] build v8_monolith + libuv + v8_mini_node ==="
ninja -C "$OUT_DIR" v8_monolith

LIBUV_DIR="$PROJECT_DIR/third_party/libuv"
if [ ! -d "$LIBUV_DIR" ]; then
  git clone --depth 1 --branch v1.52.1 https://github.com/libuv/libuv.git "$LIBUV_DIR"
fi

# See build.sh for what the rest of this does (builds libuv from source
# with a matching deployment target, copies main.cc into samples/, applies
# build-gn.patch, builds the v8_mini_node GN target) - not a CMake build
# for v8_mini_node itself, see README.md's "Why not CMake" for why.
bash "$PROJECT_DIR/build.sh"

echo "=== done ==="
