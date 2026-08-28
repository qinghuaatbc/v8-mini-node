// Real Node's StringDecoder solves one specific real problem: a
// multi-byte UTF-8 character can arrive split across two separate TCP
// chunks (e.g. a 3-byte character's first byte at the end of one
// _onTcpData call, the other two bytes at the start of the next) -
// decoding each chunk independently with _bytesToUtf8 would mangle both
// halves. This holds back whatever trailing bytes look like an
// incomplete sequence and prepends them to the next write() instead.
//
// Only UTF-8 (real Node also has 'ascii'/'base64'/'hex'/etc.), and the
// incomplete-sequence detection below only actually gets tested by
// something that deliberately splits a multi-byte character mid-stream
// (see TUTORIAL.md if adding a test for this) - simplified, but solving
// the real problem, not just present for the API shape.
class StringDecoder {
  constructor(encoding) {
    if (encoding && encoding !== "utf8" && encoding !== "utf-8") {
      throw new Error(`StringDecoder: only 'utf8' is supported here (got '${encoding}')`);
    }
    this._pending = new Uint8Array(0);
  }

  write(chunk) {
    const combined = new Uint8Array(this._pending.length + chunk.length);
    combined.set(this._pending);
    combined.set(chunk, this._pending.length);

    // Walk back from the end looking for a UTF-8 lead byte that doesn't
    // have enough continuation bytes after it yet - that's the start of
    // an incomplete character, held back for next time.
    let cut = combined.length;
    for (let back = 1; back <= 3 && back <= combined.length; back++) {
      const b = combined[combined.length - back];
      const isContinuation = (b & 0xc0) === 0x80; // 10xxxxxx
      if (isContinuation) continue; // keep walking back through continuation bytes
      const leadLength = (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
      if (leadLength > back) cut = combined.length - back; // this lead byte's sequence isn't fully here yet
      break;
    }

    this._pending = combined.slice(cut);
    return _bytesToUtf8(combined.slice(0, cut));
  }

  end(chunk) {
    const result = chunk && chunk.length ? this.write(chunk) : "";
    this._pending = new Uint8Array(0);
    return result;
  }
}

module.exports = { StringDecoder };
