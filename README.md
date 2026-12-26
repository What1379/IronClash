# IRON CLASH — skill-based arena fighter

Play the CPU (1v1, or 2v2 with a CPU partner), or play online: **Quick Match** against anyone, or private rooms with friends, in **1v1** or **2v2**.

## Install it (anyone can)
IRON CLASH is an installable web app: no app store needed. Open the game's address, then:
- **iPad / iPhone:** in Safari tap **Share → Add to Home Screen**.
- **Android:** Chrome menu **⋮ → Install app**.
- **Windows / Mac / Chromebook:** in Chrome or Edge click the install icon in the address bar (or the **⬇ INSTALL** button on the menu).

Installed, it opens full screen like a normal app, and CPU fights work offline.

## Playing online
- **Quick Match**: choose 1 VS 1 or 2 VS 2 and press ⚡ QUICK MATCH to be paired with whoever else is searching. A 2v2 search that has found at least 2 people fills the rest with CPUs after 15 seconds.
- **Rooms**: press **CREATE ROOM** for a 5-character code and invite link. Up to 4 players can join, pick a team by tapping an empty slot, and the host presses **START**. Empty 2v2 slots become CPU fighters.
- **Friends**: open **👥 FRIENDS** to see your 6-character friend code. Add friends by their code, see who's online, and press **INVITE**. They get a pop-up with a **JOIN** button.
- If someone leaves a 2v2, a CPU takes over their fighter. If the host leaves, the room closes.

If you open `public/index.html` straight from your files instead, CPU modes work offline. For online play a server address box appears; paste the hosted server URL there.

## Powers mode
An option for CPU fights (CLASSIC / ⚡ POWERS MODE on the menu) and private rooms (the host picks it in the lobby). Quick Match and Ranked stay classic.
A purple power meter fills over time, when you land hits and when you get hit. When it glows, press `O` (or ⚡ POWER) to use your power. Fireball is free; the rest are bought with coins in the shop's **⚡ POWERS** tab, and rarer ones are stronger:

| Power | Tier | Price | Meter | Counter it by |
|---|---|---|---|---|
| 🔥 Fireball | Common | free | 30% | ducking, dodging or blocking. Parry it to send it back |
| 🌋 Shockwave | Common | 400 | 45% | dodging or parrying (goes under guard, knocks down) |
| 🌀 Teleport Strike | Rare | 800 | 50% | parrying or dodging (hits from behind) |
| ⚡ Lightning | Rare | 1000 | 55% | stepping away or dodging (unblockable) |
| ☄️ Triple Fireball | Rare | 1200 | 45% | ducking or dodging all three |
| ❄️ Freeze Ray | Epic | 1800 | 50% | ducking or parrying (freezes you for 1.4s) |
| 🌠 Meteor Storm | Epic | 2200 | 65% | getting out from under the four meteors |
| 🛡️ Force Shield | Rare | 900 | 40% | (defensive) absorbs the next 2 hits for 5s |
| 🧛 Life Drain | Epic | 2000 | 55% | ducking, dodging or blocking (heals the caster 10 on a hit) |
| 🌍 Earthquake | Epic | 2400 | 60% | dodging right as it lands (hits everyone, knocks down) |
| 😡 Berserker Rage | Legendary | 3000 | 80% | keeping away for 7s (1.5× damage, no stamina cost) |
| 🕳️ Black Hole | Legendary | 3200 | 85% | dodging out of the pull |
| 🐉 Dragon Breath | Legendary | 3500 | 75% | blocking or getting out of its 1.2s fire cone |

## Ranked
Ranks go Bronze → Silver → Gold → Platinum → Diamond → Champion → Grand Champion (each I–III) → **Supersonic Legend**, based on a hidden MMR that starts at 0.

There are three ranked playlists, **each with its own rank**:
- **1s**: classic 1v1.
- **2s**: classic 2v2 duos. You queue solo; four players near the same MMR are split into balanced teams.
- **⚡ Powers**: 1v1 with super powers.

In each playlist:
- **Find Ranked Match** pairs you with real players near your MMR.
- **Ranked vs Bot** gives you bots matched to your rank: clumsy at Bronze, near-perfect at the top (in 2s you get a CPU partner). It counts too, and Powers bots use better powers the higher you climb.
- Leaving a ranked game early counts as a loss. Casual modes never change your rank.

## Quests & shop
- You always have 3 quests (win matches, land kicks, parry attacks…). Finish one, press **CLAIM** for coins, and a new quest replaces it. One free swap per day.
- Spend coins in the **SHOP** on headbands, wristbands, shorts, round-win **celebrations** and match-win **explosions**. They're cosmetic only, and other players see them online.
- Coins, items and quests are saved on each device.

## Earning coins
| How | Coins |
|---|---|
| Daily login bonus | 100, rising by 25 per day of streak, up to 250 |
| Winning a CPU match | 20 Rookie / 40 Contender / 70 Elite (10 for a loss) |
| Online casual match | 50 win / 20 loss |
| Ranked match | 50 vs bots or 80 vs players, +10 per rank tier (15–25 for a loss) |
| First win of the day | +75 |
| Finisher / breaking free / flawless round | +25 / +20 / +30 |
| Quests | 80–500 each |

## Tournaments
8-fighter knockout cups against CPUs (classic or ⚡ Powers): quarter-final, semi-final, final. Each win pays `25 + 12%` of the opponent's MMR, so tougher opponents pay more, and winning the final adds a champion bonus. Cups go from **Bronze** (Bronze–Silver bots, up to ~325 coins) to **Legend** (Grand Champion–Supersonic Legend bots, up to ~1,255 coins). Coins are paid per win, so you keep them if you're knocked out.

## Fighting system
- **Jab**: fast, short. Landing one opens a chain window: Jab → Jab → Heavy.
- **Heavy**: slow, long reach, crushes guards. The glove glows orange during wind-up so it can be read.
- **Uppercut**: fast, very short range, long stun; ×1.5 as a counter hit.
- **Kick**: front kick with the longest reach that shoves the rival back. **Forward + Kick** = roundhouse (big damage, knockdown, telegraphed). **Back + Kick** = low sweep (goes under guard, knockdown; parry or dodge it).
- **Guard** (hold): blocks, but blocked hits drain stamina. Empty stamina = guard break.
- **Parry** (tap guard as a hit lands): the attacker is frozen solid for 1.5s. Spamming locks you out briefly.
- **Dodge**: invincible dash (back, or through the rival with a direction held). Dodging an attack arms a ×1.6 PUNISH.
- **Duck** (hold `S`/`↓`): crouch under high attacks (jab, heavy, roundhouse, fireball) and punish ×1.6. Kicks, sweeps and uppercuts still hit, and an uppercut on a ducking rival is a counter hit.
- **Counter hit**: hit someone during their wind-up or recovery for ×1.3.
- Stamina gates everything; combos scale down damage.

Keys: `A`/`D` move · `S` duck · `J` jab · `K` heavy · `U` uppercut · `I` kick · `L`/`Shift` guard · `Space` dodge · `O` power (Powers mode). Touch controls appear on phones/tablets.

## Leaderboard
- Pick a fighter name on the main menu. It's remembered on that device, along with a private player ID.
- Only **online 1v1** matches count, and only when both players' games report the same winner. Playing yourself in two tabs doesn't count.
- Players are ranked by Elo rating (start 1000, K=32). Beating a higher-rated player earns more points.
- `GET /api/leaderboard` returns the top 50.

**Keeping scores and friends on Render:** on the free plan the server's disk is wiped on every redeploy and whenever it falls asleep, so a file-based leaderboard would keep resetting. To keep scores permanently, use a free Postgres database:
1. Create a free database at [neon.tech](https://neon.tech) (or any Postgres) and copy its connection string.
2. In Render → your service → **Environment**, add `DATABASE_URL` = that connection string.
3. Redeploy. The server creates its table automatically and logs `Players: Postgres`.

Without `DATABASE_URL`, scores and friend lists go to `leaderboard.json` (set `DATA_DIR` to put it on a persistent disk).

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
Each player's device runs their own fighter; the host's device also runs any CPU fighters. Hits are resolved on the **defender's** device, so parries and dodges are judged where they were pressed, and the result is broadcast to everyone. The host decides round results and the timer. There is no anti-cheat; this is meant for friendly matches.

In 2v2 you can only block or parry the rival you're facing (you face the nearest one), so attacks from behind always land.
