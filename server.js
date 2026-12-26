const express = require("express");
const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
// code -> { host: socketId, guest: socketId|null, created: ms, pids: {1,2}, results: {matchNo: {1: winner, 2: winner}} }
const rooms = new Map();

app.use(express.static(path.join(__dirname, "public")));
app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size, players: players.size }));

// ---------------------------------------------------------------- leaderboard storage
// Players are kept in memory and saved to Postgres when DATABASE_URL is set, otherwise to a JSON file.
// pid -> { name, rating, wins, losses, updated }
const players = new Map();
const DATA_FILE = path.join(process.env.DATA_DIR || __dirname, "leaderboard.json");
const START_RATING = 1000, K = 32;
let db = null, saveTimer = null;

async function initStore() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require("pg");
    const url = process.env.DATABASE_URL;
    db = new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
    await db.query("CREATE TABLE IF NOT EXISTS ic_players (id TEXT PRIMARY KEY, data JSONB NOT NULL)");
    const { rows } = await db.query("SELECT id, data FROM ic_players");
    for (const row of rows) players.set(row.id, row.data);
    console.log(`Leaderboard: Postgres (${players.size} players)`);
  } else {
    try {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      for (const [id, p] of Object.entries(raw)) players.set(id, p);
    } catch (err) {
      if (err.code !== "ENOENT") console.error("Could not read leaderboard file:", err.message);
    }
    console.log(`Leaderboard: file ${DATA_FILE} (${players.size} players)`);
  }
}

function persist(ids) {
  if (db) {
    for (const id of ids) {
      db.query("INSERT INTO ic_players (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data", [id, players.get(id)])
        .catch(err => console.error("Leaderboard save failed:", err.message));
    }
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + ".tmp";
    fs.writeFile(tmp, JSON.stringify(Object.fromEntries(players)), err => {
      if (err) return console.error("Leaderboard save failed:", err.message);
      fs.rename(tmp, DATA_FILE, err2 => { if (err2) console.error("Leaderboard save failed:", err2.message); });
    });
  }, 500);
}

const validPid = id => typeof id === "string" && /^[A-Za-z0-9_-]{12,48}$/.test(id);
function cleanName(raw) {
  const name = String(raw || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 16);
  return name || "Fighter";
}
function ranked() {
  return [...players.entries()]
    .filter(([, p]) => p.wins + p.losses > 0)
    .sort((a, b) => b[1].rating - a[1].rating || b[1].wins - a[1].wins);
}
function statsFor(pid) {
  const p = players.get(pid);
  if (!p) return { rating: START_RATING, wins: 0, losses: 0, rank: null };
  const rank = ranked().findIndex(([id]) => id === pid) + 1;
  return { rating: p.rating, wins: p.wins, losses: p.losses, rank: rank || null };
}
function getOrCreate(pid, name) {
  let p = players.get(pid);
  if (!p) { p = { name, rating: START_RATING, wins: 0, losses: 0, updated: Date.now() }; players.set(pid, p); }
  return p;
}
// Elo: beating a higher-rated rival earns more points than beating a lower-rated one.
function recordMatch(winPid, winName, losePid, loseName) {
  const w = getOrCreate(winPid, winName), l = getOrCreate(losePid, loseName);
  const expected = 1 / (1 + Math.pow(10, (l.rating - w.rating) / 400));
  const delta = Math.max(1, Math.round(K * (1 - expected)));
  w.rating += delta; l.rating -= delta;
  w.wins++; l.losses++;
  w.name = winName; l.name = loseName;
  w.updated = l.updated = Date.now();
  persist([winPid, losePid]);
  return delta;
}

app.get("/api/leaderboard", (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  const list = ranked();
  const me = String(req.query.me || "");
  const top = list.slice(0, 50).map(([id, p], i) => ({ rank: i + 1, name: p.name, rating: p.rating, wins: p.wins, losses: p.losses, you: id === me }));
  const myIndex = validPid(me) ? list.findIndex(([id]) => id === me) : -1;
  const mine = myIndex >= 50 ? { rank: myIndex + 1, name: list[myIndex][1].name, rating: list[myIndex][1].rating, wins: list[myIndex][1].wins, losses: list[myIndex][1].losses, you: true } : null;
  res.json({ top, mine, total: list.length });
});

// ---------------------------------------------------------------- rooms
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
  socket.data.name = "Fighter";

  // Identify the player for the leaderboard. The pid is a random secret kept in the browser.
  socket.on("hello", (info, cb) => {
    const pid = info && info.id;
    socket.data.pid = validPid(pid) ? pid : null;
    socket.data.name = cleanName(info && info.name);
    const p = socket.data.pid && players.get(socket.data.pid);
    if (p && p.name !== socket.data.name) { p.name = socket.data.name; persist([socket.data.pid]); }
    if (typeof cb === "function") cb(socket.data.pid ? statsFor(socket.data.pid) : null);
  });

  socket.on("create", cb => {
    if (typeof cb !== "function") return;
    leaveRoom(socket);
    const code = makeCode();
    rooms.set(code, { host: socket.id, guest: null, created: Date.now(), results: {} });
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
    const host = io.sockets.sockets.get(room.host);
    room.pids = { 1: host && host.data.pid, 2: socket.data.pid };
    room.names = { 1: host ? host.data.name : "Fighter", 2: socket.data.name };
    io.to(room.host).emit("paired", { player: 1, code, rival: room.names[2] });
    socket.emit("paired", { player: 2, code, rival: room.names[1] });
  });

  // Both players report the winner; it only counts for the leaderboard when the reports agree.
  socket.on("matchResult", info => {
    const code = socket.data.room, room = code && rooms.get(code);
    if (!room || !room.pids || !info) return;
    const n = Number(info.n), w = Number(info.w);
    if (!Number.isInteger(n) || n < 1 || n > 1000 || ![1, 2].includes(w)) return;
    const me = socket.id === room.host ? 1 : socket.id === room.guest ? 2 : 0;
    if (!me) return;
    const r = room.results[n] || (room.results[n] = {});
    if (r.done || r[me]) return;
    r[me] = w;
    if (!r[1] || !r[2]) return;
    r.done = true;
    const { pids, names } = room;
    if (r[1] !== r[2] || !pids[1] || !pids[2] || pids[1] === pids[2]) return;
    const winner = r[1], loser = 3 - winner;
    const delta = recordMatch(pids[winner], names[winner], pids[loser], names[loser]);
    for (const no of [1, 2]) {
      const s = io.sockets.sockets.get(no === 1 ? room.host : room.guest);
      if (s) s.emit("rated", { ...statsFor(pids[no]), delta: no === winner ? delta : -delta });
    }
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
initStore()
  .catch(err => { db = null; console.error("Leaderboard storage failed to load, continuing without saved data:", err.message); })
  .finally(() => server.listen(port, () => console.log(`IRON CLASH server running at http://localhost:${port}`)));
