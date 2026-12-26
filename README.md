# IRON CLASH — Single-player + private online 1v1

## What's included
- `public/index.html`: the full game. It can be opened as a local HTML file for single-player.
- `server.js`: small room-code server for online private 1v1.
- `package.json`: server dependencies and start command.

## Important: local Files opening vs online play
The HTML file can be opened from the iPad Files app for single-player. Online room codes need BOTH players to connect to the same publicly hosted server. A file opened from Files cannot create an internet room by itself.

## Host the online server
1. Upload this `iron_clash_online` folder to a Node.js hosting service that supports persistent WebSockets (for example, Render or Railway).
2. The host should run `npm install` and `npm start` and expose the assigned port.
3. Copy the public HTTPS address given by the host.
4. On each player's device, open `public/index.html` (or the standalone HTML file), tap **ONLINE 1v1**, and paste the same server address into **Server address**.
5. Player 1 taps **CREATE PRIVATE ROOM** and shares the five-character code.
6. Player 2 enters the same server address and room code, then taps **JOIN ROOM**.

## Run locally on a computer for testing
Install Node.js, open a terminal in this folder, then run:

```bash
npm install
npm start
```

Open `http://localhost:3000`. This local address only works on the computer running the server; it is not reachable by a friend over the internet unless you deploy the server or configure network access.

## Limitations
This is an early multiplayer prototype, not a production competitive service. It uses a room relay and client-side combat simulation; it does not yet include server-authoritative anti-cheat, ranked matchmaking, persistent stats, or robust reconnection/latency compensation.
