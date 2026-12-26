const express = require("express");
const http = require("http");
const fs = require("fs");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static(path.join(__dirname, "public"), {
  // The service worker must always be re-checked so app updates reach installed copies.
  setHeaders(res, file) { if (file.endsWith("sw.js")) res.set("Cache-Control", "no-cache"); }
}));
app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size, players: players.size, online: online.size }));

// ---------------------------------------------------------------- player storage
// Players are kept in memory and saved to Postgres when DATABASE_URL is set, otherwise to a JSON file.
// pid -> { name, rating, wins, losses, code, friends: [pid], updated }
const players = new Map();
const codes = new Map(); // friend code -> pid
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
    console.log(`Players: Postgres (${players.size})`);
  } else {
    try {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      for (const [id, p] of Object.entries(raw)) players.set(id, p);
    } catch (err) {
      if (err.code !== "ENOENT") console.error("Could not read player file:", err.message);
    }
    console.log(`Players: file ${DATA_FILE} (${players.size})`);
  }
  // Records saved before friends existed need a friend code and list.
  const upgraded = [];
  for (const [id, p] of players) {
    if (!Array.isArray(p.friends)) p.friends = [];
    if (!p.code || codes.has(p.code)) { p.code = newFriendCode(); upgraded.push(id); }
    codes.set(p.code, id);
  }
  if (upgraded.length) persist(upgraded);
}

function persist(ids) {
  if (db) {
    for (const id of ids) {
      if (!players.has(id)) continue;
      db.query("INSERT INTO ic_players (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data", [id, players.get(id)])
        .catch(err => console.error("Player save failed:", err.message));
    }
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + ".tmp";
    fs.writeFile(tmp, JSON.stringify(Object.fromEntries(players)), err => {
      if (err) return console.error("Player save failed:", err.message);
      fs.rename(tmp, DATA_FILE, err2 => { if (err2) console.error("Player save failed:", err2.message); });
    });
  }, 500);
}

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const randomCode = n => Array.from({ length: n }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join("");
function newFriendCode() {
  let code;
  do code = randomCode(6); while (codes.has(code));
  return code;
}
const validPid = id => typeof id === "string" && /^[A-Za-z0-9_-]{12,48}$/.test(id);
function cleanName(raw) {
  const name = String(raw || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 16);
  return name || "Fighter";
}
function getOrCreate(pid, name) {
  let p = players.get(pid);
  if (!p) {
    p = { name, rating: START_RATING, wins: 0, losses: 0, code: newFriendCode(), friends: [], updated: Date.now() };
    players.set(pid, p);
    codes.set(p.code, pid);
    persist([pid]);
  }
  return p;
}

// ---------------------------------------------------------------- leaderboard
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
// Elo: beating a higher-rated rival earns more points than beating a lower-rated one.
function recordMatch(winPid, losePid) {
  const w = players.get(winPid), l = players.get(losePid);
  if (!w || !l) return 0;
  const expected = 1 / (1 + Math.pow(10, (l.rating - w.rating) / 400));
  const delta = Math.max(1, Math.round(K * (1 - expected)));
  w.rating += delta; l.rating -= delta;
  w.wins++; l.losses++;
  w.updated = l.updated = Date.now();
  persist([winPid, losePid]);
  return delta;
}
app.get("/api/leaderboard", (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  const list = ranked();
  const me = String(req.query.me || "");
  const row = ([id, p], i) => ({ rank: i + 1, name: p.name, rating: p.rating, wins: p.wins, losses: p.losses, you: id === me });
  const top = list.slice(0, 50).map(row);
  const myIndex = validPid(me) ? list.findIndex(([id]) => id === me) : -1;
  res.json({ top, mine: myIndex >= 50 ? row(list[myIndex], myIndex) : null, total: list.length });
});

// ---------------------------------------------------------------- presence & friends
const online = new Map(); // pid -> Set<socket>
const STATUS_ORDER = ["playing", "lobby", "queue", "menu"];
function presence(pid) {
  const set = online.get(pid);
  if (!set || !set.size) return { online: false, status: "offline" };
  let best = "menu";
  for (const s of set) {
    const st = s.data.status || "menu";
    if (STATUS_ORDER.indexOf(st) < STATUS_ORDER.indexOf(best)) best = st;
  }
  return { online: true, status: best };
}
function friendList(pid) {
  const p = players.get(pid);
  if (!p) return [];
  return p.friends.filter(id => players.has(id))
    .map(id => ({ code: players.get(id).code, name: players.get(id).name, ...presence(id) }))
    .sort((a, b) => b.online - a.online || a.name.localeCompare(b.name));
}
function pushFriends(pid) {
  const set = online.get(pid);
  if (!set) return;
  const list = friendList(pid);
  for (const s of set) s.emit("friends", list);
}
function notifyFriendsOf(pid) {
  const p = players.get(pid);
  if (p) for (const f of p.friends) pushFriends(f);
}
function setStatus(socket, status) {
  socket.data.status = status;
  if (socket.data.pid) notifyFriendsOf(socket.data.pid);
}

// ---------------------------------------------------------------- rooms
// code -> { code, fmt, quick, host: socketId, players: Map<socketId, {sid, slot, pid, name}>, started, slots, results, created }
// Slots: 1v1 uses 0 (left team) and 1 (right team); 2v2 uses 0,1 (left team) and 2,3 (right team).
const rooms = new Map();
const CAP = { "1v1": 2, "2v2": 4 };
const fmtOf = v => (v === "2v2" ? "2v2" : "1v1");

function makeRoom(fmt, quick) {
  let code;
  do code = randomCode(5); while (rooms.has(code));
  const room = { code, fmt, quick, host: null, players: new Map(), started: false, slots: null, results: {}, created: Date.now() };
  rooms.set(code, room);
  return room;
}
function freeSlot(room) {
  const used = new Set([...room.players.values()].map(p => p.slot));
  for (let i = 0; i < CAP[room.fmt]; i++) if (!used.has(i)) return i;
  return -1;
}
function addPlayer(room, socket, slot) {
  leaveRoom(socket);
  leaveQueue(socket);
  room.players.set(socket.id, { sid: socket.id, slot, pid: socket.data.pid, name: socket.data.name });
  if (!room.host) room.host = socket.id;
  socket.data.room = room.code;
  socket.join(room.code);
}
function broadcastLobby(room) {
  const host = room.players.get(room.host);
  const list = [...room.players.values()].map(p => ({ slot: p.slot, name: p.name }));
  for (const p of room.players.values()) {
    const s = io.sockets.sockets.get(p.sid);
    if (s) s.emit("lobby", { code: room.code, fmt: room.fmt, you: p.slot, host: host ? host.slot : 0, players: list });
  }
}
// Empty slots are filled with CPU fighters, which the host's game runs.
function startRoom(room) {
  room.started = true;
  const bySlot = {};
  for (const p of room.players.values()) bySlot[p.slot] = p;
  room.slots = bySlot;
  const slots = [];
  let bots = 0;
  for (let i = 0; i < CAP[room.fmt]; i++) slots.push(bySlot[i] ? { slot: i, name: bySlot[i].name } : { slot: i, name: `CPU ${++bots}`, bot: true });
  const hostSlot = room.players.get(room.host).slot;
  for (const p of room.players.values()) {
    const s = io.sockets.sockets.get(p.sid);
    if (!s) continue;
    s.emit("start", { code: room.code, fmt: room.fmt, quick: room.quick, you: p.slot, host: hostSlot, slots });
    setStatus(s, "playing");
  }
}
function leaveRoom(socket) {
  const code = socket.data.room;
  if (!code) return;
  socket.data.room = null;
  socket.leave(code);
  const room = rooms.get(code);
  if (!room) return;
  const me = room.players.get(socket.id);
  room.players.delete(socket.id);
  if (room.host === socket.id || room.players.size === 0) {
    // Without the host nobody runs the round timer or CPU fighters, so the room closes.
    rooms.delete(code);
    for (const p of room.players.values()) {
      const other = io.sockets.sockets.get(p.sid);
      if (!other) continue;
      other.data.room = null;
      other.leave(code);
      other.emit("hostLeft", { name: me ? me.name : "The host" });
      setStatus(other, "menu");
    }
  } else if (room.started) {
    io.to(code).emit("playerLeft", { slot: me.slot, name: me.name });
  } else {
    broadcastLobby(room);
  }
}

// ---------------------------------------------------------------- quick match
const queues = { "1v1": [], "2v2": [] };
const QUICK_FILL_MS = 15000; // a 2v2 search fills with CPUs after this long if at least 2 people are waiting
function leaveQueue(socket) {
  for (const q of Object.values(queues)) {
    const i = q.findIndex(e => e.sid === socket.id);
    if (i >= 0) q.splice(i, 1);
  }
}
function startQuick(fmt, entries) {
  const room = makeRoom(fmt, true);
  const slots = [...Array(CAP[fmt]).keys()].sort(() => Math.random() - 0.5);
  entries.forEach((e, i) => {
    const s = io.sockets.sockets.get(e.sid);
    if (s) addPlayer(room, s, slots[i]);
  });
  if (room.players.size < 2) {
    // Someone vanished at the last moment; put whoever is left back in line.
    rooms.delete(room.code);
    for (const p of room.players.values()) {
      const s = io.sockets.sockets.get(p.sid);
      if (s) { s.data.room = null; s.leave(room.code); queues[fmt].unshift({ sid: s.id, t: Date.now() }); }
    }
    return;
  }
  startRoom(room);
}
function tryMatch() {
  for (const fmt of ["1v1", "2v2"]) {
    const q = queues[fmt];
    for (let i = q.length - 1; i >= 0; i--) if (!io.sockets.sockets.get(q[i].sid)) q.splice(i, 1);
    const need = CAP[fmt];
    while (q.length >= need) startQuick(fmt, q.splice(0, need));
    if (fmt === "2v2" && q.length >= 2 && Date.now() - q[0].t > QUICK_FILL_MS) startQuick(fmt, q.splice(0, q.length));
    for (const e of q) {
      const s = io.sockets.sockets.get(e.sid);
      if (s) s.emit("queue", { fmt, n: q.length, need, fillIn: fmt === "2v2" ? Math.max(0, Math.ceil((QUICK_FILL_MS - (Date.now() - q[0].t)) / 1000)) : null });
    }
  }
}
setInterval(tryMatch, 1000).unref();

// ---------------------------------------------------------------- sockets
io.on("connection", socket => {
  socket.data.name = "Fighter";
  socket.data.status = "menu";

  // Identify the player. The pid is a random secret kept in the browser; the friend code is public.
  socket.on("hello", (info, cb) => {
    const pid = info && validPid(info.id) ? info.id : null;
    const name = cleanName(info && info.name);
    if (socket.data.pid && socket.data.pid !== pid) {
      const old = online.get(socket.data.pid);
      if (old) { old.delete(socket); if (!old.size) online.delete(socket.data.pid); }
      notifyFriendsOf(socket.data.pid);
    }
    socket.data.pid = pid;
    socket.data.name = name;
    let stats = null;
    if (pid) {
      const p = getOrCreate(pid, name);
      if (p.name !== name) { p.name = name; persist([pid]); }
      if (!online.has(pid)) online.set(pid, new Set());
      online.get(pid).add(socket);
      stats = { ...statsFor(pid), code: p.code };
      pushFriends(pid);
      notifyFriendsOf(pid);
    }
    if (typeof cb === "function") cb(stats);
  });

  socket.on("friendAdd", (raw, cb) => {
    if (typeof cb !== "function") return;
    const pid = socket.data.pid;
    if (!pid) return cb({ error: "Still connecting. Try again in a moment." });
    const fid = codes.get(String(raw || "").trim().toUpperCase());
    if (!fid) return cb({ error: "No player has that friend code." });
    if (fid === pid) return cb({ error: "That's your own friend code!" });
    const p = players.get(pid), f = players.get(fid);
    if (p.friends.includes(fid)) return cb({ error: `${f.name} is already your friend.` });
    if (p.friends.length >= 100) return cb({ error: "Your friend list is full." });
    p.friends.push(fid);
    if (!f.friends.includes(pid)) f.friends.push(pid);
    persist([pid, fid]);
    cb({ ok: true, name: f.name });
    pushFriends(pid);
    pushFriends(fid);
  });

  socket.on("friendRemove", raw => {
    const pid = socket.data.pid, fid = codes.get(String(raw || "").trim().toUpperCase());
    if (!pid || !fid) return;
    const p = players.get(pid), f = players.get(fid);
    p.friends = p.friends.filter(id => id !== fid);
    if (f) f.friends = f.friends.filter(id => id !== pid);
    persist([pid, fid]);
    pushFriends(pid);
    pushFriends(fid);
  });

  socket.on("invite", (raw, cb) => {
    if (typeof cb !== "function") return;
    const pid = socket.data.pid, fid = codes.get(String(raw || "").trim().toUpperCase());
    if (!pid || !fid || !players.get(pid).friends.includes(fid)) return cb({ error: "You can only invite friends." });
    const room = rooms.get(socket.data.room);
    if (!room || room.started || room.quick) return cb({ error: "Create a room first." });
    if (freeSlot(room) < 0) return cb({ error: "Your room is full." });
    const set = online.get(fid);
    if (!set || !set.size) return cb({ error: `${players.get(fid).name} is offline.` });
    for (const s of set) s.emit("invited", { from: socket.data.name, room: room.code, fmt: room.fmt });
    cb({ ok: true });
  });

  socket.on("create", (a, b) => {
    const cb = typeof a === "function" ? a : b;
    if (typeof cb !== "function") return;
    const room = makeRoom(fmtOf(a), false);
    addPlayer(room, socket, 0);
    setStatus(socket, "lobby");
    cb({ code: room.code });
    broadcastLobby(room);
  });

  socket.on("join", (raw, cb) => {
    if (typeof cb !== "function") return;
    const code = String(raw || "").trim().toUpperCase().slice(0, 8);
    const room = rooms.get(code);
    if (!room || room.quick) return cb({ error: "Room not found. Check the code." });
    if (room.players.has(socket.id)) return cb({ error: "You're already in that room." });
    if (room.started) return cb({ error: "That match has already started." });
    const slot = freeSlot(room);
    if (slot < 0) return cb({ error: "That room is full." });
    addPlayer(room, socket, slot);
    setStatus(socket, "lobby");
    cb({ code });
    broadcastLobby(room);
  });

  socket.on("setFmt", raw => {
    const room = rooms.get(socket.data.room), fmt = fmtOf(raw);
    if (!room || room.host !== socket.id || room.started || room.fmt === fmt) return;
    if (CAP[fmt] < room.players.size) return;
    // Moving between formats keeps the teams: 1v1 slot 1 is the right team, which is slots 2-3 in 2v2.
    for (const p of room.players.values()) p.slot = fmt === "2v2" ? (p.slot === 1 ? 2 : p.slot) : (p.slot >= 2 ? 1 : 0);
    const used = new Set();
    for (const p of room.players.values()) {
      while (used.has(p.slot)) p.slot = (p.slot + 1) % CAP[fmt];
      used.add(p.slot);
    }
    room.fmt = fmt;
    broadcastLobby(room);
  });

  socket.on("switchSlot", raw => {
    const room = rooms.get(socket.data.room), slot = Number(raw);
    if (!room || room.started || !Number.isInteger(slot) || slot < 0 || slot >= CAP[room.fmt]) return;
    if ([...room.players.values()].some(p => p.slot === slot)) return;
    room.players.get(socket.id).slot = slot;
    broadcastLobby(room);
  });

  socket.on("start", cb => {
    const room = rooms.get(socket.data.room);
    const reply = typeof cb === "function" ? cb : () => {};
    if (!room || room.host !== socket.id || room.started) return reply({ error: "Only the host can start." });
    if (room.players.size < 2) return reply({ error: "You need at least one friend in the room." });
    startRoom(room);
    reply({ ok: true });
  });

  socket.on("quick", (raw, cb) => {
    const fmt = fmtOf(raw);
    leaveRoom(socket);
    leaveQueue(socket);
    queues[fmt].push({ sid: socket.id, t: Date.now() });
    setStatus(socket, "queue");
    if (typeof cb === "function") cb({ ok: true });
    tryMatch();
  });
  socket.on("quickCancel", () => { leaveQueue(socket); setStatus(socket, "menu"); });

  // Both players of a 1v1 report the winning side; it only counts for the leaderboard when the reports agree.
  socket.on("matchResult", info => {
    const room = rooms.get(socket.data.room);
    if (!room || !room.started || room.fmt !== "1v1" || !info) return;
    const n = Number(info.n), w = Number(info.w);
    if (!Number.isInteger(n) || n < 1 || n > 1000 || ![0, 1].includes(w)) return;
    const me = room.players.get(socket.id);
    if (!me) return;
    const r = room.results[n] || (room.results[n] = {});
    if (r.done || r[me.slot] != null) return;
    r[me.slot] = w;
    if (r[0] == null || r[1] == null) return;
    r.done = true;
    const a = room.slots[0], b = room.slots[1];
    if (r[0] !== r[1] || !a || !b || !a.pid || !b.pid || a.pid === b.pid) return;
    const winner = room.slots[r[0]], loser = room.slots[1 - r[0]];
    const delta = recordMatch(winner.pid, loser.pid);
    for (const p of [winner, loser]) {
      const s = io.sockets.sockets.get(p.sid);
      if (s) s.emit("rated", { ...statsFor(p.pid), delta: p === winner ? delta : -delta });
    }
  });

  // Game messages (round flow, hit results) and fighter snapshots are relayed to everyone else in the room.
  socket.on("m", msg => {
    const code = socket.data.room;
    if (code && msg && typeof msg === "object") socket.to(code).emit("m", msg);
  });
  socket.on("s", snap => {
    const code = socket.data.room;
    if (code && snap && typeof snap === "object") socket.to(code).emit("s", snap);
  });

  socket.on("latency", cb => { if (typeof cb === "function") cb(); });
  socket.on("leave", () => { leaveRoom(socket); setStatus(socket, "menu"); });
  socket.on("disconnect", () => {
    leaveRoom(socket);
    leaveQueue(socket);
    const pid = socket.data.pid, set = pid && online.get(pid);
    if (set) { set.delete(socket); if (!set.size) online.delete(pid); notifyFriendsOf(pid); }
  });
});

// Close lobbies nobody started within 30 minutes.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.started || now - room.created < 30 * 60 * 1000) continue;
    for (const p of room.players.values()) {
      const s = io.sockets.sockets.get(p.sid);
      if (s) { s.data.room = null; s.leave(code); s.emit("roomExpired"); setStatus(s, "menu"); }
    }
    rooms.delete(code);
  }
}, 60 * 1000).unref();

const port = process.env.PORT || 3000;
initStore()
  .catch(err => { db = null; console.error("Player storage failed to load, continuing without saved data:", err.message); })
  .finally(() => server.listen(port, () => console.log(`IRON CLASH server running at http://localhost:${port}`)));
