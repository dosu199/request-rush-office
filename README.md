# Request Rush: multiplayer office game

A top-down office game for the end of the "Axios vs. fetch vs. TanStack Query" talk.
Everyone opens one link, walks around the same office and races to fix 10 broken desks.
Players see each other move live, see who is fixing what, and share one leaderboard.

It runs entirely on Cloudflare's free plan: one Worker serves the page, and one
Durable Object (a tiny room server) passes movement and events between players and
stores the leaderboard.

## What you need

- **Node.js 20 or newer** (check with `node --version`)
- **A free Cloudflare account**: https://dash.cloudflare.com/sign-up

## 1. Install (once)

Open a terminal in this folder and run:

```bash
npm install
```

## 2. Try it on your own computer

```bash
npm run dev
```

Open http://localhost:8787 in **two browser windows** side by side, enter different
names and press **Start the clock**. You should see "Live" in the feed panel and
each other's characters moving. Stop it with `Ctrl+C`.

## 3. Put it online

```bash
npx wrangler login     # opens the browser so you can allow access to your Cloudflare account
npm run deploy
```

The first time, Cloudflare may ask you to choose a free `workers.dev` subdomain.
When it finishes it prints your link, for example:

```
https://request-rush.your-name.workers.dev
```

Share that link with your colleagues. It works on laptops and phones, with no login.

## 4. Clear the leaderboard after your dry run (optional)

Set a secret word once:

```bash
npx wrangler secret put RESET_KEY
```

Type any word when asked. Then open this address in a browser to clear the board:

```
https://request-rush.your-name.workers.dev/admin/reset?key=YOUR_WORD
```

## Hosting a round (you start the game)

Open the game as the host and keep that window on the projector:

- On your computer: `http://localhost:8787/?admin`
- Live site: `https://request-rush.smuhic.workers.dev/?admin`, then type your host key (the `RESET_KEY` secret) into the **Host sign-in** box. The key never appears in the address bar. Tick **Remember on this computer** to skip the box next time; **Forget host key on this computer** in the panel clears it. After 5 wrong keys the page has to be reloaded.

As the host you have no character. You see the whole office and a **Host controls** panel:

1. Colleagues open the normal link, pick a name and land in the **lobby**. They can walk around and react, but desks, coffee and the duck stay locked. They click **I'm ready** (or press **R**); a green READY or red NOT READY badge shows above their head.
2. **Start game** works only when everyone in the lobby is ready. Everyone gets a 3-2-1-GO countdown and every clock starts at the same moment.
3. **Back to lobby** ends the round: everyone's desks reset and they get ready again.

4. **End round** stops every clock, locks the desks and the duck, and shows the podium on every screen. Pick a **Time limit** (5–20 min) before **Start game** and the round ends by itself on time, even if your host window is closed. In the last minute the rug clock turns orange.
5. **Show podium to everyone** opens the podium on every player's screen at any time.
6. **Reset leaderboard & duck** (click twice to confirm) clears the leaderboard, hides a new duck and sends everyone back to the lobby. Same as opening `/admin/reset`.

Someone who joins while a round is running starts straight away with their own clock.
Opening `/admin/reset` also puts everyone back in the lobby.
Without a game server (the file opened directly) there is no lobby and the clock starts at once.

## Test mode and the full game

At the top of the game's script in `public/index.html` there is one settings line:

```js
const CONFIG={testTasks:true,perks:false};
```

| Setting | `true` | `false` |
|---|---|---|
| `testTasks` | Every desk asks a quick maths question like `7 + 5 = ?` (fast for testing) | The real puzzles from the talk (pipeline, query key, cache, bundle, token, hydration, bug hunt, help desk, mutation, architect) |
| `perks` | Tools have their secret perks (wrench 3 s mistakes, screwdriver hints, hammer +15% speed, thermos 15 s coffee) | Tools are just for looks |

The **duck hunt** is part of the full game only: when `testTasks` is `false`, a rubber duck hides in one of 8 random spots. The first player to walk up to it wears it on their head and gets the **Duck Hunter** spot next to the winners' podium. In test mode the duck is completely hidden.

**Stealing the duck:** during a round, stand next to whoever wears the duck and press **E** (or tap them on a phone) to take it. After every change of hands the duck is protected for 5 seconds (it blinks). Whoever holds the duck at the end is the Duck Hunter on the podium.

Always on, in both modes: **quick reactions** (keys 1–4 or the buttons on the map: Hi!, 200 OK, Help!, Coffee?) and **the podium** ("Show the podium" under Fastest fixers, or on the finish screen). Put the podium on the projector at the end.

Resetting the leaderboard (step 4 above) also hides a new duck.

The current setting is **test mode** (`testTasks:true,perks:false`). A yellow "Test mode" tag next to the title reminds you.
For the talk, change it to:

```js
const CONFIG={testTasks:false,perks:true};
```

then redeploy (below) and clear the leaderboard (step 4).

## Redeploying after a change

```bash
npm run deploy
```

Run it in this folder. It uploads the new version to the same link in a few seconds;
players just refresh the page.

## Before the talk: 5-minute dry run

Play with 2 or 3 colleagues on the real link and check:

- [ ] The feed panel says **Live** for everyone
- [ ] You see each other walking (also as dots on the mini-map)
- [ ] A yellow **fixing…** bubble appears over someone working on a desk
- [ ] Feed lines appear when someone fixes a desk, and name tags count up (e.g. "Marko · 3/10")
- [ ] Finishing shows an announcement with confetti for everyone and adds you to **Fastest fixers**
- [ ] Closing a tab removes that character; reopening the link brings you back

Then clear the leaderboard (step 4).

## Free plan usage

Tested here with 10 players each sending 5 movement updates per second: no disconnects,
and every update reached all other players. A 15-minute game with 10 players uses roughly
45,000 incoming messages, well under the free plan's 100,000 requests per day. Messages
sent out to players are not counted.

## Troubleshooting

- **The feed says "Solo mode"**: the page was opened as a file instead of through the
  link. Use `npm run dev` locally or the deployed link.
- **"Connecting…" never turns into "Live"**: some company networks block live
  connections (WebSockets). Try a phone on mobile data to confirm.
- **Changes don't show up**: run `npm run deploy` again after editing `public/index.html`.

## Files

| File | What it is |
|---|---|
| `public/index.html` | The whole game (map, characters, puzzles, live features) |
| `src/index.js` | The room server: relays movement and events, stores the leaderboard |
| `wrangler.jsonc` | Cloudflare settings |
| `package.json` | The `dev` and `deploy` commands |
