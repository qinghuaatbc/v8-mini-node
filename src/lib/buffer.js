// Real Node's Buffer is a subclass of Uint8Array with a lot of extra
// methods (multiple encodings, readInt32LE/writeUInt8/... for binary
// parsing, Buffer.concat, etc.) - this is the same idea at a much
// smaller scale: subclassing V8's own *native* Uint8Array (no new C++
// needed for the byte-array part itself - that's just standard modern
// JS class extension) and adding exactly two things real Node code
// reaches for constantly: creating one from a string, and reading one
// back out as a string. Both delegate to main.cc's _utf8ToBytes/
// _bytesToUtf8 rather than a hand-rolled JS UTF-8 codec - real Node's
// own Buffer<->string conversion is backed by native code for the exact
// same reason (correctness), not just convenience.
class Buffer extends Uint8Array {
  toString(encoding) {
    if (encoding && encoding !== "utf8" && encoding !== "utf-8") {
      throw new Error(
        `Buffer.prototype.toString: only 'utf8' is supported here (got '${encoding}') - real Node also has 'hex'/'base64'/'latin1'/etc.`
      );
    }
    return _bytesToUtf8(this);
  }

  static from(data) {
    if (typeof data === "string") {
      const bytes = _utf8ToBytes(data);
      const buf = new Buffer(bytes.length);
      buf.set(bytes);
      return buf;
    }
    if (data instanceof Uint8Array || Array.isArray(data)) {
      const buf = new Buffer(data.length);
      buf.set(data);
      return buf;
    }
    throw new Error("Buffer.from: expected a string, Uint8Array, or plain array");
  }

  static alloc(size, fill) {
    const buf = new Buffer(size);
    if (fill !== undefined) buf.fill(fill);
    return buf;
  }
}

module.exports = { Buffer };
