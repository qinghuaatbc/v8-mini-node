// Real Node's child_process module has spawn() (no shell, exec the
// named program directly) and exec()/execFile() (spawn a shell,
// interpolate a command string into it). Only spawn() here - exec()'s
// whole point is shell string interpolation, which is also exactly
// where shell-injection bugs come from; not worth the risk for a
// learning project when spawn() covers the same real capability
// (running another program, piping its stdio) safely.
//
// stdout/stderr are EventEmitters (not real Node's full Readable stream
// class - this project doesn't have one), each firing 'data' with a
// real Buffer, matching how net.js's socket.on('data', ...) already
// works elsewhere in this project - the same shape, reused rather than
// inventing a second convention.
const { EventEmitter } = require("events");
const { Buffer } = require("buffer");

function toBytes(data) {
  return typeof data === "string" ? _utf8ToBytes(data) : data;
}

function spawn(command, args) {
  args = args || [];
  const { id, pid } = _spawn(command, args);

  const child = new EventEmitter();
  child.pid = pid;

  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    write: (data) => _childStdinWrite(id, toBytes(data)),
    // Closes the write end - a real CLI tool reading stdin until EOF
    // (cat, sort, grep with no filename argument, ...) is waiting for
    // exactly this before it'll produce any output or exit at all.
    // Confirmed necessary against a real `cat`, not a hypothetical -
    // without calling this, a piped-stdin child just hangs forever.
    end: (data) => {
      if (data) child.stdin.write(data);
      _childStdinEnd(id);
    },
  };

  _onChildStdout(id, (childId, bytes) => child.stdout.emit("data", Buffer.from(bytes)));
  _onChildStderr(id, (childId, bytes) => child.stderr.emit("data", Buffer.from(bytes)));
  _onChildExit(id, (childId, code, signal) => {
    // Real Node: exactly one of (code, signal) is meaningful - a
    // process that ran to completion has a real exit code and a null
    // signal; one killed by a signal has a null code and a real
    // signal. term_signal is 0 (not a real signal number) when the
    // process exited normally, matching that same either/or shape here.
    child.emit("exit", signal === 0 ? code : null, signal === 0 ? null : signal);
  });

  child.kill = (signal) => _childKill(id, signal || 15); // 15 = SIGTERM

  return child;
}

module.exports = { spawn };
