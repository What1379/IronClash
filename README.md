# IRON CLASH — skill-based arena fighter

Single-player vs CPU (3 difficulties) and private online 1v1 with room codes.

## Playing with a friend
1. Open the game from the server's address (e.g. `https://your-game.onrender.com`).
2. Tap **CREATE ROOM**. You get a 5-character code plus an invite link.
3. Send the **invite link** (tapping it joins automatically) or just the **code** (your friend types it under JOIN).
4. The fight starts as soon as they join. Best of 3 rounds, with a rematch button at the end.

If you open `public/index.html` straight from your files instead, single-player works offline. For online play a server address box appears; paste the hosted server URL there.

## Fighting system
- **Jab**: fast, short. Landing one opens a chain window: Jab → Jab → Heavy.
- **Heavy**: slow, long reach, crushes guards. The glove glows orange during wind-up so it can be read.
- **Uppercut**: fast, very short range, long stun; ×1.5 as a counter hit.
- **Kick**: front kick with the longest reach that shoves the rival back. **Forward + Kick** = roundhouse (big damage, knockdown, telegraphed). **Back + Kick** = low sweep (goes under guard, knockdown; parry or dodge it).
- **Guard** (hold): blocks, but blocked hits drain stamina. Empty stamina = guard break.
- **Parry** (tap guard as a hit lands): attacker is staggered. Spamming locks you out briefly.
- **Dodge**: invincible dash (back, or through the rival with a direction held). Dodging an attack arms a ×1.6 PUNISH.
- **Counter hit**: hit someone during their wind-up or recovery for ×1.3.
- Stamina gates everything; combos scale down damage.

Keys: `A`/`D` move · `J` jab · `K` heavy · `U` uppercut · `I` kick · `L`/`Shift` guard · `Space` dodge. Touch controls appear on phones/tablets.

## Leaderboard
- Pick a fighter name on the main menu. It's remembered on that device, along with a private player ID.
- Only **online** matches count, and only when both players' games report the same winner. Playing yourself in two tabs doesn't count.
- Players are ranked by Elo rating (start 1000, K=32). Beating a higher-rated player earns more points.
- `GET /api/leaderboard` returns the top 50.

**Keeping scores on Render:** on the free plan the server's disk is wiped on every redeploy and whenever it falls asleep, so a file-based leaderboard would keep resetting. To keep scores permanently, use a free Postgres database:
1. Create a free database at [neon.tech](https://neon.tech) (or any Postgres) and copy its connection string.
2. In Render → your service → **Environment**, add `DATABASE_URL` = that connection string.
3. Redeploy. The server creates its table automatically and logs `Leaderboard: Postgres`.

Without `DATABASE_URL`, scores go to `leaderboard.json` (set `DATA_DIR` to put it on a persistent disk).

## Host the server
Deploy this folder to any Node.js host that supports WebSockets (Render, Railway, Fly.io…):
- Build: `npm install`
- Start: `npm start` (uses `PORT` from the host)

The server serves the game itself, so the invite links point straight at it.

## Run locally
```bash
npm install
npm start
```
Open `http://localhost:3000`. To test online on one machine, open two browser tabs. Other devices on your Wi-Fi can join via `http://<your-computer's-LAN-IP>:3000`.

## Netcode notes
Each player simulates their own fighter. Hits are resolved on the **defender's** device, so parries and dodges are judged where they were pressed, and results are sent back to the attacker. Player 1 (the room host) decides round results and the timer. There is no anti-cheat; this is meant for friendly matches.
