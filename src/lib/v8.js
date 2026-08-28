// Real Node's v8 module exposes real internals (heap snapshots, GC
// stats, serialization). This is just the one genuinely easy, genuinely
// accurate piece: the actual running V8's own version string, straight
// from v8::V8::GetVersion() - not a hardcoded value that would go stale
// the next time setup.sh pulls a newer V8.
module.exports = {
  getVersion: _v8GetVersion,
};
