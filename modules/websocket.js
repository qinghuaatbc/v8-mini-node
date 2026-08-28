// A real WebSocket (RFC 6455) server, built entirely on top of net.js -
// deliberately NOT one of the built-in modules baked into the binary
// (src/lib/*.js, embedded via build.sh's generator). This lives here,
// loaded via a relative require("../modules/websocket") from wherever a
// user script sits, the same way a real npm package (like the actual
// `ws` package) would be loaded from node_modules - a genuine
// demonstration that require()'s relative-path support was never just
// for splitting up one project's own files, it's how "third-party code"
// works in this system too, with zero changes needed to require()
// itself or to build.sh.
//
// What makes WebSocket possible at all now, that wasn't before: main.cc/
// net.js used to deliver TCP data as UTF-8-*decoded strings*, which
// silently corrupts arbitrary binary data (a WS frame's length field,
// mask key, or any payload byte >= 0x80 that doesn't happen to form
// valid UTF-8). That was fixed as a prerequisite for this file to be
// possible at all - see main.cc's OnRead/TcpWrite and net.js's own
// comments for that refactor. This file works with real bytes
// throughout (Buffer, inherited from V8's native Uint8Array), never
// decoding frame-level bytes to text except where the protocol itself
// says the bytes ARE text (an opcode 0x1 "text frame"'s payload).
//
// Real, deliberate simplifications:
//   - No message fragmentation (the FIN bit is never checked - every
//     frame is treated as a complete message on its own). Real browsers/
//     WS clients only fragment unusually large messages, so this is
//     fine for the traffic this project actually generates.
//   - No ping/pong handling (opcodes 0x9/0xA are silently ignored, not
//     replied to) - a long-lived real-world connection is supposed to
//     answer pings to stay alive; not implemented here.
//   - The 64-bit extended payload length field is read but only
//     meaningfully supports lengths that fit in a normal JS number
//     (up to 2^53) - not a real limitation for anything this project
//     would ever send/receive.
const net = require("net");
const { EventEmitter } = require("events");
const { Buffer } = require("buffer");

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"; // RFC 6455 §1.3 - a fixed, spec-defined constant, not a secret

const CRLF_CRLF = [13, 10, 13, 10];

function indexOfBytes(buf, needle) {
  outer: for (let i = 0; i <= buf.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (buf[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function concatBuffers(a, b) {
  const out = Buffer.alloc(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

// No btoa() in this project's sandbox (it's a Web API, not core
// ECMAScript - V8 doesn't provide it on its own, same reason eval()
// IS available but btoa() isn't: one's language spec, the other's a
// platform API real Node/browsers happen to add). Hand-rolled here
// rather than adding a native binding for it - base64 is pure bit
// manipulation, no OS/library call involved, so there's nothing a
// native implementation would add except unnecessary C++.
const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64Encode(bytes) {
  let result = "";
  let i = 0;
  for (; i + 3 <= bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    result += BASE64_CHARS[(n >> 18) & 63] + BASE64_CHARS[(n >> 12) & 63] +
              BASE64_CHARS[(n >> 6) & 63] + BASE64_CHARS[n & 63];
  }
  const remaining = bytes.length - i;
  if (remaining === 1) {
    const n = bytes[i] << 16;
    result += BASE64_CHARS[(n >> 18) & 63] + BASE64_CHARS[(n >> 12) & 63] + "==";
  } else if (remaining === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    result += BASE64_CHARS[(n >> 18) & 63] + BASE64_CHARS[(n >> 12) & 63] +
              BASE64_CHARS[(n >> 6) & 63] + "=";
  }
  return result;
}

// The handshake's actual cryptographic step: Sec-WebSocket-Accept =
// base64(SHA1(client's Sec-WebSocket-Key + the fixed magic GUID above)).
// _cryptoSha1Bytes is a native (CommonCrypto-backed) primitive added
// specifically for this - crypto.js (the built-in module) only exposes
// SHA-256, and returns hex, not raw bytes; this needs SHA-1's raw
// digest bytes to base64-encode them, so it calls the native function
// directly rather than adding a redundant "just for this" export to
// crypto.js.
function computeAcceptKey(clientKey) {
  const digestBytes = _cryptoSha1Bytes(_utf8ToBytes(clientKey + WS_MAGIC_GUID));
  return base64Encode(digestBytes);
}

// Parses one frame off the front of `buf` if a complete one is there;
// returns null if more bytes are still needed. Client->server frames
// are REQUIRED by RFC 6455 to be masked - this unmasks them before
// handing the payload back; encodeFrame() (server->client) deliberately
// never masks, per the same spec section (only client-to-server frames
// mask).
function tryParseFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;

  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = (buf[offset] << 8) | buf[offset + 1];
    offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    len = 0;
    for (let i = 0; i < 8; i++) len = len * 256 + buf[offset + i];
    offset += 8;
  }

  let maskKey = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    maskKey = buf.slice(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + len) return null; // payload hasn't fully arrived yet

  let payload = buf.slice(offset, offset + len);
  if (masked) {
    const unmasked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i % 4];
    payload = unmasked;
  }
  return { opcode, payload, rest: buf.slice(offset + len) };
}

function encodeFrame(data, opcode) {
  const payloadBytes = typeof data === "string" ? _utf8ToBytes(data) : data;
  opcode = opcode === undefined ? (typeof data === "string" ? 0x1 : 0x2) : opcode;
  const len = payloadBytes.length;

  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header[2] = (len >> 8) & 0xff;
    header[3] = len & 0xff;
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    for (let i = 0; i < 8; i++) header[9 - i] = Math.floor(len / Math.pow(256, i)) & 0xff;
  }
  header[0] = 0x80 | opcode; // FIN=1 (always - see this file's own fragmentation note), + opcode

  const out = Buffer.alloc(header.length + len);
  out.set(header);
  out.set(payloadBytes, header.length);
  return out;
}

function createServer(handler) {
  return net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    let handshakeDone = false;
    let ws = null;

    socket.on("data", (chunk) => {
      pending = concatBuffers(pending, chunk);

      if (!handshakeDone) {
        const headerEnd = indexOfBytes(pending, CRLF_CRLF);
        if (headerEnd === -1) return; // handshake request headers haven't fully arrived yet

        const headerText = pending.slice(0, headerEnd).toString();
        pending = pending.slice(headerEnd + 4);

        const lines = headerText.split("\r\n");
        const headers = {};
        for (const line of lines.slice(1)) {
          const idx = line.indexOf(":");
          if (idx === -1) continue;
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }

        const key = headers["sec-websocket-key"];
        const isUpgrade = (headers["upgrade"] || "").toLowerCase() === "websocket";
        if (!key || !isUpgrade) {
          socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
          return;
        }

        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Accept: " + computeAcceptKey(key) + "\r\n\r\n"
        );
        handshakeDone = true;

        ws = new EventEmitter();
        ws.send = (data) => socket.write(encodeFrame(data));
        ws.close = () => socket.end();
        if (handler) handler(ws);
        return; // any frame bytes that arrived in this same chunk (after
                // the handshake headers) are handled on the *next*
                // 'data' event instead - simpler than also draining
                // `pending` here, and in practice a client always waits
                // for the 101 response before sending its first frame
      }

      let frame;
      while ((frame = tryParseFrame(pending))) {
        pending = frame.rest;
        if (frame.opcode === 0x1) {
          ws.emit("message", frame.payload.toString()); // text frame
        } else if (frame.opcode === 0x2) {
          ws.emit("message", frame.payload); // binary frame - raw Buffer, not decoded
        } else if (frame.opcode === 0x8) {
          socket.end(); // close frame
        }
        // 0x9/0xA (ping/pong) intentionally unhandled - see this file's header comment
      }
    });

    socket.on("close", () => {
      if (ws) ws.emit("close");
    });
  });
}

module.exports = { createServer };
