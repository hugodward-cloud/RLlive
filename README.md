# RLlive

Calling all Bakkboard users that don't want to be banned!

RLlive is a live Rocket League scoreboard for your second monitor. It reads the game's
**official Stats API** (a local socket — no mods, no memory reading, no login)
and shows live match stats plus a scrolling event log while you play.

## What it does

- Starts hidden in the background when you log in to Windows.
- Opens the scoreboard **fullscreen on your second monitor** when Rocket League
  starts, and closes it again when the game exits.
- Live: score, clock, ball speed (mph), per-player goals / assists / saves /
  shots / demos / score, and an event log (goals, demos, saves, full-boost
  pickups, kickoffs, replays, pauses, all stat-feed accolades).
- **Ball possession gauge** (measured from the API's last-touch field) and a
  **win-probability gauge** (a transparent Poisson model of score, time left
  and scoring rates — clearly labelled as a model, not a stat).
- Docked sidebar on the left — always visible, with the
  RLLIVE logo on top. Clicking **Charts** or **Settings** takes the pane
  fullscreen and it stays there until you click **Scoreboard**.
- **Settings tab**: pick which display the tracker opens on (auto-picks the
  second monitor), the launch window mode (**Full screen**, **Borderless**,
  **Windowed**) with an "Apply now" button that reopens the window, and the
  background-colour picker (applies instantly, remembered between launches).
  At the bottom: an **Updates** section (see below) and a **Data** section
  with a two-click "Clear win/loss data" bar — clearing requires an explicit
  confirmation and always leaves a `history.backup.json` copy behind.
- **Charts tab**: matches are tracked locally (history survives restarts and
  updates) — win/loss record with streaks, a local progress line, team totals,
  and a per-match history list. A tab row across the top filters everything
  by game mode (1v1, 2v2, 3v3, 4v4, Heatseeker, Dropshot, Snow Day, Hoops);
  only the modes you have actually played get a tab, and **All** shows the
  combined view. Click any player in the scoreboard to open
  their card: stats from your shared matches plus a live pull of their
  tracker.gg profile (rank, MMR and wins — best-effort, cached five
  minutes, with an "open profile" button as the fallback).
- **Your name, bottom-left, and Incognito mode**: the Stats API never says
  which player you are, so the tracker works it out from your own team's
  roster across the last **2–3 games** — the one name that is on your side
  of every match — and shows it in the bottom-left corner. Click it to open
  the **player page**, which holds an **Incognito mode** switch (off by
  default): while it is on, finished matches are **not recorded** — no
  history, no match data written to disk — while the live scoreboard keeps
  updating and everything already in Charts stays exactly where it is.
- Adapts to 1v1 through 4v4, keeps your team on the left, and supports the
  extra modes (Snow Day, Hoops, Dropshot, and Heatseeker).

## Updates

The tracker checks for a new release quietly on every launch; when one is
ready, an orange dot appears on the **Settings** tab. Open Settings →
**Updates** and click the button (twice — arm, then confirm): the new
`server.js` and `index.html` are downloaded, verified against the release's
SHA-256 checksums, swapped in, and the tracker restarts itself. Your
`history.json` and `settings.json` are never part of an update, so match
history and preferences always survive. The old files are kept as `*.bak`.

## Requirements

- Windows 10/11 with Microsoft Edge (preinstalled on every Windows PC).
- Rocket League (Epic or Steam).
- Internet **once**, at install time, only if Node.js is not already installed
  (the installer downloads a portable copy, about 30 MB).

## Install

Double-click **RLlive.bat**.

- If Windows says "Windows protected your PC" → **More info → Run anyway**
  (that's SmartScreen complaining about any downloaded .bat, not this program).
- The installer writes the files, enables the game's Stats API, registers
  itself to start at login, and starts the tracker.

Then just play Rocket League (the scoreboard appears by itself - no needless 5 minute start procedure - so you can get straight on the field)

## Files it writes

| Where | What |
|---|---|
| `%LOCALAPPDATA%\RLLive` | the tracker itself, its logs, `Uninstall.bat` |
| `HKCU\...\Run` value `RLlive` | start-at-login entry |
| `<Rocket League>\TAGame\Config\TAStatsAPI.ini` | enables the Stats API |

Logs: `server.log` (tracker activity) and `unknown-events.log` (samples of any
Stats API event the tracker has not seen before — useful for debugging).

## Uninstall

Run `Uninstall.bat` inside the install folder. It removes the start-at-login
entry, stops the tracker, and deletes the folder.

## Troubleshooting

- **Scoreboard never appears** — is Rocket League actually running? Check
  `server.log` for `RocketLeague.exe running` lines.
- **No live data** — the game only reads the Stats API config at launch, so
  restart Rocket League after installing. Join a match (free play does not
  stream stats; matches and private matches do).
- **Wrong monitor** — the tracker picks the non-primary display when two
  monitors are detected, otherwise the primary one.

## For developers

- `server.js` — HTTP/SSE server, WebSocket/TCP client for the Stats API,
  game-process watcher, Edge window manager.
- `public/index.html` — the whole dashboard (zero dependencies, no build step).
- `history.json` — runtime match history written by the server (not shipped,
  never touched by updates; capped at 500 matches).
- `settings.json` — display + window-mode choices, also runtime-only.
- `player.json` — your deduced display name (identity only, never match
  data), written by the server; runtime-only like the two above.
- `test-boost.js` - 267-assertion test harness: `node test-boost.js`.
- `build/build.ps1` — regenerates the one-file `RLlive.bat` installer **and
  syncs the installed copy** in `%LOCALAPPDATA%\RLLive` (restarting it with
  the new code when the game isn't running), so the shareable file and the
  local install always match the source. **Run it after every change:**
  `powershell -NoProfile -ExecutionPolicy Bypass -File build\build.ps1`.
