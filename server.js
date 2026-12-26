const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
const rooms = new Map();

app.use(express.static(path.join(__dirname, "public")));
app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size }));

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do { code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random()*chars.length)]).join(""); }
  while (rooms.has(code));
  return code;
}

io.on("connection", socket => {
  socket.on("createRoom", () => {
    const code = makeCode();
    rooms.set(code, { players: [socket.id] });
    socket.data.room = code;
    socket.data.player = 1;
    socket.join(code);
    socket.emit("waiting", { code, player: 1 });
  });

  socket.on("joinRoom", code => {
    code = String(code || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return socket.emit("roomError", { message: "Room not found. Check the code and try again." });
    if (room.players.length >= 2) return socket.emit("roomError", { message: "That room is already full." });
    room.players.push(socket.id);
    socket.data.room = code;
    socket.data.player = 2;
    socket.join(code);
    socket.emit("joined", { code, player: 2 });
    const first = io.sockets.sockets.get(room.players[0]);
    if (first) first.emit("ready", { code, player: 1 });
  });

  socket.on("state", state => {
    if (!socket.data.room || ![...rooms.keys()].includes(socket.data.room)) return;
    socket.to(socket.data.room).emit("state", { player: socket.data.player, state });
  });

  socket.on("hit", hit => {
    if (!socket.data.room || ![1,2].includes(hit?.target)) return;
    const damage = Math.max(0, Math.min(20, Number(hit.damage) || 0));
    socket.to(socket.data.room).emit("hit", { target: hit.target, damage });
  });

  socket.on("disconnect", () => {
    const code = socket.data.room;
    if (!code || !rooms.has(code)) return;
    socket.to(code).emit("opponentLeft");
    rooms.delete(code);
  });
});

const port = process.env.PORT || 3000;
server.listen(port, () => console.log(`IRON CLASH online server running at http://localhost:${port}`));
