// A minimal MQTT 3.1.1 broker, built entirely on top of net.js - like
// modules/websocket.js, deliberately NOT one of the built-in modules
// baked into the binary. Loaded via a relative
// require("../modules/mqtt"), the same way a real npm package (the
// actual `mqtt`/`aedes` packages, for instance) would be - see
// websocket.js's own header comment for the fuller reasoning on why
// this project treats protocol implementations as "third-party
// modules" rather than core built-ins.
//
// Unlike websocket.js, this needed exactly ZERO new native bindings -
// MQTT's wire format is pure length-prefixed binary structure (no
// cryptographic handshake step the way WebSocket's Sec-WebSocket-Accept
// needed SHA-1), so everything here is built on primitives this project
// already had: net (bytes, since the TCP-layer bytes refactor),
// buffer (Buffer.alloc/slice/set), and _utf8ToBytes/_bytesToUtf8 (MQTT
// topic/client-ID strings are UTF-8, length-prefixed the same general
// idea as an HTTP header, different exact encoding).
//
// This is a *broker* (server) - other MQTT clients CONNECT to it,
// SUBSCRIBE to topics, and PUBLISH messages that get routed to every
// other connected client whose subscription matches (supporting the
// real `+`/`#` wildcard rules) - a minimal Mosquitto/aedes, not an
// MQTT client library for talking to someone else's broker.
//
// Real, deliberate simplifications:
//   - QoS 0 only (fire-and-forget) - no QoS 1 (PUBACK-acknowledged) or
//     QoS 2 (four-way handshake) support. A SUBSCRIBE requesting QoS 1/2
//     is always granted QoS 0 instead, matching how a real broker is
//     allowed to respond (a broker may grant a *lower* QoS than
//     requested - it may never grant higher).
//   - No retained messages, no Will messages, no username/password
//     authentication (CONNECT's payload fields for these are never
//     parsed - not needed for a broker that always accepts).
//   - No persistent sessions - every CONNECT is treated as a fresh,
//     non-persistent one (Clean Session assumed true regardless of
//     what the client actually requested).
const net = require("net");
const { Buffer } = require("buffer");

const PACKET_TYPE = {
  CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4,
  SUBSCRIBE: 8, SUBACK: 9, UNSUBSCRIBE: 10, UNSUBACK: 11,
  PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14,
};

function concatBuffers(a, b) {
  const out = Buffer.alloc(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

// MQTT's "Remaining Length" field: a variable-length integer, 1-4
// bytes, 7 bits of value per byte with the 8th bit as a continuation
// flag - conceptually the same idea as UTF-8's own multi-byte encoding
// (more bytes needed = keep going), just MQTT's own specific bit
// layout, unrelated to UTF-8 itself.
function encodeRemainingLength(length) {
  const bytes = [];
  do {
    let byte = length % 128;
    length = Math.floor(length / 128);
    if (length > 0) byte |= 0x80;
    bytes.push(byte);
  } while (length > 0);
  return Buffer.from(bytes);
}

function decodeRemainingLength(buf, offset) {
  let multiplier = 1;
  let value = 0;
  let i = offset;
  while (true) {
    if (i >= buf.length) return null; // not enough bytes yet
    const byte = buf[i];
    value += (byte & 0x7f) * multiplier;
    i++;
    if ((byte & 0x80) === 0) break;
    multiplier *= 128;
    if (multiplier > 128 * 128 * 128) {
      throw new Error("mqtt: malformed remaining-length field (more than 4 bytes)");
    }
  }
  return { value, bytesUsed: i - offset };
}

// MQTT's own string encoding: a 2-byte big-endian length prefix
// followed by that many UTF-8 bytes - simpler than HTTP/WebSocket's own
// text framing (no delimiter search needed, the length is right there),
// but a real length limit of 65535 bytes per string as a direct
// consequence of the 2-byte field - not handled/enforced here, just
// inherent to the format.
function encodeMqttString(str) {
  const bytes = _utf8ToBytes(str);
  const out = Buffer.alloc(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function decodeMqttString(buf, offset) {
  const len = (buf[offset] << 8) | buf[offset + 1];
  const value = buf.slice(offset + 2, offset + 2 + len).toString();
  return { value, bytesUsed: 2 + len };
}

function encodePacket(packetType, flags, body) {
  const fixedHeaderByte = (packetType << 4) | (flags & 0x0f);
  const remainingLength = encodeRemainingLength(body.length);
  const out = Buffer.alloc(1 + remainingLength.length + body.length);
  out[0] = fixedHeaderByte;
  out.set(remainingLength, 1);
  out.set(body, 1 + remainingLength.length);
  return out;
}

// Extracts one complete packet off the front of `buf`, or returns null
// if either the remaining-length field itself or the body it describes
// hasn't fully arrived yet (both real possibilities - MQTT packets
// routinely span multiple TCP reads just like HTTP/WebSocket frames do).
function tryParsePacket(buf) {
  if (buf.length < 2) return null;
  const packetType = (buf[0] >> 4) & 0x0f;
  const flags = buf[0] & 0x0f;
  const lenInfo = decodeRemainingLength(buf, 1);
  if (!lenInfo) return null;
  const headerLen = 1 + lenInfo.bytesUsed;
  const totalLen = headerLen + lenInfo.value;
  if (buf.length < totalLen) return null;
  return {
    packetType,
    flags,
    body: buf.slice(headerLen, totalLen),
    rest: buf.slice(totalLen),
  };
}

function parseConnect(body) {
  let offset = 0;
  const protoName = decodeMqttString(body, offset);
  offset += protoName.bytesUsed;
  const protocolLevel = body[offset];
  offset += 1;
  const connectFlags = body[offset];
  offset += 1;
  const keepAlive = (body[offset] << 8) | body[offset + 1];
  offset += 2;
  const clientIdInfo = decodeMqttString(body, offset);
  // Will/username/password payload fields (present depending on
  // connectFlags) are deliberately never parsed - this broker doesn't
  // use any of them, and skipping them doesn't desync anything since
  // the packet's own total length was already established by
  // tryParsePacket() before this function ever saw the body.
  return { protocolLevel, connectFlags, keepAlive, clientId: clientIdInfo.value };
}

function encodeConnack(returnCode) {
  return encodePacket(PACKET_TYPE.CONNACK, 0, Buffer.from([0, returnCode]));
}

function parseSubscribe(body) {
  const packetId = (body[0] << 8) | body[1];
  let offset = 2;
  const subscriptions = [];
  while (offset < body.length) {
    const topicInfo = decodeMqttString(body, offset);
    offset += topicInfo.bytesUsed;
    const requestedQos = body[offset];
    offset += 1;
    subscriptions.push({ topic: topicInfo.value, requestedQos });
  }
  return { packetId, subscriptions };
}

function encodeSuback(packetId, count) {
  const body = Buffer.alloc(2 + count);
  body[0] = (packetId >> 8) & 0xff;
  body[1] = packetId & 0xff;
  // Every subscription is granted QoS 0, regardless of what was
  // requested - see this file's own header comment on why that's
  // spec-legal (a broker may grant a lower QoS than requested, never
  // higher).
  for (let i = 0; i < count; i++) body[2 + i] = 0;
  return encodePacket(PACKET_TYPE.SUBACK, 0, body);
}

// QoS 0 only, so no packet ID field in the variable header (that field
// only exists for QoS 1/2) - just the topic name followed immediately
// by the raw payload for the rest of the body.
function parsePublish(body) {
  const topicInfo = decodeMqttString(body, 0);
  const payload = body.slice(topicInfo.bytesUsed);
  return { topic: topicInfo.value, payload };
}

function encodePublish(topic, payload) {
  const topicBytes = encodeMqttString(topic);
  const payloadBytes = typeof payload === "string" ? _utf8ToBytes(payload) : payload;
  const body = Buffer.alloc(topicBytes.length + payloadBytes.length);
  body.set(topicBytes);
  body.set(payloadBytes, topicBytes.length);
  return encodePacket(PACKET_TYPE.PUBLISH, 0, body); // flags=0: QoS 0, DUP=0, RETAIN=0
}

// Real MQTT topic-matching rules: "+" matches exactly one level, "#"
// matches this level and everything after it (only legal as the final
// segment of a filter, not validated here), anything else must match
// literally.
function topicMatches(filter, topic) {
  const filterParts = filter.split("/");
  const topicParts = topic.split("/");
  for (let i = 0; i < filterParts.length; i++) {
    const part = filterParts[i];
    if (part === "#") return true;
    if (i >= topicParts.length) return false;
    if (part === "+") continue;
    if (part !== topicParts[i]) return false;
  }
  return filterParts.length === topicParts.length;
}

function createBroker() {
  const clients = new Map(); // socket -> { clientId, subscriptions: string[] }

  function handlePacket(socket, client, packetType, body) {
    if (packetType === PACKET_TYPE.CONNECT) {
      const info = parseConnect(body);
      client.clientId = info.clientId;
      socket.write(encodeConnack(0)); // 0 = connection accepted
    } else if (packetType === PACKET_TYPE.SUBSCRIBE) {
      const { packetId, subscriptions } = parseSubscribe(body);
      for (const sub of subscriptions) client.subscriptions.push(sub.topic);
      socket.write(encodeSuback(packetId, subscriptions.length));
    } else if (packetType === PACKET_TYPE.PUBLISH) {
      const { topic, payload } = parsePublish(body);
      for (const [otherSocket, otherClient] of clients) {
        if (otherClient.subscriptions.some((filter) => topicMatches(filter, topic))) {
          otherSocket.write(encodePublish(topic, payload));
        }
      }
    } else if (packetType === PACKET_TYPE.PINGREQ) {
      socket.write(encodePacket(PACKET_TYPE.PINGRESP, 0, Buffer.alloc(0)));
    } else if (packetType === PACKET_TYPE.DISCONNECT) {
      socket.end();
    }
    // PUBACK/UNSUBSCRIBE/UNSUBACK intentionally unhandled - see this
    // file's own header comment (QoS 0 only, no unsubscribe support).
  }

  return net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    const client = { clientId: null, subscriptions: [] };
    clients.set(socket, client);

    socket.on("data", (chunk) => {
      pending = concatBuffers(pending, chunk);
      let packet;
      while ((packet = tryParsePacket(pending))) {
        pending = packet.rest;
        handlePacket(socket, client, packet.packetType, packet.body);
      }
    });

    socket.on("close", () => {
      clients.delete(socket);
    });
  });
}

module.exports = { createBroker };
