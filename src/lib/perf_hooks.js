// Real Node's perf_hooks is a large module (PerformanceObserver, marks,
// measures, GC timing...) - this is just the one piece actually used
// constantly: performance.now(), a monotonic millisecond clock (not
// wall-clock time - see main.cc's HrtimeMs, backed by libuv's
// uv_hrtime()). Monotonic specifically means it can't go backwards or
// jump if the system clock is adjusted, unlike Date.now() - the right
// tool for measuring "how long did X take", the wrong tool for "what
// time is it".
module.exports = {
  performance: {
    now: _hrtimeMs,
  },
};
