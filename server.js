const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
// code -> { host: socketId, guest: socketId|null, created: ms }
const rooms = new Map();

app.use(express.static(path.join(__dirname, "public")));
app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size }));

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do { code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join(""); }
  while (rooms.has(code));
  return code;
}

// Closing a room tells whoever is left behind, then frees the code.
function leaveRoom(socket) {
  const code = socket.data.room;
  if (!code) return;
  socket.data.room = null;
  socket.leave(code);
  const room = rooms.get(code);
  if (!room) return;
  rooms.delete(code);
  for (const id of [room.host, room.guest]) {
    if (!id || id === socket.id) continue;
    const other = io.sockets.sockets.get(id);
    if (!other) continue;
    other.data.room = null;
    other.leave(code);
    other.emit("opponentLeft");
  }
}

io.on("connection", socket => {
  socket.on("create", cb => {
    if (typeof cb !== "function") return;
    leaveRoom(socket);
    const code = makeCode();
    rooms.set(code, { host: socket.id, guest: null, created: Date.now() });
    socket.data.room = code;
    socket.join(code);
    cb({ code });
  });

  socket.on("join", (raw, cb) => {
    if (typeof cb !== "function") return;
    const code = String(raw || "").trim().toUpperCase().slice(0, 8);
    const room = rooms.get(code);
    if (!room) return cb({ error: "Room not found. Check the code." });
    if (room.host === socket.id) return cb({ error: "That's your own room. Send the code to a friend!" });
    if (room.guest) return cb({ error: "That room is already full." });
    leaveRoom(socket);
    room.guest = socket.id;
    socket.data.room = code;
    socket.join(code);
    cb({ code });
    io.to(room.host).emit("paired", { player: 1, code });
    socket.emit("paired", { player: 2, code });
  });

  // Game messages (round flow, hit results) and fighter snapshots are relayed to the other player.
  socket.on("m", msg => {
    const code = socket.data.room;
    if (code && msg && typeof msg === "object") socket.to(code).emit("m", msg);
  });
  socket.on("s", snap => {
    const code = socket.data.room;
    if (code && snap && typeof snap === "object") socket.to(code).emit("s", snap);
  });

  socket.on("latency", cb => { if (typeof cb === "function") cb(); });
  socket.on("leave", () => leaveRoom(socket));
  socket.on("disconnect", () => leaveRoom(socket));
});

// Drop rooms nobody joined within 30 minutes.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.guest || now - room.created < 30 * 60 * 1000) continue;
    const host = io.sockets.sockets.get(room.host);
    if (host) { host.data.room = null; host.leave(code); host.emit("roomExpired"); }
    rooms.delete(code);
  }
}, 60 * 1000).unref();

const port = process.env.PORT || 3000;
server.listen(port, () => console.log(`IRON CLASH server running at http://localhost:${port}`));
