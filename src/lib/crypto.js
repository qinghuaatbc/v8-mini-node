// Real Node's crypto module bundles OpenSSL/BoringSSL and supports a
// long list of algorithms; this uses macOS's own CommonCrypto instead
// (already part of the system, nothing new to fetch/build - see
// main.cc's "crypto" section) and supports exactly one: SHA-256. Also
// unlike real Node, this only runs on macOS - CommonCrypto isn't
// portable, which is precisely why real Node bundles its own crypto
// library instead of leaning on whatever the OS happens to ship.
const { Buffer } = require("buffer");

function createHash(algorithm) {
  if (algorithm !== "sha256") {
    throw new Error(
      `crypto.createHash: only 'sha256' is supported here (got '${algorithm}') - real Node also has md5/sha1/sha512/etc.`
    );
  }
  let data = Buffer.alloc(0);
  const hash = {
    update(chunk) {
      const chunkBuf = chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk));
      const combined = Buffer.alloc(data.length + chunkBuf.length);
      combined.set(data);
      combined.set(chunkBuf, data.length);
      data = combined;
      return hash; // chainable, matching real Node: createHash(...).update(...).digest(...)
    },
    digest(encoding) {
      if (encoding && encoding !== "hex") {
        throw new Error("crypto.Hash.digest: only 'hex' encoding is supported here");
      }
      return _cryptoSha256Hex(data);
    },
  };
  return hash;
}

function randomBytes(size) {
  return _cryptoRandomBytes(size);
}

module.exports = { createHash, randomBytes };
