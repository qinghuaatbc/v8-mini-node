// Real Node's lib/net.js wraps a thin C++ TCP binding in a proper API -
// this is that, at a much smaller scale. The raw primitives underneath
// (_tcpListen/_onTcpData/_onTcpClose/_tcpWrite - integer connection and
// server ids, real per-server callbacks on the C++ side as of the
// multi-server fix) are still plain globals from main.cc, not something
// this file requires - see main.cc's comment on why (no way to make a
// V8 global "private" to one built-in module without more machinery
// than this project builds).
const { EventEmitter } = require("events");
const { Buffer } = require("buffer");

// Both directions cross the string<->bytes boundary right here, in
// exactly one place, so nothing above this file (http.js, a websocket
// module, user code) has to think about it:
//   - write(): accepts a plain string OR real bytes (Buffer/Uint8Array)
//     - a caller writing text (http.js's headers, an echo server) never
//     needs to know the wire format underneath is bytes, and never
//     needs to convert anything by hand.
//   - incoming data: always wrapped as a real Buffer (not the bare
//     Uint8Array _onTcpData hands back) before reaching JS - Buffer's
//     own toString() override is what keeps `buffer += chunk`-style code
//     (http.js's header/body accumulation) working completely unchanged
//     even though the underlying representation is now bytes, not a
//     string. A binary-protocol caller (WebSocket framing, MQTT packet
//     parsing) just doesn't call .toString() and works with the same
//     Buffer's raw bytes directly instead.
function toBytes(data) {
  return typeof data === "string" ? _utf8ToBytes(data) : data;
}

// Matches real Node's net.createServer(onConnection) shape closely
// enough to be recognizable. Each server now gets its own connection
// bookkeeping and its own on_connection/on_data/on_close on the C++
// side (a server id, returned by _tcpListen and threaded through to
// _onTcpData/_onTcpClose) - previously all of that was one single
// global set of callbacks shared by *every* server, so running two
// net.createServer()s (an HTTP server and a WebSocket server, say) in
// the same process silently broke the first one the moment the second
// called .listen() - confirmed as a real, reproducible bug (curl
// against the first server got no response at all once a second
// server started), not a hypothetical - see main.cc's ListenServer
// comment for the fuller story.
function createServer(onConnection) {
  const sockets = new Map();
  const server = new EventEmitter();

  server.listen = function (port) {
    const serverId = _tcpListen(port, (id) => {
      const socket = new EventEmitter();
      socket.id = id;
      socket.write = (data) => _tcpWrite(id, toBytes(data));
      // Both close the connection from the server's side (see main.cc's
      // TcpClose comment for why this didn't exist before - only the
      // *client* disconnecting could end a connection until now).
      // .destroy() is just .end() with no final data, matching real
      // Node's own distinction closely enough for this project's needs.
      socket.end = (data) => {
        if (data) socket.write(data);
        _tcpClose(id);
      };
      socket.destroy = () => _tcpClose(id);
      sockets.set(id, socket);
      if (onConnection) onConnection(socket);
      server.emit("connection", socket);
    });

    _onTcpData(serverId, (id, bytes) => {
      const socket = sockets.get(id);
      if (socket) socket.emit("data", Buffer.from(bytes));
    });
    _onTcpClose(serverId, (id) => {
      const socket = sockets.get(id);
      if (socket) {
        socket.emit("close");
        sockets.delete(id);
      }
    });

    return server;
  };

  return server;
}

module.exports = { createServer };
