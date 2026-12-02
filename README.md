# Bhop Strike — website version

This folder is the whole game as a normal website. It doesn't need Claude, so anyone with the link can play.
Online 1v1, Duo Climb, the leaderboards and your owner knife vault all run through `server.js`.
It is a small Node program with no packages to install.

```
server.js        the game server (web page + online rooms + leaderboards)
verify.js        the anti-cheat: checks every run before its time goes on a leaderboard
courses.json     the courses, as the anti-cheat sees them (made from the game)
index.html       the game
package.json     tells hosts how to start it
render.yaml      one-click setup for Render (free hosting)
```
**All of these files have to be in the repo.** Without `verify.js` the server won't start, and without `courses.json` no new times can be posted.

---

## Put it online for free (about 15 minutes)

You need three free accounts: **GitHub** (stores the files), **Upstash** (keeps the leaderboards safe) and **Render** (runs the server).

### 1. Put the files on GitHub
1. Sign up at github.com, then click **+ → New repository**. Name it `raze`, and choose Public or Private. Then click **Create repository**.
2. On the new repo page click **uploading an existing file**.
3. Drag in everything from this folder: `index.html`, `server.js`, `verify.js`, `courses.json`, `package.json`, `render.yaml` and `README.md`.
4. Click **Commit changes**.

### 2. Make a free leaderboard database (Upstash)
Render's free servers lose their files whenever they go to sleep. So the leaderboards are kept in a free Upstash database instead.
1. Sign up at upstash.com and open the console. Create a **Redis** database on the free plan, choosing a region in Europe.
2. Open the database. In its details, find the **REST** section and copy the two values:
   `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.

### 3. Start the server (Render)
1. Sign up at render.com with your GitHub account.
2. Click **New → Blueprint**, then pick your `raze` repo. Render reads `render.yaml` and asks for three values:
   - `OWNER_KEY` — make up a long password, like `raze-owner-7f3k2p9q`. **Anyone who has this gets owner powers, so keep it secret.**
   - `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` — paste the two values from Upstash.
3. Click **Apply**. After a minute or two you get a link like `https://raze-xxxx.onrender.com`. That's your game.

### 4. Unlock your owner vault
Open your site once with your key on the end:

```
https://raze-xxxx.onrender.com/?owner=YOUR_OWNER_KEY
```

The key is removed from the address bar, and the server gives that browser an owner pass to keep instead (the key itself isn't stored). After that:
- the Locker shows the **Owner vault**, with every knife in any finish
- you get a **×** next to other players' leaderboard times, so you can remove them

Do this on each browser or device you use. To log out of owner on a browser, open `/?owner=` with nothing after it.

---

## Good to know

- **The free plan sleeps.** If nobody has the game open for 15 minutes, Render pauses the server.
  The next visitor waits up to about a minute while it wakes, and after that it's fast again.
  Render's Starter plan (about $7/month) removes the sleeping.
- **Updating the game:** upload the new files to your GitHub repo with **Add file → Upload files** (always all of the ones that changed: `index.html`, `server.js`, `verify.js`, `courses.json`, and your `music` folder if you have one).
  If Render doesn't redeploy by itself, open the service and click **Manual Deploy → Deploy latest commit**.
- **Playing a friend:** pick 1v1 Arena or Duo Climb and press Host. Send your friend the 4-letter code, and they join from their own browser.
- **Player identity:** each browser gets its own player ID, signed by the server so nobody can post times as someone else.
  If a player clears their browser data, they start fresh.
- **Cheating:** see *Security and cheating* below. Anything that still looks wrong you can remove with the owner ×.
- **Ghosts:** every leaderboard time also saves a replay of the run, so players can race the record holder's ghost.
  Each one is a few kilobytes and lives in Upstash next to the times; when you remove a time with the owner ×, its ghost goes too.
- **Without Upstash:** the server saves leaderboards to a `data` folder instead. That's fine on your own computer or a host with a permanent disk.
  On Render's free plan, those times get wiped every time it sleeps.

## Music

The game has its own soundtrack built in (five original tracks, made live in the browser), so it needs no files.
To swap any track for music you've licensed (for example from Epidemic Sound, which needs a plan that covers games):

1. Make a folder called `music` in your GitHub repo and upload the MP3s into it.
2. Add a file `music/tracks.json` that says which track each MP3 replaces:
   ```json
   { "afterglow": "music/menu.mp3", "overclock": "music/race.mp3", "redline": "music/arena.mp3" }
   ```
   The names are `afterglow` (menu), `overclock` and `glasswire` (races), `dunedrift` (Dune Sea) and `redline` (1v1 arena).
   Any you leave out keep the built-in music.

MP3s loop, and they slow down with the rest of the game when you die in the arena.

## Game sites (CrazyGames, Poki)

`raze-crazygames.zip` and `raze-poki.zip` (they come separately from this folder) are ready to upload in each site's developer portal. Each one is a single `index.html` with:

- that site's SDK: the game reports when play starts and stops, asks for an ad between runs (never before the first), pauses and mutes during ads, and offers one optional rewarded ad (double the coins from a run)
- its fonts built in, because game sites block outside requests
- the leaderboard and online play pointed at your Render server

For leaderboards to work there, add the site to `ALLOWED_ORIGINS` (see Settings below). Until you do, the game plays offline on those sites and keeps players' best times on their device.

They're built from the same game file as the website, so after any change to the game, rebuild them too.

## Security and cheating

No online game can promise cheating is *impossible*, because the game runs on the player's own computer and they can change anything on it.
What Bhop Strike does is make faking a time very hard, and check every time on the server before anyone else sees it:

- **A time only goes up together with the run behind it.** The game records every run as a ghost (your position 20 times a second, on the game's own clock).
  The server refuses any time that arrives without its ghost, and refuses bare edits to times.
- **The server replays the run against the course** (`verify.js` + `courses.json`). It turns the time down if:
  the ghost's length doesn't match the time; it doesn't start at the start line and end in the portal; you moved faster than the game allows,
  skipped across the map, or respawned somewhere you hadn't reached; you went through walls, lasers or below the kill floor;
  you fell slower or faster than the course's gravity (low-gravity, flying and speed-hack cheats); you jumped in mid-air with nothing to jump off;
  or the ghost is a copy of another player's (even sped up).
- **Real time is checked too.** The game tells the server when your clock starts. A 40-second run has to take at least 40 real seconds, so speeding up the game clock doesn't work.
- **1v1:** each player's game only accepts a hit if the other player really swung, the damage matches that swing, and they were within knife reach.
- **Online boards (1v1 wins, Duo Climb team times):** a result only counts when *both* players' games report the same result from the same match room.
  Nobody can write their own wins. A 1v1 match has to last at least 20 seconds, and a team time can't be shorter than the real time the two of you were together.
  The team time is the slower of the two reports, so one player can't shrink it. The same two players only get 3 wins a day out of each other, so you can't farm wins off a friend.
- Turned-down runs are written to the Render log with the reason (look for `run turned down`).

Times that were already on the boards before this update stay there. Anything among them that looks fake, remove with the owner ×.

What a very determined cheater could still do is build a fake run by hand that obeys all of the game's physics. That is a lot of work for one leaderboard spot, and you can still remove it with the owner ×.

**If you change a course** (or add one), the anti-cheat needs the new layout: rebuild `courses.json` from the game and upload it with the new `index.html`.
Times on the old layout stop showing anyway when the course version (`COURSE_V`) goes up.

**Personal data:** the game doesn't collect any. There are no accounts, emails or passwords. Each browser gets a random player ID,
and the only things stored are that ID, the nickname the player types, their times and ghosts. IP addresses are only used in memory to limit
connections and are never saved (the log only shows them with the end cut off). The page loads its fonts from Google Fonts,
which means Google sees the visitor's IP address when the fonts load.

**Website protections:**
- The page only runs its own code: a Content-Security-Policy allows the page's scripts by their exact fingerprint (hash), so injected scripts are blocked.
- Other websites can't put the game in a frame (no clickjacking), and can't use the game server from their own pages.
- HTTPS is enforced (HSTS), and the page can't ask for the camera, microphone or location.
- The owner key is never stored in the browser. After 5 wrong owner keys from one address (or 30 in total), logging in with the key is switched off for 15 minutes
  (browsers that are already logged in as owner stay logged in).
  If you think your key leaked, change `OWNER_KEY` in Render: every browser holding an owner pass is signed out at once.
- Secrets (`OWNER_KEY`, the Upstash token) only live in Render's settings. Never put them in GitHub.

## Run it on your own computer
Install Node.js (version 18 or newer) from nodejs.org. Then, in this folder:

```
OWNER_KEY=pick-a-password node server.js
```

Open http://localhost:8080 to play, or http://localhost:8080/?owner=pick-a-password to unlock owner mode.
On Windows PowerShell, use: `$env:OWNER_KEY="pick-a-password"; node server.js`

## Settings
| Setting | What it does |
|---|---|
| `OWNER_KEY` | Your owner password. If you leave it out, nobody is owner. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Keep leaderboards in Upstash. |
| `DATA_DIR` | Folder for leaderboards when not using Upstash. Defaults to `./data`. |
| `PORT` | Port to listen on. Hosts set this for you. |
| `MAX_CONNS_PER_IP` | Most connections from one internet address. Defaults to 40. |
| `ALLOWED_ORIGINS` | Game sites whose pages may use this server, comma-separated, `*.` for any subdomain. For CrazyGames and Poki: `*.crazygames.com,*.poki-gdn.com`. The log names any site it turns away ("refused a connection from …"), so you can add the exact address. |
