// A real, working (if deliberately simplified) HTTP/1.1 server built
// entirely on top of net.js - no new native binding needed for any of
// it, since HTTP itself is "just" a text protocol layered on top of a
// plain TCP byte stream, which net.js already gives us. Real Node
// instead parses HTTP via a dedicated native parser (llhttp, a C
// library it bundles) for performance and strict spec compliance;
// this project doesn't have that dependency and doesn't need it - a
// byte-level parser is plenty for a learning project's own traffic.
//
// Real limitations, on purpose, not oversights:
//   - No HTTP keep-alive or pipelining - every response closes the
//     connection (Connection: close, sent unconditionally). net.js's
//     socket.end() (added alongside this file - see main.cc's TcpClose)
//     is what makes that possible at all; before it, the server side
//     had no way to ever end a connection itself.
//   - No chunked Transfer-Encoding - only Content-Length-declared
//     bodies.
//
// Content-Length handling is BYTE-accurate, not string-length-based -
// worth calling out because an earlier version of this file compared a
// UTF-8-*decoded* string's .length against Content-Length directly, and
// that's wrong the moment a body contains any multi-byte character: a
// 6-byte UTF-8 sequence can decode to as few as 2 JS string ".length"
// units, so a body's decoded length would never reach a
// byte-count-based target - confirmed as a real, not hypothetical, bug
// this way: curl -d with a non-ASCII body just hung forever, the
// server waiting on bytes that had already fully arrived. Fixed by
// tracking the header/body split and the body's own length in real
// bytes (Buffer.prototype.slice, inherited from Uint8Array) throughout,
// only ever decoding to a string for the parts that are supposed to be
// text (the request line + header lines).
const net = require("net");
const { EventEmitter } = require("events");
const { Buffer } = require("buffer");

const STATUS_TEXT = {
  200: "OK", 201: "Created", 204: "No Content",
  301: "Moved Permanently", 302: "Found",
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  500: "Internal Server Error",
};

const CRLF_CRLF = [13, 10, 13, 10]; // "\r\n\r\n" as bytes - the header/body separator

function indexOfBytes(buf, needle, from) {
  outer: for (let i = from || 0; i <= buf.length - needle.length; i++) {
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

function parseHeaderLines(lines) {
  const headers = {};
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    // A repeated header is joined with ", " - matches how real Node
    // exposes most repeated headers (Set-Cookie is the one real
    // exception there, kept as an array - not replicated here).
    headers[key] = key in headers ? headers[key] + ", " + value : value;
  }
  return headers;
}

function makeResponse(socket) {
  let headersSent = false;
  let statusCode = 200;
  const headers = {};

  function sendHeaders() {
    headersSent = true;
    const statusText = STATUS_TEXT[statusCode] || "";
    let head = `HTTP/1.1 ${statusCode} ${statusText}\r\n`;
    if (!("content-type" in headers)) headers["content-type"] = "text/plain";
    headers["connection"] = "close"; // no keep-alive support - see this file's own header comment
    for (const key of Object.keys(headers)) head += `${key}: ${headers[key]}\r\n`;
    head += "\r\n";
    socket.write(head);
  }

  return {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code) {
      statusCode = code;
    },
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    writeHead(code, hdrs) {
      statusCode = code;
      if (hdrs) for (const key of Object.keys(hdrs)) headers[key.toLowerCase()] = hdrs[key];
      return this;
    },
    write(chunk) {
      if (!headersSent) sendHeaders();
      socket.write(chunk);
      return true;
    },
    end(chunk) {
      if (!headersSent) sendHeaders();
      if (chunk) socket.write(chunk);
      socket.end();
    },
  };
}

function createServer(handler) {
  return net.createServer((socket) => {
    let pending = Buffer.alloc(0); // raw bytes not yet consumed by header/body parsing
    let phase = "headers"; // "headers" -> "body" -> "done"
    let req = null;
    let bodyNeeded = 0;
    let bodyReceived = 0;

    socket.on("data", (chunk) => {
      pending = concatBuffers(pending, chunk);

      if (phase === "headers") {
        const headerEnd = indexOfBytes(pending, CRLF_CRLF);
        if (headerEnd === -1) return; // haven't seen the full header block yet - wait for more data

        const headerBytes = pending.slice(0, headerEnd);
        pending = pending.slice(headerEnd + 4);

        const lines = headerBytes.toString().split("\r\n");
        const [method, url, rawVersion] = lines[0].split(" ");
        const headers = parseHeaderLines(lines.slice(1));

        req = new EventEmitter();
        req.method = method;
        req.url = url;
        req.httpVersion = (rawVersion || "HTTP/1.1").replace("HTTP/", "");
        req.headers = headers;
        req.socket = socket;

        const res = makeResponse(socket);
        bodyNeeded = parseInt(headers["content-length"] || "0", 10) || 0;
        bodyReceived = 0;
        phase = "body";

        // Called synchronously, before any body has necessarily
        // arrived - matches real Node's own timing (your handler runs
        // as soon as headers are parsed, then req 'data'/'end' fire
        // afterward), specifically so a handler that wants the body can
        // attach req.on('data')/('end') listeners before they fire.
        handler(req, res);

        if (bodyNeeded === 0) {
          req.emit("end");
          phase = "done";
        }
      }

      if (phase === "body" && pending.length > 0) {
        const take = Math.min(pending.length, bodyNeeded - bodyReceived);
        if (take > 0) {
          req.emit("data", pending.slice(0, take));
          pending = pending.slice(take);
          bodyReceived += take;
        }
      }

      if (phase === "body" && bodyReceived >= bodyNeeded) {
        req.emit("end");
        phase = "done";
      }
    });
  });
}

module.exports = { createServer, STATUS_CODES: STATUS_TEXT };
