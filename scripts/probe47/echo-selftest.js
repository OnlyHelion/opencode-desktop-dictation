"use strict";
// Standalone self-test for probe47/echo-server.js, using Node's built-in
// WebSocket client. Not part of the plugin folder. Run:
//   node echo-server.js 45677   (in one shell)
//   node echo-selftest.js       (in another)
// or just: node echo-selftest.js  (it spawns and kills the server itself)

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");

// Works from this notes folder (server under ./probe47/) and from the repo's
// scripts/probe47/ copy (server beside this file).
function findEchoServer() {
  const candidates = [
    path.join(__dirname, "echo-server.js"),
    path.join(__dirname, "probe47", "echo-server.js"),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error("echo-server.js not found next to echo-selftest.js");
  return found;
}

const PORT = 45677;

function makePattern(length, seed) {
  const out = new Uint8Array(length);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out[i] = (state >>> 16) & 0xff;
  }
  return out;
}

async function main() {
  const server = spawn(process.execPath, [findEchoServer(), String(PORT)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));

  // Wait for the listening line.
  await new Promise((resolve, reject) => {
    const onData = (d) => {
      if (String(d).includes("echo: listening")) {
        server.stdout.off("data", onData);
        resolve();
      }
    };
    server.stdout.on("data", onData);
    server.on("exit", (code) => reject(new Error(`server exited early: ${code}`)));
    setTimeout(() => reject(new Error("timeout waiting for listening")), 5000).unref();
  });

  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const messages = [];
  ws.onmessage = (event) => messages.push(event.data);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("ws error"));
    setTimeout(() => reject(new Error("ws open timeout")), 5000).unref();
  });
  console.log("[client] open");

  const sent = [
    { kind: "binary", bytes: makePattern(100, 1) },
    { kind: "binary", bytes: makePattern(300, 2) },
    { kind: "binary", bytes: makePattern(70000, 3) },
    { kind: "text", text: "probe47 self-test hello" },
  ];
  for (const frame of sent) {
    ws.send(
      frame.kind === "binary"
        ? frame.bytes.buffer.slice(
            frame.bytes.byteOffset,
            frame.bytes.byteOffset + frame.bytes.byteLength,
          )
        : frame.text,
    );
    // wait for one message back
    const before = messages.length;
    await new Promise((resolve, reject) => {
      const t = setInterval(() => {
        if (messages.length > before) {
          clearInterval(t);
          resolve();
        }
      }, 20);
      setTimeout(() => {
        clearInterval(t);
        reject(new Error("echo timeout"));
      }, 5000).unref();
    });
    const recv = messages[before];
    if (frame.kind === "binary") {
      let recvBytes;
      if (recv instanceof ArrayBuffer) recvBytes = new Uint8Array(recv);
      else if (recv && typeof recv.arrayBuffer === "function")
        recvBytes = new Uint8Array(await recv.arrayBuffer());
      else if (recv && recv.buffer)
        recvBytes = new Uint8Array(recv.buffer, recv.byteOffset, recv.byteLength);
      else recvBytes = new Uint8Array(0);
      const ok =
        recvBytes.length === frame.bytes.length && frame.bytes.every((b, i) => b === recvBytes[i]);
      console.log(
        `[client] binary len=${frame.bytes.length} echoedLen=${recvBytes.length} equal=${ok}`,
      );
      if (!ok) process.exitCode = 1;
    } else {
      const ok = recv === frame.text;
      console.log(`[client] text "${frame.text}" echoed="${recv}" equal=${ok}`);
      if (!ok) process.exitCode = 1;
    }
  }

  ws.close(1000, "self-test done");
  await new Promise((resolve) => setTimeout(resolve, 300));
  server.kill();
  console.log(process.exitCode ? "SELF-TEST FAILED" : "SELF-TEST PASSED");
}

main().catch((err) => {
  console.error(`SELF-TEST ERROR: ${err.message}`);
  process.exit(1);
});
