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
// pid -> { name, ranks: { ones|twos|powers: { mmr, rw, rl, peak } }, code, friends: [pid], updated }  (rw/rl = ranked wins/losses)
const players = new Map();
const codes = new Map(); // friend code -> pid
const DATA_FILE = path.join(process.env.DATA_DIR || __dirname, "leaderboard.json");
// Ranked MMR: everyone starts at 0 (Bronze I). Divisions are defined on the client; the server only tracks MMR.
const K_RANKED = 24, MIN_BOT_WIN_MS = 15000;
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
  // Records saved before friends/ranked existed need a friend code, list and ranked fields.
  const upgraded = [];
  for (const [id, p] of players) {
    if (!Array.isArray(p.friends)) p.friends = [];
    // Before ranked playlists existed there was a single rank; it becomes the 1s rank.
    if (!p.ranks) { p.ranks = { ones: { mmr: p.mmr || 0, rw: p.rw || 0, rl: p.rl || 0, peak: p.peak || 0 } }; delete p.mmr; delete p.rw; delete p.rl; delete p.peak; upgraded.push(id); }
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
// Cosmetics are chosen on the client; the server only passes item ids along so other players see them.
const LOOK_KEYS = ["fstyle", "gear", "gloves", "headband", "hair", "face", "wristband", "neck", "tattoo", "shorts", "legs", "shoes", "trail", "celebration", "explosion"];
function cleanLook(raw) {
  const out = {};
  if (raw && typeof raw === "object") for (const k of LOOK_KEYS) if (typeof raw[k] === "string" && /^[a-z0-9_]{1,24}$/.test(raw[k])) out[k] = raw[k];
  return out;
}
const STYLE_IDS = ["light", "heavy", "ninja", "tanker", "boxer", "vampire", "cowboy", "electric"];
const POWER_IDS = ["fireball", "shock", "bolt", "tele", "triple", "freeze", "meteor", "rage", "shield", "drain", "quake", "hole", "breath", "spikes", "cyclone", "laser", "poison", "heal", "haste", "stone", "slow"];
const cleanPower = v => (POWER_IDS.includes(v) ? v : "fireball");
function getOrCreate(pid, name) {
  let p = players.get(pid);
  if (!p) {
    p = { name, ranks: {}, code: newFriendCode(), friends: [], updated: Date.now() };
    players.set(pid, p);
    codes.set(p.code, pid);
    persist([pid]);
  }
  return p;
}

// ---------------------------------------------------------------- ranked & leaderboard
// Ranked playlists, each with its own MMR: 1s (classic 1v1), 2s (classic 2v2), Powers (1v1 with super powers)
// and 5 Abilities (1v1 where everyone picks 5 abilities).
const LISTS = ["ones", "twos", "powers", "abilities"];
const listOf = v => (LISTS.includes(v) ? v : "ones");
function rk(p, list) {
  if (!p.ranks) p.ranks = {};
  return p.ranks[list] || (p.ranks[list] = { mmr: 0, rw: 0, rl: 0, peak: 0 });
}
function ranked(list) {
  return [...players.entries()]
    .filter(([, p]) => p.ranks && p.ranks[list] && p.ranks[list].rw + p.ranks[list].rl > 0)
    .sort((a, b) => b[1].ranks[list].mmr - a[1].ranks[list].mmr || b[1].ranks[list].rw - a[1].ranks[list].rw);
}
function statsList(pid, list) {
  const p = players.get(pid);
  if (!p) return { mmr: 0, rw: 0, rl: 0, peak: 0, rank: null };
  const r = rk(p, list), rank = ranked(list).findIndex(([id]) => id === pid) + 1;
  return { mmr: r.mmr, rw: r.rw, rl: r.rl, peak: r.peak, rank: rank || null };
}
function statsFor(pid) {
  const ranks = {};
  for (const l of LISTS) ranks[l] = statsList(pid, l);
  return { ranks };
}
// Elo: beating someone rated above you earns more than beating someone below you.
function eloDelta(mine, theirs, score) {
  const expected = 1 / (1 + Math.pow(10, (theirs - mine) / 400));
  let d = Math.round(K_RANKED * (score - expected));
  if (d === 0 && score !== 0.5) d = score > expected ? 1 : -1;
  return d;
}
function applyRanked(pid, list, delta, score) {
  const p = players.get(pid), r = rk(p, list), prev = r.mmr;
  r.mmr = Math.max(0, r.mmr + delta);
  if (score === 1) r.rw++;
  else if (score === 0) r.rl++;
  r.peak = Math.max(r.peak || 0, r.mmr);
  p.updated = Date.now();
  persist([pid]);
  return { prev, delta: r.mmr - prev };
}
function emitRated(pid, list, change) {
  const set = online.get(pid);
  if (set && change) for (const s of set) s.emit("rated", { list, ...statsList(pid, list), ...change });
}
const mmrOf = (pid, list) => (players.has(pid) ? rk(players.get(pid), list).mmr : 0);
const avg = a => (a.length ? a.reduce((t, v) => t + v, 0) / a.length : 0);
// Each player is rated against the average MMR of the other team.
function rateTeams(list, winPids, losePids) {
  winPids = winPids.filter(id => players.has(id)); losePids = losePids.filter(id => players.has(id));
  if (!winPids.length || !losePids.length) return;
  const wAvg = avg(winPids.map(id => mmrOf(id, list))), lAvg = avg(losePids.map(id => mmrOf(id, list)));
  for (const id of winPids) emitRated(id, list, applyRanked(id, list, eloDelta(mmrOf(id, list), lAvg, 1), 1));
  for (const id of losePids) emitRated(id, list, applyRanked(id, list, eloDelta(mmrOf(id, list), wAvg, 0), 0));
}

// Ranked bot games: the server picks the bot's rating near yours and hands out a one-time token.
// An unfinished token (quit, closed app, starting another) counts as a loss.
const pendingBot = new Map(); // pid -> { token, bot, t, list }
function settleBot(pid, result) {
  const g = pendingBot.get(pid);
  if (!g || !players.has(pid)) return null;
  pendingBot.delete(pid);
  const score = result === "win" ? 1 : result === "loss" ? 0 : 0.5;
  return { list: g.list, change: applyRanked(pid, g.list, score === 0.5 ? 0 : eloDelta(mmrOf(pid, g.list), g.bot, score), score) };
}
function settleAndEmit(pid, result) {
  const r = settleBot(pid, result);
  if (r) emitRated(pid, r.list, r.change);
}

app.get("/api/leaderboard", (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  const lst = listOf(String(req.query.list || "ones")), list = ranked(lst);
  const me = String(req.query.me || "");
  const row = ([id, p], i) => ({ rank: i + 1, name: p.name, mmr: p.ranks[lst].mmr, wins: p.ranks[lst].rw, losses: p.ranks[lst].rl, you: id === me });
  const top = list.slice(0, 50).map(row);
  const myIndex = validPid(me) ? list.findIndex(([id]) => id === me) : -1;
  res.json({ list: lst, top, mine: myIndex >= 50 ? row(list[myIndex], myIndex) : null, total: list.length });
});

// ---------------------------------------------------------------- gyms
// A gym is a club of up to 12 players with a public join code. Members team up for 3v3 gym battles against
// other gyms (or the Bot Gym when no rival gym is searching). Players store the id of their gym in p.gym.
// gid -> { name, code, owner: pid, members: [pid], w, l, pts, created }
const gyms = new Map();
const gymCodes = new Map(); // join code -> gid
const GYM_FILE = path.join(process.env.DATA_DIR || __dirname, "gyms.json");
const GYM_MAX = 12, GYM_WIN = 25, GYM_LOSS = 15, GYM_BOT_WIN = 10, GYM_BOT_LOSS = 5;
let gymSaveTimer = null;
async function initGyms() {
  if (db) {
    await db.query("CREATE TABLE IF NOT EXISTS ic_gyms (id TEXT PRIMARY KEY, data JSONB NOT NULL)");
    const { rows } = await db.query("SELECT id, data FROM ic_gyms");
    for (const row of rows) gyms.set(row.id, row.data);
  } else {
    try {
      for (const [id, g] of Object.entries(JSON.parse(fs.readFileSync(GYM_FILE, "utf8")))) gyms.set(id, g);
    } catch (err) {
      if (err.code !== "ENOENT") console.error("Could not read gym file:", err.message);
    }
  }
  for (const [id, g] of gyms) gymCodes.set(g.code, id);
  console.log(`Gyms: ${gyms.size}`);
}
function persistGym(gid) {
  if (db) {
    const q = gyms.has(gid)
      ? db.query("INSERT INTO ic_gyms (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data", [gid, gyms.get(gid)])
      : db.query("DELETE FROM ic_gyms WHERE id = $1", [gid]);
    q.catch(err => console.error("Gym save failed:", err.message));
    return;
  }
  clearTimeout(gymSaveTimer);
  gymSaveTimer = setTimeout(() => {
    const tmp = GYM_FILE + ".tmp";
    fs.writeFile(tmp, JSON.stringify(Object.fromEntries(gyms)), err => {
      if (err) return console.error("Gym save failed:", err.message);
      fs.rename(tmp, GYM_FILE, err2 => { if (err2) console.error("Gym save failed:", err2.message); });
    });
  }, 500);
}
function cleanGymName(raw) {
  const name = String(raw || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
  return name.length >= 2 ? name : null;
}
function newGymCode() {
  let code;
  do code = randomCode(5); while (gymCodes.has(code));
  return code;
}
const gymOf = pid => { const p = players.get(pid); return p && p.gym && gyms.has(p.gym) ? p.gym : null; };
function topGyms(n) {
  return [...gyms.values()].sort((a, b) => b.pts - a.pts || b.w - a.w).slice(0, n)
    .map(g => ({ name: g.name, pts: g.pts, w: g.w, l: g.l, members: g.members.length }));
}
function gymInfo(pid) {
  const p = players.get(pid), gid = gymOf(pid), g = gid && gyms.get(gid);
  const invites = ((p && p.gymInvites) || []).filter(i => gyms.has(i.gid) && i.gid !== gid)
    .map(i => ({ gym: gyms.get(i.gid).name, code: gyms.get(i.gid).code, from: i.from }));
  let gym = null;
  if (g) {
    const order = [...gyms.values()].sort((a, b) => b.pts - a.pts || b.w - a.w);
    gym = {
      name: g.name, code: g.code, w: g.w, l: g.l, pts: g.pts, owner: g.owner === pid, max: GYM_MAX, rank: order.indexOf(g) + 1,
      members: g.members.filter(id => players.has(id))
        .map(id => ({ name: players.get(id).name, code: players.get(id).code, owner: id === g.owner, you: id === pid, ...presence(id) }))
        .sort((a, b) => b.online - a.online || b.owner - a.owner || a.name.localeCompare(b.name))
    };
  }
  return { gym, invites, top: topGyms(10) };
}
function pushGymTo(pid) {
  const set = online.get(pid);
  if (set) { const info = gymInfo(pid); for (const s of set) s.emit("gym", info); }
}
function pushGym(gid) {
  const g = gyms.get(gid);
  if (g) for (const id of g.members) pushGymTo(id);
}
function leaveGym(pid) {
  const p = players.get(pid), gid = gymOf(pid);
  if (!gid) return;
  const g = gyms.get(gid);
  g.members = g.members.filter(id => id !== pid);
  p.gym = null;
  persist([pid]);
  if (!g.members.length) { gyms.delete(gid); gymCodes.delete(g.code); persistGym(gid); return; }
  if (g.owner === pid) g.owner = g.members[0];
  persistGym(gid);
  pushGym(gid);
}
function joinGym(pid, gid) {
  const p = players.get(pid), g = gyms.get(gid);
  g.members.push(pid);
  p.gym = gid;
  p.gymInvites = (p.gymInvites || []).filter(i => i.gid !== gid);
  persist([pid]);
  persistGym(gid);
  pushGym(gid);
}

app.get("/api/gyms", (_req, res) => { res.set("Access-Control-Allow-Origin", "*"); res.json({ top: topGyms(20), total: gyms.size }); });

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
  const gid = gymOf(pid);
  if (gid) pushGym(gid); // gym members see who's online too
}
function setStatus(socket, status) {
  socket.data.status = status;
  if (socket.data.pid) notifyFriendsOf(socket.data.pid);
}

// ---------------------------------------------------------------- rooms
// code -> { code, fmt, quick, host: socketId, players: Map<socketId, {sid, slot, pid, name}>, started, slots, results, created }
// Formats are "AvB" with 1-4 fighters per team (rooms can pick any; Quick Match and Ranked use 1v1 and 2v2).
// Slots 0..A-1 are the left team and A..A+B-1 the right team.
const rooms = new Map();
const teamsOf = fmt => fmt.split("v").map(Number);
const capOf = fmt => teamsOf(fmt)[0] + teamsOf(fmt)[1];
const fmtOf = v => (/^[1-4]v[1-4]$/.test(String(v)) ? String(v) : "1v1");
const quickFmt = v => (v === "2v2" ? "2v2" : "1v1");

function makeRoom(fmt, quick) {
  let code;
  do code = randomCode(5); while (rooms.has(code));
  const room = { code, fmt, quick, host: null, players: new Map(), started: false, slots: null, results: {}, created: Date.now() };
  rooms.set(code, room);
  return room;
}
function freeSlot(room) {
  const used = new Set([...room.players.values()].map(p => p.slot));
  for (let i = 0; i < capOf(room.fmt); i++) if (!used.has(i)) return i;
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
  const list = [...room.players.values()].map(p => { const s = io.sockets.sockets.get(p.sid); return { slot: p.slot, name: p.name, look: s ? s.data.look : {} }; });
  for (const p of room.players.values()) {
    const s = io.sockets.sockets.get(p.sid);
    if (s) s.emit("lobby", { code: room.code, fmt: room.fmt, powers: !!room.powers, you: p.slot, host: host ? host.slot : 0, players: list });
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
  for (let i = 0; i < capOf(room.fmt); i++) {
    const p = bySlot[i];
    if (!p) { slots.push({ slot: i, name: room.gym && !room.gym.b && sideOfSlot(i, room.fmt) === 1 ? `Bot Gym ${++bots}` : `CPU ${++bots}`, bot: true, power: POWER_IDS[Math.floor(Math.random() * POWER_IDS.length)], look: { fstyle: STYLE_IDS[Math.floor(Math.random() * STYLE_IDS.length)] } }); continue; }
    const sock = io.sockets.sockets.get(p.sid), look = sock ? sock.data.look : {}, power = sock ? sock.data.power : "fireball";
    slots.push(room.ranked ? { slot: i, name: p.name, look, power, mmr: mmrOf(p.pid, room.list) } : { slot: i, name: p.name, look, power });
  }
  const hostSlot = room.players.get(room.host).slot;
  for (const p of room.players.values()) {
    const s = io.sockets.sockets.get(p.sid);
    if (!s) continue;
    s.emit("start", { code: room.code, fmt: room.fmt, quick: room.quick, ranked: !!room.ranked, list: room.list || null, powers: !!room.powers, loadout: !!room.loadout, gym: room.gym ? room.gym.names : null, you: p.slot, host: hostSlot, slots });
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
  // Leaving a ranked match early is a loss. In 1s that ends it (the other player wins); in 2s a CPU takes over.
  if (room.ranked && room.started && !room.rankedDone && me && me.pid) {
    const others = [...room.players.values()].filter(p => p.pid && sideOfSlot(p.slot, room.fmt) !== sideOfSlot(me.slot, room.fmt)).map(p => p.pid);
    room.leavers = room.leavers || new Set();
    room.leavers.add(me.pid);
    if (room.fmt === "1v1") { room.rankedDone = true; rateTeams(room.list, others, [me.pid]); }
    else emitRated(me.pid, room.list, applyRanked(me.pid, room.list, eloDelta(mmrOf(me.pid, room.list), avg(others.map(id => mmrOf(id, room.list))) || mmrOf(me.pid, room.list), 0), 0));
  }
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

// ---------------------------------------------------------------- parties
// A party is up to 4 friends who stay together between matches. The leader picks the mode:
// Quick Match (a pair searches 2v2 as teammates; 3-4 fight a CPU team), VS CPU (party vs a CPU team) or a private room.
const PARTY_MAX = 4;
const parties = new Map(); // id -> { id, leader: socketId, members: [socketId], invited: Set<pid> }
let partySeq = 0;
const partyOf = socket => parties.get(socket.data.party) || null;
function pushParty(party) {
  const list = party.members.map(sid => io.sockets.sockets.get(sid)).filter(Boolean);
  for (const s of list) {
    s.emit("party", {
      id: party.id, leader: party.leader === s.id,
      members: list.map((m, i) => ({ i, name: m.data.name, look: m.data.look || {}, leader: party.leader === m.id, you: m.id === s.id, code: m.data.pid && players.get(m.data.pid) ? players.get(m.data.pid).code : "" })),
    });
  }
}
function leaveParty(socket) {
  const party = partyOf(socket);
  socket.data.party = null;
  if (!party) return;
  party.members = party.members.filter(sid => sid !== socket.id && io.sockets.sockets.get(sid));
  // whoever was searching with this party stops too
  for (const sid of party.members) { const s = io.sockets.sockets.get(sid); if (s) leavePartyQueue(s, party); }
  socket.emit("party", null);
  if (party.members.length <= 1) {
    for (const sid of party.members) { const s = io.sockets.sockets.get(sid); if (s) { s.data.party = null; s.emit("party", null); } }
    parties.delete(party.id);
    return;
  }
  if (party.leader === socket.id) party.leader = party.members[0];
  pushParty(party);
}
// take a whole party out of any queue it is in, and tell the members their search stopped
function leavePartyQueue(socket, party) {
  let was = false;
  for (const q of Object.values(queues)) for (let i = q.length - 1; i >= 0; i--) if (q[i].party === party.id) { q.splice(i, 1); was = true; }
  if (was) for (const sid of party.members) { const s = io.sockets.sockets.get(sid); if (s) { s.emit("partyQueueOff"); setStatus(s, "menu"); } }
}
// a party of 3-4 (or any party choosing VS CPU) fights a CPU team of the same size
function startPartyBrawl(party, rules) {
  const members = party.members.map(sid => io.sockets.sockets.get(sid)).filter(Boolean), n = members.length;
  const room = makeRoom(`${n}v${n}`, true);
  room.powers = rules === "powers";
  room.loadout = rules === "abil" || rules === "loadout";
  members.forEach((s, i) => addPlayer(room, s, i));
  room.host = io.sockets.sockets.get(party.leader) ? party.leader : members[0].id; // the leader runs the CPUs
  startRoom(room);
}

// ---------------------------------------------------------------- quick match
// Quick Match has a queue per format and mode (classic, powers, 5 abilities); ranked has one per playlist.
const QUICK_MODES = ["classic", "powers", "abil"];
const quickKey = (fmt, mode) => (mode === "classic" ? fmt : fmt + "_" + mode);
const queues = { r_ones: [], r_twos: [], r_powers: [], r_abilities: [] };
for (const f of ["1v1", "2v2"]) for (const m of QUICK_MODES) queues[quickKey(f, m)] = [];
const sideOfSlot = (slot, fmt) => (slot < teamsOf(fmt)[0] ? 0 : 1);
const QUICK_FILL_MS = 15000; // a 2v2 search fills with CPUs after this long if at least 2 people are waiting
const QUICK_FILL3_MS = 10000; // ...and with 3 of 4 people found, a bot takes the last spot after 10 seconds
// seconds until a waiting 2v2 search starts with CPUs filling the gaps
function quickFillLeft(q) {
  const now = Date.now();
  let ms = QUICK_FILL_MS - (now - q[0].t);
  if (q.length >= 3) ms = Math.min(ms, QUICK_FILL3_MS - (now - q[2].t));
  return ms;
}
function leaveQueue(socket) {
  for (const q of [...Object.values(queues), gymQ]) {
    const i = q.findIndex(e => e.sid === socket.id);
    if (i >= 0) q.splice(i, 1);
  }
}
function quickSlots(fmt, entries) {
  const cap = capOf(fmt), slots = new Array(entries.length);
  if (fmt !== "2v2") return [...Array(cap).keys()].sort(() => Math.random() - 0.5);
  const teams = [[0, 1], [2, 3]].sort(() => Math.random() - 0.5);
  entries.forEach((e, i) => {
    if (!e.party || slots[i] != null) return;
    const j = entries.findIndex((o, k) => k !== i && o.party === e.party);
    if (j < 0) return;
    const t = teams.find(t => t.length === 2);
    if (!t) return;
    slots[i] = t.shift(); slots[j] = t.shift();
  });
  const rest = teams.flat().sort(() => Math.random() - 0.5);
  return slots.map(v => (v == null ? rest.shift() : v)).concat(rest);
}
// take whole groups (a party pair is one group) from the front of a queue until `need` fighters are found
function takeGroups(q, need) {
  const groups = [];
  for (const e of q) { const g = e.party && groups.find(g => g[0].party === e.party); if (g) g.push(e); else groups.push([e]); }
  const picked = [];
  for (const g of groups) if (picked.length + g.length <= need) picked.push(...g);
  if (picked.length < need) return null;
  for (const e of picked) q.splice(q.indexOf(e), 1);
  return picked;
}
function startQuick(fmt, entries, list, qmode) {
  const room = makeRoom(fmt, true);
  room.ranked = !!list;
  room.list = list || null;
  room.powers = list === "powers" || qmode === "powers";
  room.loadout = list === "abilities" || qmode === "abil";
  // ranked entries arrive already arranged into balanced teams; party pairs share a team
  const slots = list ? [...Array(capOf(fmt)).keys()] : quickSlots(fmt, entries);
  entries.forEach((e, i) => {
    const s = io.sockets.sockets.get(e.sid);
    if (s) addPlayer(room, s, slots[i]);
  });
  if (room.players.size < 2) {
    // Someone vanished at the last moment; put whoever is left back in line.
    rooms.delete(room.code);
    for (const p of room.players.values()) {
      const s = io.sockets.sockets.get(p.sid);
      if (s) { s.data.room = null; s.leave(room.code); if (!list) queues[quickKey(fmt, qmode || "classic")].unshift({ sid: s.id, t: Date.now() }); }
    }
    return;
  }
  startRoom(room);
}
// Ranked matches people whose MMR is close; the allowed gap grows the longer they wait.
// 2s needs four people: the highest and lowest MMR team up against the middle two so teams are balanced.
function tryRanked(list) {
  const q = queues["r_" + list], now = Date.now(), need = list === "twos" ? 4 : 2;
  for (let i = q.length - 1; i >= 0; i--) if (!io.sockets.sockets.get(q[i].sid)) q.splice(i, 1);
  const byMmr = [...q].sort((a, b) => a.mmr - b.mmr);
  for (let i = 0; i + need <= byMmr.length; i++) {
    const group = byMmr.slice(i, i + need), waited = (now - Math.min(...group.map(e => e.t))) / 1000;
    if (new Set(group.map(e => e.pid)).size < need) continue;
    if (group[need - 1].mmr - group[0].mmr > 100 + 15 * waited) continue;
    for (const e of group) q.splice(q.indexOf(e), 1);
    startQuick(list === "twos" ? "2v2" : "1v1", list === "twos" ? [group[0], group[3], group[1], group[2]] : group, list);
    return tryRanked(list);
  }
  for (const e of q) {
    const s = io.sockets.sockets.get(e.sid);
    if (s) s.emit("queue", { fmt: "ranked", list, n: q.length, need, waited: Math.round((now - e.t) / 1000) });
  }
}
// Gym battles: members of the same gym who search together form a squad of up to 3 (waiting up to 10s for teammates).
// Squads from different gyms are matched 3v3; a squad with no rival gym after 30s fights the Bot Gym. CPUs fill gaps.
const gymQ = [];
const GYM_TEAM_WAIT = 10000, GYM_BOT_WAIT = 30000;
function tryGym() {
  const now = Date.now();
  for (let i = gymQ.length - 1; i >= 0; i--) if (!io.sockets.sockets.get(gymQ[i].sid) || !gyms.has(gymQ[i].gid)) gymQ.splice(i, 1);
  const byGym = new Map(), squads = [];
  for (const e of gymQ) { if (!byGym.has(e.gid)) byGym.set(e.gid, []); byGym.get(e.gid).push(e); }
  for (const [gid, list] of byGym) for (let i = 0; i < list.length; i += 3) squads.push({ gid, members: list.slice(i, i + 3), t: list[i].t });
  squads.sort((a, b) => a.t - b.t);
  const ready = squads.filter(s => s.members.length === 3 || now - s.t >= GYM_TEAM_WAIT), used = new Set();
  for (let i = 0; i < ready.length; i++) {
    if (used.has(i)) continue;
    const j = ready.findIndex((b, k) => k > i && !used.has(k) && b.gid !== ready[i].gid);
    if (j >= 0) { used.add(i); used.add(j); startGym(ready[i], ready[j]); }
    else if (now - ready[i].t >= GYM_BOT_WAIT) { used.add(i); startGym(ready[i], null); }
  }
  for (const sq of squads) {
    if (!sq.members.every(e => gymQ.includes(e))) continue;
    const waited = now - sq.t, g = gyms.get(sq.gid);
    for (const e of sq.members) {
      const s = io.sockets.sockets.get(e.sid);
      if (s) s.emit("queue", { fmt: "gym", gym: g.name, n: sq.members.length, teamIn: Math.max(0, Math.ceil((GYM_TEAM_WAIT - waited) / 1000)), botIn: Math.max(0, Math.ceil((GYM_BOT_WAIT - waited) / 1000)) });
    }
  }
}
function startGym(A, B) {
  for (const sq of [A, B]) if (sq) for (const e of sq.members) { const i = gymQ.indexOf(e); if (i >= 0) gymQ.splice(i, 1); }
  const room = makeRoom("3v3", true);
  room.gym = { a: A.gid, b: B ? B.gid : null, names: [gyms.get(A.gid).name, B ? gyms.get(B.gid).name : "Bot Gym"] };
  A.members.forEach((e, i) => { const s = io.sockets.sockets.get(e.sid); if (s) addPlayer(room, s, i); });
  if (B) B.members.forEach((e, i) => { const s = io.sockets.sockets.get(e.sid); if (s) addPlayer(room, s, 3 + i); });
  if (!room.players.size) { rooms.delete(room.code); return; }
  startRoom(room);
}
// Gym trophies: beating another gym is worth the most; the Bot Gym is worth a little.
function settleGym(room, w) {
  const { a, b } = room.gym, win = w === 0 ? a : b, lose = w === 0 ? b : a, deltas = {};
  const gW = win && gyms.get(win), gL = lose && gyms.get(lose);
  if (gW) { const d = b ? GYM_WIN : GYM_BOT_WIN; gW.w++; gW.pts += d; deltas[win] = d; persistGym(win); }
  if (gL) { const d = Math.min(gL.pts, b ? GYM_LOSS : GYM_BOT_LOSS); gL.l++; gL.pts -= d; deltas[lose] = -d; persistGym(lose); }
  for (const p of room.players.values()) {
    const s = io.sockets.sockets.get(p.sid), gid = sideOfSlot(p.slot, room.fmt) === 0 ? a : b;
    if (s && gid && gyms.has(gid)) s.emit("gymResult", { won: sideOfSlot(p.slot, room.fmt) === w, delta: deltas[gid] || 0, pts: gyms.get(gid).pts, gym: gyms.get(gid).name });
  }
  if (gW) pushGym(win);
  if (gL) pushGym(lose);
}
function tryMatch() {
  tryGym();
  for (const l of LISTS) tryRanked(l);
  for (const fmt of ["1v1", "2v2"]) for (const qmode of QUICK_MODES) {
    const q = queues[quickKey(fmt, qmode)];
    for (let i = q.length - 1; i >= 0; i--) if (!io.sockets.sockets.get(q[i].sid)) q.splice(i, 1);
    const need = capOf(fmt);
    for (let g; q.length >= need && (g = takeGroups(q, need)); ) startQuick(fmt, g, null, qmode);
    if (fmt === "2v2" && q.length >= 2 && quickFillLeft(q) <= 0) startQuick(fmt, q.splice(0, q.length), null, qmode);
    for (const e of q) {
      const s = io.sockets.sockets.get(e.sid);
      if (s) s.emit("queue", { fmt, n: q.length, need, fillIn: fmt === "2v2" && q.length ? Math.max(0, Math.ceil(quickFillLeft(q) / 1000)) : null });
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
    socket.data.look = cleanLook(info && info.look);
    socket.data.power = cleanPower(info && info.power);
    { const room = rooms.get(socket.data.room); if (room && room.players && !room.started && !room.quick) broadcastLobby(room); }
    { const party = partyOf(socket); if (party) pushParty(party); }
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

  // ---- gyms
  const gymReply = (cb, v) => { if (typeof cb === "function") cb(v); };
  socket.on("gymGet", cb => { const pid = socket.data.pid; gymReply(cb, pid ? gymInfo(pid) : { gym: null, invites: [], top: topGyms(10) }); });
  socket.on("gymCreate", (raw, cb) => {
    const pid = socket.data.pid;
    if (!pid) return gymReply(cb, { error: "Still connecting. Try again in a moment." });
    if (gymOf(pid)) return gymReply(cb, { error: "Leave your gym first." });
    const name = cleanGymName(raw);
    if (!name) return gymReply(cb, { error: "Give your gym a name (at least 2 letters)." });
    if ([...gyms.values()].some(g => g.name.toLowerCase() === name.toLowerCase())) return gymReply(cb, { error: "A gym already has that name." });
    let gid; do gid = randomCode(10); while (gyms.has(gid));
    const g = { name, code: newGymCode(), owner: pid, members: [], w: 0, l: 0, pts: 0, created: Date.now() };
    gyms.set(gid, g); gymCodes.set(g.code, gid);
    joinGym(pid, gid);
    gymReply(cb, { ok: true });
  });
  socket.on("gymJoin", (raw, cb) => {
    const pid = socket.data.pid, gid = gymCodes.get(String(raw || "").trim().toUpperCase());
    if (!pid) return gymReply(cb, { error: "Still connecting. Try again in a moment." });
    if (!gid) return gymReply(cb, { error: "No gym has that code." });
    if (gymOf(pid) === gid) return gymReply(cb, { error: "You're already in that gym." });
    if (gyms.get(gid).members.length >= GYM_MAX) return gymReply(cb, { error: "That gym is full." });
    leaveQueue(socket);
    leaveGym(pid);
    joinGym(pid, gid);
    gymReply(cb, { ok: true, name: gyms.get(gid).name });
  });
  socket.on("gymLeave", cb => {
    const pid = socket.data.pid;
    if (pid) { leaveQueue(socket); leaveGym(pid); pushGymTo(pid); }
    gymReply(cb, { ok: true });
  });
  socket.on("gymInvite", (raw, cb) => {
    const pid = socket.data.pid, gid = pid && gymOf(pid), fid = codes.get(String(raw || "").trim().toUpperCase());
    if (!gid) return gymReply(cb, { error: "Join or create a gym first." });
    if (!fid) return gymReply(cb, { error: "No player has that friend code." });
    if (fid === pid) return gymReply(cb, { error: "That's your own friend code!" });
    const g = gyms.get(gid), f = players.get(fid);
    if (g.members.includes(fid)) return gymReply(cb, { error: `${f.name} is already in your gym.` });
    if (g.members.length >= GYM_MAX) return gymReply(cb, { error: "Your gym is full." });
    f.gymInvites = (f.gymInvites || []).filter(i => i.gid !== gid && gyms.has(i.gid)).slice(-9);
    f.gymInvites.push({ gid, from: socket.data.name });
    persist([fid]);
    const set = online.get(fid);
    if (set) for (const s of set) s.emit("gymInvited", { from: socket.data.name, gym: g.name, code: g.code });
    pushGymTo(fid);
    gymReply(cb, { ok: true, name: f.name });
  });
  socket.on("gymDecline", raw => {
    const pid = socket.data.pid, gid = gymCodes.get(String(raw || "").trim().toUpperCase()), p = pid && players.get(pid);
    if (!p || !gid) return;
    p.gymInvites = (p.gymInvites || []).filter(i => i.gid !== gid);
    persist([pid]);
    pushGymTo(pid);
  });
  socket.on("gymKick", raw => {
    const pid = socket.data.pid, gid = pid && gymOf(pid), fid = codes.get(String(raw || "").trim().toUpperCase());
    if (!gid || !fid || fid === pid || gyms.get(gid).owner !== pid || gymOf(fid) !== gid) return;
    for (const s of online.get(fid) || []) leaveQueue(s);
    leaveGym(fid);
    pushGymTo(fid);
  });
  socket.on("gymBattle", cb => {
    const pid = socket.data.pid, gid = pid && gymOf(pid);
    if (!gid) return gymReply(cb, { error: "Join or create a gym first." });
    leaveRoom(socket);
    leaveQueue(socket);
    gymQ.push({ sid: socket.id, pid, gid, t: Date.now() });
    setStatus(socket, "queue");
    gymReply(cb, { ok: true });
    tryMatch();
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
    if (capOf(fmt) < room.players.size) return;
    // Keep everyone on the same side where there's room; anyone who doesn't fit moves to the other team.
    const [na] = teamsOf(fmt), cap = capOf(fmt);
    const free = [[...Array(na).keys()], [...Array(cap - na).keys()].map(i => na + i)];
    const list = [...room.players.values()].sort((a, b) => (a.sid === room.host ? -1 : b.sid === room.host ? 1 : 0));
    for (const p of list) {
      const side = sideOfSlot(p.slot, room.fmt);
      p.slot = free[side].length ? free[side].shift() : free[1 - side].shift();
    }
    room.fmt = fmt;
    broadcastLobby(room);
  });

  // Powers mode is a room option the host can switch on in the lobby (Quick Match and Ranked are always classic).
  socket.on("setPowers", on => {
    const room = rooms.get(socket.data.room);
    if (!room || room.host !== socket.id || room.started || room.quick) return;
    room.powers = !!on;
    broadcastLobby(room);
  });

  socket.on("switchSlot", raw => {
    const room = rooms.get(socket.data.room), slot = Number(raw);
    if (!room || room.started || !Number.isInteger(slot) || slot < 0 || slot >= capOf(room.fmt)) return;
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
    const [f, m] = String(raw || "").split(":"), fmt = quickFmt(f), qmode = QUICK_MODES.includes(m) ? m : "classic";
    leaveRoom(socket);
    leaveQueue(socket);
    queues[quickKey(fmt, qmode)].push({ sid: socket.id, t: Date.now() });
    setStatus(socket, "queue");
    if (typeof cb === "function") cb({ ok: true });
    tryMatch();
  });
  socket.on("quickCancel", () => { const party = partyOf(socket); if (party) leavePartyQueue(socket, party); leaveQueue(socket); setStatus(socket, "menu"); });

  socket.on("ranked", (a, b) => {
    const cb = typeof a === "function" ? a : b, reply = typeof cb === "function" ? cb : () => {};
    const pid = socket.data.pid, list = listOf(typeof a === "string" ? a : "ones");
    if (!pid) return reply({ error: "Still connecting. Try again in a moment." });
    leaveRoom(socket);
    leaveQueue(socket);
    queues["r_" + list].push({ sid: socket.id, pid, mmr: mmrOf(pid, list), t: Date.now() });
    setStatus(socket, "queue");
    reply({ ok: true });
    tryMatch();
  });

  socket.on("rankedBot", (a, b) => {
    const cb = typeof a === "function" ? a : b;
    if (typeof cb !== "function") return;
    const pid = socket.data.pid, list = listOf(typeof a === "string" ? a : "ones");
    if (!pid) return cb({ error: "Still connecting. Try again in a moment." });
    if (pendingBot.has(pid)) settleAndEmit(pid, "loss");
    leaveRoom(socket);
    leaveQueue(socket);
    const mmr = mmrOf(pid, list);
    const bot = Math.max(0, Math.round(mmr - 20 + Math.random() * 60));
    const token = randomCode(12);
    pendingBot.set(pid, { token, bot, t: Date.now(), list });
    setStatus(socket, "playing");
    cb({ token, botRating: bot, list, mmr });
  });
  socket.on("rankedBotResult", info => {
    const pid = socket.data.pid, g = pid && pendingBot.get(pid);
    if (!g || !info || info.token !== g.token) return;
    let result = ["win", "loss", "draw"].includes(info.result) ? info.result : "loss";
    if (result === "win" && Date.now() - g.t < MIN_BOT_WIN_MS) result = "draw"; // impossibly fast: don't count it
    settleAndEmit(pid, result);
    setStatus(socket, "menu");
  });
  socket.on("rankedBotQuit", () => {
    const pid = socket.data.pid;
    if (pid && pendingBot.has(pid)) settleAndEmit(pid, "loss");
    setStatus(socket, "menu");
  });

  // Players report the winning side; the match counts once someone on each team agrees.
  socket.on("matchResult", info => {
    const room = rooms.get(socket.data.room);
    if (!room || !room.started || !(room.ranked || room.gym) || room.rankedDone || !info) return;
    const n = Number(info.n), w = Number(info.w);
    if (!Number.isInteger(n) || n < 1 || n > 1000 || ![0, 1].includes(w)) return;
    const me = room.players.get(socket.id);
    if (!me) return;
    const r = room.results[n] || (room.results[n] = { 0: null, 1: null });
    const side = sideOfSlot(me.slot, room.fmt);
    if (r[side] == null) r[side] = w;
    const solo = room.gym && !room.gym.b; // the Bot Gym has nobody to agree with
    if (!solo && (r[0] == null || r[1] == null)) return;
    room.rankedDone = true;
    if (!solo && r[0] !== r[1]) return;
    if (room.gym) return settleGym(room, r[0]);
    const leavers = room.leavers || new Set(), team = s => Object.values(room.slots).filter(p => p.pid && !leavers.has(p.pid) && sideOfSlot(p.slot, room.fmt) === s).map(p => p.pid);
    const winners = team(r[0]), losers = team(1 - r[0]);
    if (new Set([...winners, ...losers]).size < winners.length + losers.length) return; // same person on both sides
    rateTeams(room.list, winners, losers);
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

  // ---- parties
  socket.on("partyInvite", (raw, cb) => {
    if (typeof cb !== "function") return;
    const pid = socket.data.pid, fid = codes.get(String(raw || "").trim().toUpperCase());
    if (!pid || !fid || !players.get(pid).friends.includes(fid)) return cb({ error: "You can only invite friends." });
    let party = partyOf(socket);
    if (party && party.members.length >= PARTY_MAX) return cb({ error: "Your party is full (4 max)." });
    const set = online.get(fid);
    if (!set || !set.size) return cb({ error: `${players.get(fid).name} is offline.` });
    if (!party) {
      party = { id: "p" + ++partySeq, leader: socket.id, members: [socket.id], invited: new Set() };
      parties.set(party.id, party);
      socket.data.party = party.id;
      pushParty(party);
    }
    party.invited.add(fid);
    for (const s of set) s.emit("partyInvited", { from: socket.data.name, party: party.id });
    cb({ ok: true });
  });
  socket.on("partyAccept", (raw, cb) => {
    const reply = typeof cb === "function" ? cb : () => {};
    const party = parties.get(String(raw || "")), pid = socket.data.pid;
    if (!party || !pid || !party.invited.has(pid)) return reply({ error: "That party has gone." });
    if (party.members.includes(socket.id)) return reply({ ok: true });
    if (party.members.length >= PARTY_MAX) return reply({ error: "That party is full." });
    leaveParty(socket);
    leaveRoom(socket);
    leaveQueue(socket);
    party.invited.delete(pid);
    party.members.push(socket.id);
    socket.data.party = party.id;
    setStatus(socket, "menu");
    pushParty(party);
    reply({ ok: true });
  });
  socket.on("partyLeave", () => leaveParty(socket));
  socket.on("partyKick", raw => {
    const party = partyOf(socket), sid = party && party.members[Number(raw)];
    if (!party || party.leader !== socket.id || !sid || sid === socket.id) return;
    const s = io.sockets.sockets.get(sid);
    if (s) { leaveParty(s); s.emit("partyKicked"); }
  });
  socket.on("partyPlay", (info, cb) => {
    const reply = typeof cb === "function" ? cb : () => {};
    const party = partyOf(socket);
    if (!party || party.members.length < 2) return reply({ error: "You're not in a party." });
    if (party.leader !== socket.id) return reply({ error: "Only the party leader can start." });
    const kind = info && info.kind, rules = String((info && info.rules) || "classic");
    const members = party.members.map(sid => io.sockets.sockets.get(sid)).filter(Boolean);
    for (const s of members) { leaveRoom(s); leaveQueue(s); }
    if (kind === "room") {
      const n = Math.ceil(members.length / 2), room = makeRoom(`${n}v${n}`, false);
      members.forEach((s, i) => { addPlayer(room, s, i % 2 ? n + (i >> 1) : i >> 1); setStatus(s, "lobby"); });
      room.host = socket.id;
      broadcastLobby(room);
      return reply({ ok: true, room: room.code });
    }
    if (kind === "quick" && members.length === 2) {
      const qmode = QUICK_MODES.includes(rules) ? rules : "classic", t = Date.now();
      for (const s of members) { queues[quickKey("2v2", qmode)].push({ sid: s.id, t, party: party.id }); setStatus(s, "queue"); s.emit("partyQueue", { fmt: "2v2", mode: qmode }); }
      reply({ ok: true, queued: true });
      return tryMatch();
    }
    startPartyBrawl(party, rules);
    reply({ ok: true });
  });
  socket.on("partyQueueCancel", () => { const party = partyOf(socket); if (party) leavePartyQueue(socket, party); });

  socket.on("latency", cb => { if (typeof cb === "function") cb(); });
  socket.on("leave", () => { leaveRoom(socket); setStatus(socket, "menu"); });
  socket.on("disconnect", () => {
    leaveParty(socket);
    leaveRoom(socket);
    leaveQueue(socket);
    const pid = socket.data.pid, set = pid && online.get(pid);
    if (set) { set.delete(socket); if (!set.size) online.delete(pid); notifyFriendsOf(pid); }
    // Closing the game mid ranked-bot match is a loss.
    if (pid && !online.has(pid) && pendingBot.has(pid)) settleBot(pid, "loss");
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
  .then(initGyms)
  .catch(err => { db = null; console.error("Player storage failed to load, continuing without saved data:", err.message); })
  .finally(() => server.listen(port, () => console.log(`IRON CLASH server running at http://localhost:${port}`)));
