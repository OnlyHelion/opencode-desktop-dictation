"use strict";
// probe47 echo server: a minimal WebSocket echo server in plain Node (no deps),
// spawned by the app half via Process.Spawn. It answers the spec's WebSocket
// loopback question: does ws://127.0.0.1:<port> from the host's WebSocket
// service complete a handshake, and do binary frames round-trip?
//
// Usage: node echo-server.js <port>
// Every frame is logged to stdout (the host scrapes it line-buffered through
// ProcessHandle.Output), then echoed back with the same opcode.

const net = require("net");
const crypto = require("crypto");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port <= 0) {
  console.log("echo: error usage: node echo-server.js <port>");
  process.exit(2);
}

function log(line) {
  console.log(line);
}

function checksum(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) >>> 0;
  return sum;
}

function encodeFrame(opcode, payload) {
  // Server-to-client frames are never masked.
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, payload]);
}

const server = net.createServer((socket) => {
  let buffer = Buffer.alloc(0);
  let handshakeDone = false;
  log(`echo: connected ${socket.remoteAddress}:${socket.remotePort}`);

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!handshakeDone) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return; // wait for the full header block
      const head = buffer.subarray(0, end).toString("utf8");
      buffer = buffer.subarray(end + 4);
      const lines = head.split("\r\n");
      const requestLine = lines[0] || "";
      const headers = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      const key = headers["sec-websocket-key"];
      const upgrade = (headers["upgrade"] || "").toLowerCase();
      if (!key || upgrade !== "websocket") {
        log(
          `echo: handshake rejected (upgrade=${upgrade || "none"} key=${key ? "yes" : "no"}) request="${requestLine}"`,
        );
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }
      const accept = crypto
        .createHash("sha1")
        .update(key + WS_GUID)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      handshakeDone = true;
      log("echo: handshake ok (101)");
    }
    // Frame loop: parse as many complete frames as the buffer holds.
    for (;;) {
      if (buffer.length < 2) return;
      const b0 = buffer[0];
      const b1 = buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < offset + 2) return;
        len = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (buffer.length < offset + 8) return;
        const big = buffer.readBigUInt64BE(offset);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
          log("echo: error frame length beyond safe integer");
          socket.destroy();
          return;
        }
        len = Number(big);
        offset += 8;
      }
      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buffer.length < offset + len) return; // wait for the full payload
      const payload = Buffer.from(buffer.subarray(offset, offset + len)); // copy: subarray would alias the shared buffer
      buffer = buffer.subarray(offset + len);
      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      }

      if (opcode === 0x8) {
        // close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        log(`echo: close code=${code} reason="${reason}"`);
        socket.write(encodeFrame(0x8, payload));
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        // ping -> pong, same payload
        log(`echo: ping len=${payload.length}`);
        socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) {
        log(`echo: pong (unsolicited) len=${payload.length}`);
        continue;
      }
      if (opcode === 0x1) {
        const text = payload.toString("utf8");
        const preview = text.length > 80 ? text.slice(0, 80) + "..." : text;
        log(`echo: frame text len=${payload.length} preview="${preview.replace(/[\r\n]+/g, " ")}"`);
        socket.write(encodeFrame(0x1, payload));
        log(`echo: echoed text len=${payload.length}`);
        continue;
      }
      if (opcode === 0x2) {
        log(`echo: frame binary len=${payload.length} checksum=${checksum(payload)}`);
        socket.write(encodeFrame(0x2, payload));
        log(`echo: echoed binary len=${payload.length}`);
        continue;
      }
      log(
        `echo: unsupported opcode=${opcode} len=${payload.length} (fragmented or unknown; probe sends single frames)`,
      );
    }
  });

  socket.on("error", (err) => {
    log(`echo: socket error ${err.message}`);
  });
  socket.on("close", () => {
    log("echo: disconnected");
  });
});

server.on("error", (err) => {
  log(`echo: error ${err.message}`);
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  log(`echo: listening port=${port}`);
});

process.on("SIGINT", () => {
  log("echo: sigint, exiting");
  process.exit(0);
});
