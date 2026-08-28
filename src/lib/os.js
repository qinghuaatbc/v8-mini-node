// Real Node's os module is entirely synchronous (there's no "await" for
// asking the kernel how much RAM is free) - same here, every one of
// these is a direct re-export of a native binding from main.cc (see
// main.cc's "OS" section - each is a thin wrapper over a libuv function
// that already does the actual cross-platform work).
//
// Simplified vs real Node's os.cpus(), which returns one detailed
// object per core (model name, MHz, per-mode time totals) - cpuCount()
// here is just the count, not real Node's own method name or shape.
module.exports = {
  platform: _osPlatform,
  hostname: _osHostname,
  cpuCount: _osCpuCount,
  totalmem: _osTotalmem,
  freemem: _osFreemem,
  uptime: _osUptime,
};
