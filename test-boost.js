'use strict';
/* Test harness: extracts the <script> from index.html, runs it in a VM with a
 * stub DOM, then drives UpdateState -> GoalScored and inspects the match log. */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.error('FAIL: no <script> block found'); process.exit(1); }
const code = m[1];

/* ---- minimal DOM stub ---- */
const els = {};
function makeEl(id) {
  const classes = new Set();
  return {
    id, textContent: '', innerHTML: '', display: '',
    style: { display: '', color: '' },
    scrollHeight: 0, scrollTop: 0, clientHeight: 0,
    attrs: {}, listeners: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const a = this.listeners[type];
      if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
    },
    dispatch(type, ev) {
      (this.listeners[type] || []).slice().forEach(fn => fn(ev || { target: this }));
    },
    click() { this.dispatch('click'); },
    /* Never "contains" anything - the menu's click-outside logic relies on
     * this so tests can simulate a click landing outside the panel. */
    contains() { return false; },
    /* Real class tracker so tests can assert on side/colour classes. */
    classList: {
      toggle(c, force) {
        const want = force === undefined ? !classes.has(c) : !!force;
        want ? classes.add(c) : classes.delete(c);
        return want;
      },
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
  };
}
const rootStyle = {
  vals: {},
  setProperty(k, v) { this.vals[k] = String(v); },
  getPropertyValue(k) { return k in this.vals ? this.vals[k] : ''; },
};
const document = {
  getElementById(id) { if (!els[id]) els[id] = makeEl(id); return els[id]; },
  documentElement: { style: rootStyle },
  listeners: {},
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  },
};
const store = {};
const localStorage = {
  getItem(k) { return k in store ? store[k] : null; },
  setItem(k, v) { store[k] = String(v); },
  removeItem(k) { delete store[k]; },
};
const location = { search: '' };   // demo mode OFF — we drive events manually
class EventSource {
  constructor() { this.onmessage = null; this.onerror = null; }
}
const sandbox = {
  document, location, EventSource, localStorage,
  console, setTimeout, setInterval, clearInterval, clearTimeout,
  JSON, Math, String, Number, Array, Object, Date,
};
vm.createContext(sandbox);

let failed = false;
function check(label, actual, expected) {
  const ok = expected instanceof RegExp ? expected.test(actual) : actual === expected;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) { failed = true; console.log(`       expected: ${expected}\n       actual:   ${actual}`); }
}

try {
  vm.runInContext(code, sandbox, { filename: 'index.html<script>' });
  console.log('PASS  script evaluated without syntax/runtime errors\n');
} catch (e) {
  console.error('FAIL  script threw:', e.message);
  process.exit(1);
}

const logHTML = () => (els['logbody'] ? els['logbody'].innerHTML : '');

/* Newest entry's plain text — log is chronological, so last match wins. */
function newest() {
  const all = [...logHTML().matchAll(
    /<span class="k">[^<]*<\/span><span class="tx">([^<]*)<\/span>/g)];
  return all.length ? all[all.length - 1][1] : '';
}
const labels = () => [...logHTML().matchAll(/<span class="k">([^<]*)<\/span>/g)]
  .map(x => x[1]);

function updateState(players, over) {
  vm.runInContext(`handleGame({ event: 'UpdateState', data: ${JSON.stringify({
    MatchGuid: 'TEST',
    Players: players,
    Game: Object.assign({
      Teams: [{ Name: 'Blue', TeamNum: 0, Score: 1, ColorPrimary: '1E6DFF' },
              { Name: 'Orange', TeamNum: 1, Score: 0, ColorPrimary: 'FF8C1A' }],
      PlaylistId: 11, TimeSeconds: 240, bOvertime: false,
      Ball: { Speed: 80, TeamNum: 0 }, Arena: 'Stadium_P', bReplay: false,
    }, over || {}),
  })} })`, sandbox);
}

function statfeed(d) {
  vm.runInContext(`handleGame({ event: 'StatfeedEvent', data: ${JSON.stringify(d)} })`,
                  sandbox);
}

/* goal() models a REAL goal: the kickoff (RoundStarted) that precedes it
 * re-arms the one-goal-per-round dedup, then the live GoalScored arrives.
 * rawGoal() skips the kickoff so replay echoes can be exercised directly. */
function rawGoal(scorer, extra) {
  vm.runInContext(`handleGame({ event: 'GoalScored', data: ${JSON.stringify(
    Object.assign({ MatchGuid: 'TEST', GoalSpeed: 3120, Scorer: scorer }, extra || {})
  )} })`, sandbox);
}

function goal(scorer, extra) {
  vm.runInContext(`handleGame({ event: 'RoundStarted', data: { MatchGuid: 'TEST' } })`,
                  sandbox);
  rawGoal(scorer, extra);
}

const P = (name, team, shortcut, boost) => ({
  Name: name, Shortcut: shortcut, TeamNum: team, Boost: boost,
  Score: 0, Goals: 0, Assists: 0, Saves: 0, Shots: 0, Touches: 0, Demos: 0,
});

/* ---- 1: a goal logs the scorer with boost and speed ----
 * The line was briefly name-only; the full picture is back:
 * "You — 47 boost — 70 mph" — boost only when the API sent it. */
updateState([P('You', 0, 1, 47), P('Rival', 1, 3, 88)]);
goal({ Name: 'You', Shortcut: 1, TeamNum: 0 });
check('own goal shows name, boost and speed', newest(), 'You — 47 boost — 70 mph');

/* ---- 2: opponent goal uses the same path ---- */
goal({ Name: 'Rival', Shortcut: 3, TeamNum: 1 });
check('opponent goal shows name, boost and speed', newest(), 'Rival — 88 boost — 70 mph');

/* ---- 3: scorer never seen in UpdateState -> speed but no boost ---- */
goal({ Name: 'Ghost', Shortcut: 99, TeamNum: 0 });
check('unknown scorer logs without a boost segment', newest(), 'Ghost — 70 mph');

/* ---- 4: kph-scale GoalSpeed converts exactly like uu/s-scale ----
 * 3120 uu/s = 112.3 kph and a kph packet of 112 are the same real shot. */
goal({ Name: 'You', Shortcut: 1, TeamNum: 0 }, { GoalSpeed: 112 });
check('kph-scale GoalSpeed shows the same mph', newest(), 'You — 47 boost — 70 mph');

/* ---- 5: the goal-replay echo (empty scorer) never logs ----
 * This is the phantom blue "Player 0" entry the game sends during replays. */
const beforeEcho = labels().length;
rawGoal({ Shortcut: 0, TeamNum: 0 });
check('replay echo with empty scorer adds nothing', labels().length, beforeEcho);
rawGoal({ Name: '', Shortcut: 0, TeamNum: 0 }, { bReplay: true });
check('bReplay echo adds nothing either', labels().length, beforeEcho);

/* ---- 6: MatchInitialized clears the log and re-arms goal dedup ---- */
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
check('old entries are gone after MatchInitialized', logHTML(), /^(?!.*Ghost)/);
check('log opens with the match-start marker',
      labels().length + ':' + labels()[0], '1:MATCH');
updateState([P('Fresh', 0, 1, 5)]);
goal({ Name: 'Fresh', Shortcut: 1, TeamNum: 0 });
check('first goal of the new match logs', newest(), 'Fresh — 5 boost — 70 mph');

/* ---- 7: MatchDestroyed resets too ---- */
vm.runInContext(`handleGame({ event: 'MatchDestroyed', data: {} })`, sandbox);
updateState([P('Next', 0, 1, undefined)]);
goal({ Name: 'Next', Shortcut: 1, TeamNum: 0 });
check('goal logs after MatchDestroyed (boost unknown)', newest(), 'Next — 70 mph');

/* ---- 8: ONE goal per round — repeats drop until RoundStarted ---- */
const goalsBefore = () => labels().filter(l => l === 'GOAL').length;
const g8 = goalsBefore();
rawGoal({ Name: 'Next', Shortcut: 1, TeamNum: 0 });           // replay echo, same round
rawGoal({ Name: 'Next', Shortcut: 1, TeamNum: 0 });           // statfeed-style repeat
check('repeats in the same round are dropped', goalsBefore(), g8);
vm.runInContext(`handleGame({ event: 'RoundStarted', data: {} })`, sandbox);
goal({ Name: 'Next', Shortcut: 1, TeamNum: 0 });
check('RoundStarted (kickoff) re-arms the goal log', goalsBefore(), g8 + 1);

/* ---- 9: UpdateState still renders the scoreboard ---- */
check('scoreboard still renders', els['lname'] ? els['lname'].textContent : '', 'Blue');

/* ---- 10: speed conversion is kph -> mph ----
 * The docs call Ball.Speed uu/s, but live packets carry RL's shot-speed
 * scale in KPH — the old x0.036 turned a 45 mph ball into "2". */
check('72 kph (a 45 mph ball) -> 45 mph', vm.runInContext('mph(72)', sandbox), 45);
check('80 kph -> 50 mph', vm.runInContext('mph(80)', sandbox), 50);
check('130 kph -> 81 mph', vm.runInContext('mph(130)', sandbox), 81);
check('goalMph: uu/s-scale 3120 -> 70', vm.runInContext('goalMph(3120)', sandbox), 70);
check('goalMph: kph-scale 112 -> 70', vm.runInContext('goalMph(112)', sandbox), 70);
check('goalMph: demo seed 87 -> 54', vm.runInContext('goalMph(87)', sandbox), 54);
check('goalMph: no speed -> null', vm.runInContext('goalMph(0)', sandbox), null);

/* ---- 11: ball speed readout is converted too ---- */
updateState([P('You', 0, 1, 0)]);
check('ball speed rendered in mph', els['balls'] ? els['balls'].textContent : '', 50);

/* ---- 12: log is chronological (oldest first) ----
 * goal() fires a RoundStarted first, so each goal is preceded by its kickoff
 * line — the full expected sequence is asserted, not just the goals. */
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
goal({ Name: 'First', Shortcut: 1, TeamNum: 0 });
goal({ Name: 'Second', Shortcut: 1, TeamNum: 0 });
goal({ Name: 'Third', Shortcut: 1, TeamNum: 0 });
check('match start, kickoffs and goals in order',
      labels().join(','),
      'MATCH,KICKOFF,GOAL,KICKOFF,GOAL,KICKOFF,GOAL');
check('goal names in chronological order',
      labels().filter(l => l === 'GOAL').join(','), 'GOAL,GOAL,GOAL');
check('oldest of the three is First', logHTML().indexOf('First') <
      logHTML().indexOf('Third'), true);

/* ---- 14: entry counter updates ---- */
check('entry counter shown', els['logcount'] ? els['logcount'].textContent : '',
      /7 entries/);

/* ---- 15: your team always lands in the LEFT slot ----
 * Only SPECTATOR fields reveal your team. Here the opponent (team 1) carries
 * Boost and the blues don't -> I must be on Orange -> orange goes left. */
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
updateState([P('Me', 0, 1, undefined), P('Mate', 0, 2, undefined),
             P('Foe', 1, 3, 66)]);
check('orange carries Boost -> left slot shows Orange', els['lname'].textContent, 'Orange');
check('right slot shows the blue opponents', els['rname'].textContent, 'Blue');
check('left scoreboard takes the orange colour class', els['teamL'].classList.contains('orange'), true);
check('left table panel follows the team colour', els['panelL'].classList.contains('o'), true);
check('right panel is blue', els['panelR'].classList.contains('b'), true);
check('left panel heading is Orange', els['lh'].textContent, 'Orange');
check('left table holds the orange roster', els['ltb'].innerHTML, /Foe/);

/* ---- 16: swapping back when the sides reverse ---- */
updateState([P('Me', 1, 1, undefined), P('Mate', 1, 2, undefined),
             P('Foe', 0, 3, 66)]);
check('blue carries Boost -> left slot flips to Blue', els['lname'].textContent, 'Blue');
check('right slot flips to Orange', els['rname'].textContent, 'Orange');
check('left panel class flips back to blue', els['panelL'].classList.contains('b'), true);

/* ---- 17: ambiguous data must not flip the layout mid-match ---- */
updateState([P('Me', 1, 1, 40), P('Foe', 0, 3, 66)]);   // both carry Boost
check('both teams carrying Boost keeps the last answer', els['lname'].textContent, 'Blue');
updateState([P('Me', 1, 1), P('Foe', 0, 3)]);           // neither carries it
check('neither team carrying Boost keeps the last answer', els['lname'].textContent, 'Blue');

/* ---- 18: a REAL match only ever shows the API's own names ----
 * Demo placeholders (You / TeamMate / Rival_*) live exclusively in the demo
 * block; nothing outside it may introduce a name of its own. */
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
updateState([P('Hugo', 0, 1, undefined), P('Squishy', 1, 2, undefined)]);
check('table shows the real display name', els['ltb'].innerHTML, /Hugo/);
check('opponent table shows the real display name', els['rtb'].innerHTML, /Squishy/);
check('no demo placeholder anywhere in the tables',
      els['ltb'].innerHTML + els['rtb'].innerHTML,
      /^(?!.*(?:TeamMate|Rival_|Blue_3|Orange_3))/);
goal({ Name: 'Hugo', Shortcut: 1, TeamNum: 0 });
check('goal log uses the real display name', newest(), /Hugo/);
vm.runInContext(`handleGame({ event: 'StatfeedEvent', data: {
  EventName: 'Save', Type: 'Save',
  MainTarget: { Name: 'Squishy', Shortcut: 2, TeamNum: 1 }
} })`, sandbox);
check('statfeed log uses the real display name', newest(), 'Squishy');

/* ---- 19: a missing Name degrades honestly, never to a fake one ---- */
vm.runInContext(`handleGame({ event: 'RoundStarted', data: {} })`, sandbox);
vm.runInContext(`handleGame({ event: 'GoalScored', data: {
  MatchGuid: 'TEST', GoalSpeed: 2000,
  Scorer: { PrimaryId: 'Epic|998877|0', Shortcut: 5, TeamNum: 1 }
} })`, sandbox);
check('missing Name falls back to the platform id', newest(), 'Player 998877 — 45 mph');

/* ---- 19b: a Statfeed goal accolade is the SAME goal, not a second one ---- */
vm.runInContext(`handleGame({ event: 'RoundStarted', data: {} })`, sandbox);
statfeed({ EventName: 'Goal', Type: 'Goal',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
check('statfeed goal logs the scorer name', newest(), 'Hugo');
const g19 = goalsBefore();
statfeed({ EventName: 'Goal', Type: 'Goal',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
check('statfeed goal does not double-log', goalsBefore(), g19);
vm.runInContext(`handleGame({ event: 'RoundStarted', data: {} })`, sandbox);
statfeed({ EventName: 'ShotOnGoal', Type: 'Shot On Goal',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
check('ShotOnGoal stays its own stat, not a goal',
      labels()[labels().length - 1], 'SHOT ON GOAL');
check('ShotOnGoal does not arm the goal dedup', goalsBefore(), g19);

/* ---- 19c: LIVE order — Statfeed 'Goal' + 'OvertimeGoal' land BEFORE the
 * GoalScored that carries GoalSpeed. Captured verbatim from a real overtime
 * goal: exactly ONE GOAL line, upgraded in place with the speed. ---- */
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
updateState([P('Bitek', 0, 1, 77)]);
vm.runInContext(`handleGame({ event: 'RoundStarted', data: {} })`, sandbox);
statfeed({ EventName: 'Goal', Type: 'Goal',
           MainTarget: { Name: 'Bitek', Shortcut: 1, TeamNum: 0 } });
check('statfeed-first logs name and boost (no speed yet)', newest(), 'Bitek — 77 boost');
statfeed({ EventName: 'OvertimeGoal', Type: 'Overtime Goal',
           MainTarget: { Name: 'Bitek', Shortcut: 1, TeamNum: 0 } });
check('OvertimeGoal is the same goal, not a second line',
      labels().filter(l => l === 'GOAL').length, 1);
rawGoal({ Name: 'Bitek', Shortcut: 1, TeamNum: 0 });
check('live GoalSpeed upgrades the same line in place',
      newest(), 'Bitek — 77 boost — 70 mph');
check('still exactly one GOAL line after all three echoes',
      labels().filter(l => l === 'GOAL').length, 1);
vm.runInContext(`handleGame({ event: 'RoundStarted', data: {} })`, sandbox);
rawGoal({ Name: 'Bitek', Shortcut: 1, TeamNum: 0 });
statfeed({ EventName: 'Goal', Type: 'Goal',
           MainTarget: { Name: 'Bitek', Shortcut: 1, TeamNum: 0 } });
check('a late statfeed accolade never strips the speed',
      newest(), 'Bitek — 77 boost — 70 mph');

/* ---- 20: match end names the real team ---- */
vm.runInContext(`handleGame({ event: 'MatchEnded', data: { WinnerTeamNum: 1 } })`, sandbox);
check('match end uses the real team name', newest(), 'Orange wins');

/* ---- 21: Dropshot replaces SHOTS/DEMOS with DAMAGE/ULTRA DAMAGE ---- */
const ds = [
  Object.assign(P('Hugo', 0, 1, 40), { Shots: 9, Demos: 7 }),
  Object.assign(P('Squishy', 1, 2, undefined), { Shots: 4, Demos: 5 }),
];
/* Hugo carries Boost -> he is "me" -> team 0 renders on the left. */
const flat = s => String(s).replace(/\s+/g, '');
const ROW = (dmg, ultra) =>
  new RegExp(`<tdclass="stat">${dmg}</td><tdclass="stat">0</td>` +
             `<tdclass="stat">${ultra}</td></tr>$`);

vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
updateState(ds);
check('standard mode keeps the SHOTS header', els['lsh'].textContent, 'SHOTS');
check('standard mode keeps the DEMOS header', els['rdm'].textContent, 'DEMOS');
check('standard mode reads Shots/Demos from the snapshot',
      flat(els['ltb'].innerHTML),
      /<tdclass="stat">9<\/td><tdclass="stat">0<\/td><tdclass="stat">7<\/td>/);

updateState(ds, { PlaylistId: 23, Arena: 'Core707_P' });
check('Dropshot renames SHOTS -> DAMAGE', els['lsh'].textContent, 'DAMAGE');
check('Dropshot renames DEMOS -> ULTRA DAMAGE', els['rdm'].textContent, 'ULTRA DAMAGE');
check('both panels swap their headers',
      els['rsh'].textContent + '/' + els['ldm'].textContent, 'DAMAGE/ULTRA DAMAGE');

/* ---- 22: damage is counted from StatfeedEvent, not the snapshot ---- */
statfeed({ EventName: 'Damage', Type: 'Damage',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
statfeed({ EventName: 'Damage', Type: 'Damage',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
statfeed({ EventName: 'UltraDamage', Type: 'Ultra Damage',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
statfeed({ EventName: 'Damage', Type: 'Damage',
           MainTarget: { Name: 'Squishy', Shortcut: 2, TeamNum: 1 } });
check('Hugo shows 2 Damage + 1 Ultra Damage (Shots 9 ignored)',
      flat(els['ltb'].innerHTML), ROW(2, 1));
check('Squishy shows 1 Damage + 0 Ultra Damage (Demos 5 ignored)',
      flat(els['rtb'].innerHTML), ROW(1, 0));
check('damage events are logged in full words', labels().slice(-4).join(','),
      'DAMAGE,DAMAGE,ULTRA DAMAGE,DAMAGE');

/* ---- 23: non-damage accolades must not be counted as damage ---- */
statfeed({ EventName: 'Demolish', Type: 'Demolition',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
statfeed({ EventName: 'Save', Type: 'Save',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
check('a demolition is not damage', flat(els['ltb'].innerHTML), ROW(2, 1));

/* ---- 24: leaving Dropshot restores the normal columns ---- */
updateState(ds);
check('leaving Dropshot restores SHOTS', els['lsh'].textContent, 'SHOTS');
check('leaving Dropshot restores DEMOS', els['rdm'].textContent, 'DEMOS');
check('snapshot Shots/Demos come back',
      flat(els['ltb'].innerHTML),
      /<tdclass="stat">9<\/td><tdclass="stat">0<\/td><tdclass="stat">7<\/td>/);

/* ---- 25: Core 707 alone implies Dropshot (private/exhibition matches) ---- */
updateState(ds, { PlaylistId: 6, Arena: 'Core707_P' });
check('Core 707 arena implies Dropshot even on a generic playlist',
      els['lsh'].textContent, 'DAMAGE');
updateState(ds, { PlaylistId: 29, Arena: 'Stadium_P' });
check('Ranked Dropshot playlist implies Dropshot', els['rdm'].textContent,
      'ULTRA DAMAGE');

/* ---- 26: damage does not leak between matches ---- */
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
updateState(ds, { PlaylistId: 23, Arena: 'Core707_P' });
check('MatchInitialized resets the damage counters',
      flat(els['ltb'].innerHTML), ROW(0, 0));
statfeed({ EventName: 'UltraDamage', Type: 'Ultra Damage',
           MainTarget: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } });
check('damage counts again in the new match', flat(els['ltb'].innerHTML), ROW(0, 1));
vm.runInContext(`handleGame({ event: 'MatchDestroyed', data: {} })`, sandbox);
updateState(ds, { PlaylistId: 23, Arena: 'Core707_P' });
check('MatchDestroyed resets the damage counters too',
      flat(els['ltb'].innerHTML), ROW(0, 0));

/* ---- 27: the remaining game events land in the log, and ONLY the log ---- */
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
check('new match opens with MATCH', labels().join(','), 'MATCH');
const tablesBefore = els['ltb'].innerHTML + els['rtb'].innerHTML;
vm.runInContext(`handleGame({ event: 'CrossbarHit', data: {
  BallLastTouch: { Player: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 } }
} })`, sandbox);
check('crossbar strikes are not logged', labels().includes('CROSSBAR'), false);
vm.runInContext(`handleGame({ event: 'MatchPaused', data: {} })`, sandbox);
vm.runInContext(`handleGame({ event: 'MatchUnpaused', data: {} })`, sandbox);
vm.runInContext(`handleGame({ event: 'ReplayCreated', data: {
  FileName: 'Stadium_P_2026-06-05'
} })`, sandbox);
check('pause / unpause / replay-saved all land in order',
      labels().join(','), 'MATCH,PAUSED,UNPAUSED,REPLAY');
check('replay entry shows the file name', newest(), 'Stadium_P_2026-06-05');
check('log-only: the player tables are untouched',
      els['ltb'].innerHTML + els['rtb'].innerHTML, tablesBefore);

/* ---- 28: only FULL (100) boost pads are logged ---- */
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
const pickup = (amt, type, replay) => vm.runInContext(
  `handleGame({ event: 'BoostPickup', data: ${JSON.stringify(Object.assign({
    MatchGuid: 'TEST',
    Player: { Name: 'Hugo', Shortcut: 1, TeamNum: 0 },
    Location: { X: -3072, Y: 0, Z: 73 },
    BoostType: type, bReplay: !!replay,
  }, amt === undefined ? {} : { BoostAmount: amt }))} })`, sandbox);
pickup(100, 'BoostType_Pill');
check('full pad pickup logs the player', newest(), 'Hugo');
check('full pad label', labels()[labels().length - 1], 'FULL TANK');
pickup(10, 'BoostType_Pad');
check('small 10-boost pad is filtered out', labels().length, 2);
pickup(100, 'BoostType_Pill', true);
check('pickup during a goal replay is filtered', labels().length, 2);
pickup(undefined, 'BoostType_Pad');
check('amount-less small pad still filtered', labels().length, 2);
pickup(undefined, 'BoostType_Pill');
check('type alone can still identify a full pad', labels().length, 3);

/* ---- 29: docked sidebar with logo + Settings tab ---- */
check('sidebar ships visible (no hidden class)',
      /<div id="menu" class="menu">/.test(html), true);
check('hamburger button is gone from the markup', /id="menuBtn"/.test(html), false);
check('logo sits on top of the sidebar rail',
      /<div class="rail">\s*<div class="brand">RL<b>LIVE<\/b><\/div>/.test(html), true);
check('header no longer carries the logo',
      /<header>(?:(?!<\/header>)[\s\S])*class="brand"/.test(html), false);
const menuEl = document.getElementById('menu');   // created on first access
check('sidebar starts visible', menuEl.classList.contains('hidden'), false);
check('tab bar is rendered from the TABS registry',
      els['mtabs'].innerHTML, /Scoreboard[\s\S]*Settings/);
check('the old standalone Theme tab is gone',
      /data-tab="theme"/.test(els['mtabs'].innerHTML), false);
vm.runInContext(`selectTab('settings')`, sandbox);
check('Settings tab opens fullscreen', els['menu'].classList.contains('full'), true);
check('settings pane offers window-on-launch modes',
      els['mbody'].innerHTML, /Window on launch/);
check('window mode choices are listed',
      els['mbody'].innerHTML, /Full screen[\s\S]*Borderless[\s\S]*Windowed/);
check('display list starts in its loading state',
      els['mbody'].innerHTML, /Loading displays/);
check('theme GUI moved into the Settings pane',
      els['mbody'].innerHTML, /type="color"/);
check('Settings tab is marked active',
      els['mtabs'].innerHTML, /class="mtab on" data-tab="settings"/);
vm.runInContext(`setBg('#123456')`, sandbox);
check('background colour applies to the page',
      sandbox.document.documentElement.style.vals['--bg'], '#123456');
check('background colour is remembered across launches',
      vm.runInContext(`storeGet('rllive.bg')`, sandbox), '#123456');
vm.runInContext(`setBg(BG_DEFAULT)`, sandbox);
check('reset restores the default background',
      sandbox.document.documentElement.style.vals['--bg'], '#0a0e13');
check('saved background is re-applied on load',
      vm.runInContext('currentBg', sandbox), '#0a0e13');
vm.runInContext(`setBg('not-a-color')`, sandbox);
check('garbage from storage cannot break the page',
      sandbox.document.documentElement.style.vals['--bg'], '#0a0e13');
vm.runInContext(`selectTab('scoreboard')`, sandbox);
check('Scoreboard tab leaves fullscreen',
      els['menu'].classList.contains('full'), false);
check('sidebar stays visible on the scoreboard',
      els['menu'].classList.contains('hidden'), false);

/* ---- 30: possession + win-probability gauges ---- */
updateState([P('Hugo', 0, 1, undefined), P('Rival', 1, 3, undefined)]);  // pin left = Blue
vm.runInContext(`handleGame({ event: 'MatchInitialized', data: {} })`, sandbox);
check('gauges reset with the match', vm.runInContext('poss[0] + poss[1]', sandbox), 0);

const gTick = (teamNum, over) => updateState(
  [P('Hugo', 0, 1, undefined), P('Rival', 1, 3, undefined)],
  Object.assign({ Ball: { Speed: 80, TeamNum: teamNum } }, over || {}));

gTick(0); gTick(0); gTick(1);
check('possession: tick share lands on the left team', els['poL'].textContent, '67');
check('possession bar width follows the number', els['poLf'].style.width, '67%');
check('possession splits to exactly 100', els['poR'].textContent, '33');
gTick(1, { bReplay: true });
check('ticks during a goal replay do not count', els['poL'].textContent, '67');

const wpLead = parseInt(els['wpL'].textContent, 10);
check('a 1-0 lead with 4:00 left favours the leader', wpLead > 50, true);
check('win probabilities sum to 100',
      wpLead + parseInt(els['wpR'].textContent, 10), 100);

gTick(0, {
  Teams: [{ Name: 'Blue', TeamNum: 0, Score: 1, ColorPrimary: '1E6DFF' },
          { Name: 'Orange', TeamNum: 1, Score: 1, ColorPrimary: 'FF8C1A' }],
  TimeSeconds: 30, bOvertime: true,
});
check('level scores in sudden-death overtime read 50-50', els['wpL'].textContent, '50');

gTick(0, {
  Teams: [{ Name: 'Blue', TeamNum: 0, Score: 2, ColorPrimary: '1E6DFF' },
          { Name: 'Orange', TeamNum: 1, Score: 0, ColorPrimary: 'FF8C1A' }],
  TimeSeconds: 0, bOvertime: false,
});
check('regulation over with a lead is a certain win', els['wpL'].textContent, '100');

vm.runInContext(`handleGame({ event: 'MatchDestroyed', data: {} })`, sandbox);
check('leaving a match resets possession', vm.runInContext('poss[0] + poss[1]', sandbox), 0);

/* ---- 31: charts tab, player cards, tracker.gg URLs ---- */
vm.runInContext(`selectTab('charts')`, sandbox);
check('Charts tab sits between Scoreboard and Settings',
      els['mtabs'].innerHTML, /Scoreboard[\s\S]*Charts[\s\S]*Settings/);
check('charts pane opens fullscreen', els['menu'].classList.contains('full'), true);
check('without a server fetch the pane says so honestly',
      els['mbody'].innerHTML, /History unavailable/);
vm.runInContext(`selectTab('settings')`, sandbox);
check('settings stays fullscreen until Scoreboard is clicked',
      els['menu'].classList.contains('full'), true);
vm.runInContext(`selectTab('scoreboard')`, sandbox);
check('Scoreboard returns to the match view',
      els['menu'].classList.contains('full'), false);

/* Aggregation maths on the deterministic demo history. */
const rec = JSON.parse(vm.runInContext(`JSON.stringify(record(DEMO_HISTORY))`, sandbox));
check('demo record: 5 wins', rec.w, 5);
check('demo record: 2 losses', rec.l, 2);
check('demo win rate rounds to 71%', rec.pct, 71);
check('demo best streak', rec.best, 2);
const series = JSON.parse(vm.runInContext(`JSON.stringify(ratingSeries(DEMO_HISTORY))`, sandbox));
check('rating series has one point per match', series.length, 7);
check('a winning start lifts the rating above 1000', series[0] > 1000, true);
check('a 5-2 run ends above where it started', series[6] > series[0], true);
const ps = JSON.parse(vm.runInContext(
  `JSON.stringify(playerStats(DEMO_HISTORY, 'name:Nova'))`, sandbox));
check('Nova shared every demo match', ps.together, 7);
check('record with Nova as a teammate', ps.withW + '-' + ps.withL, '5-2');
check('Nova scored across the demos', ps.goals > 0, true);

check('epic id builds a tracker.gg profile URL',
      vm.runInContext(`buildTrackerUrl('Epic|abc123|0')`, sandbox),
      'https://tracker.gg/rocket-league/profile/epic/abc123');
check('steam id builds a tracker.gg profile URL',
      vm.runInContext(`buildTrackerUrl('Steam|76561198000000000|1')`, sandbox),
      'https://tracker.gg/rocket-league/profile/steam/76561198000000000');
check('the Stats API ps4 slug maps to tracker.gg psn',
      vm.runInContext(`buildTrackerUrl('PS4|7872176764328468145|0')`, sandbox),
      'https://tracker.gg/rocket-league/profile/psn/7872176764328468145');
check('ps5 maps to psn too',
      vm.runInContext(`buildTrackerUrl('PS5|12345|0')`, sandbox),
      'https://tracker.gg/rocket-league/profile/psn/12345');
check('unknown platforms are refused',
      vm.runInContext(`buildTrackerUrl('Wii|123|0')`, sandbox), null);
check('a missing id yields null', vm.runInContext(`buildTrackerUrl(null)`, sandbox), null);

/* Player rows carry their platform key for the click-through. */
updateState([
  { Name: 'Hugo', PrimaryId: 'Epic|deadbeef123|0', Shortcut: 1, TeamNum: 0, Score: 300 },
  { Name: 'Rival', PrimaryId: 'Steam|76561198000000000|1', Shortcut: 3, TeamNum: 1, Score: 100 },
]);
check('left rows carry the platform id as key',
      els['ltb'].innerHTML, /data-key="Epic\|deadbeef123\|0"/);
check('right rows carry their key too',
      els['rtb'].innerHTML, /data-key="Steam\|76561198000000000\|1"/);
check('rows expose the display name for the card header',
      els['ltb'].innerHTML, /data-name="Hugo"/);

/* ---- 32: gauge colours follow YOUR team + clear win/loss bar ---- */
check('blue side: win-probability left fill is blue',
      els['wpLf'].classList.contains('bl'), true);
check('blue side: right fill is orange', els['wpRf'].classList.contains('or'), true);
check('blue side: left percentage is blue', els['wpL'].classList.contains('bl'), true);

/* Only team 1 carries Boost -> I am orange -> the LEFT bar must be orange. */
updateState([P('Me', 0, 1, undefined), P('Mate', 0, 2, undefined),
             P('Foe', 1, 3, 66)]);
check('orange side: left fill flips to orange', els['wpLf'].classList.contains('or'), true);
check('orange side: right fill flips to blue', els['wpRf'].classList.contains('bl'), true);
check('orange side: left percentage is orange', els['wpL'].classList.contains('or'), true);
check('orange side: right percentage is blue', els['wpR'].classList.contains('bl'), true);
check('possession bar colours follow the team too',
      els['poLf'].classList.contains('or'), true);

/* The clear win/loss bar lives at the bottom of the SETTINGS pane, not in
 * the charts - charts just show the (now empty) history. */
const chHtml = vm.runInContext('chartsHTML(DEMO_HISTORY)', sandbox);
check('charts pane does NOT carry the clear bar',
      /Clear win\/loss data/.test(chHtml), false);

/* ---- 32b: per-game-mode tabs on the Charts pane ----
 * Demo history: pl 11 x4 (2v2), pl 10 (1v1), pl 23 (Dropshot), pl 12 (3v3). */
check('charts pane opens with a mode tab row',
      /class="modetabs"/.test(chHtml), true);
check('All tab is present and selected',
      /class="gmtab on"[^>]*data-mode="all"/.test(chHtml), true);
check('a played mode gets its own tab',
      /data-mode="2v2"/.test(chHtml), true);
check('Dropshot appears from its playlist id',
      /data-mode="dropshot"/.test(chHtml), true);
check('unplayed modes get NO tab (4v4)',
      /data-mode="4v4"/.test(chHtml), false);
check('4v4 tab removed for good - 4v4 is not a ranked mode',
      /key: '4v4'/.test(html), false);
check('unplayed modes get NO tab (heatseeker)',
      /data-mode="heatseeker"/.test(chHtml), false);
check('unplayed modes get NO tab (hoops)',
      /data-mode="hoops"/.test(chHtml), false);
check('unplayed modes get NO tab (snow day)',
      /data-mode="snowday"/.test(chHtml), false);
check('played-mode tabs carry their visible labels',
      chHtml, /data-mode="2v2"[^>]*>2v2/);

/* Regression: the Charts mode buttons once reused the sidebar's .mtab class,
 * which painted pill-shaped oblongs over the rail buttons. They must stay
 * separate classes, and the sidebar keeps its own bold flat styling. */
check('Charts mode buttons never use the sidebar class',
      /class="mtab/.test(chHtml), false);
const srcHtml = require('fs').readFileSync(
  require('path').join(__dirname, 'public', 'index.html'), 'utf8');
check('Charts buttons ship as .gmtab in the markup builder',
      /class="gmtab\$\{/.test(srcHtml), true);
check('sidebar .mtab keeps its bold 800 weight',
      /\.mtab \{[^}]*font-weight: 800/.test(srcHtml), true);
check('sidebar .mtab carries no pill radius',
      /\.mtab \{[^}]*border-radius/.test(srcHtml), false);

/* Selecting a mode filters the record bar, the sparkline and the history. */
vm.runInContext(`chartMode = '2v2'`, sandbox);
const twoVtwo = vm.runInContext('chartsHTML(DEMO_HISTORY)', sandbox);
check('2v2 tab is selected once chosen',
      /class="gmtab on"[^>]*data-mode="2v2"/.test(twoVtwo), true);
check('All tab releases when a mode is chosen',
      /class="gmtab on"[^>]*data-mode="all"/.test(twoVtwo), false);
check('2v2 record bar shows only 2v2 results (4-0)',
      /<span class="rw">4 W<\/span>[\s\S]*?<span class="rl">0 L<\/span>/.test(twoVtwo), true);
check('2v2 win rate reads 100%', /class="pct">100%/.test(twoVtwo), true);
check('2v2 history rows drop the 1v1/Dropshot matches',
      (twoVtwo.match(/class="hrow"/g) || []).length, 4);
check('filtered team totals count the 2v2 matches only',
      /Matches <b>4<\/b>/.test(twoVtwo), true);

vm.runInContext(`chartMode = 'dropshot'`, sandbox);
const dsHtml = vm.runInContext('chartsHTML(DEMO_HISTORY)', sandbox);
check('Dropshot bar shows its single match', /Matches <b>1<\/b>/.test(dsHtml), true);
check('Dropshot row keeps its playlist name', /Dropshot/.test(dsHtml), true);

/* A mode that stops having matches must fall back to All rather than
 * render an empty pane. */
vm.runInContext(`chartMode = 'hoops'`, sandbox);
const back = vm.runInContext('chartsHTML(DEMO_HISTORY)', sandbox);
check('an empty mode selection resets to All',
      /class="gmtab on"[^>]*data-mode="all"/.test(back), true);
vm.runInContext(`chartMode = 'all'`, sandbox);

/* The arena fallback classifies a generic private match as Dropshot. */
check('Core 707 arena maps to the dropshot mode tab',
      vm.runInContext(`modeKeyOf({ playlist: 6, arena: 'Core707_P' })`, sandbox),
      'dropshot');
check('a normal stadium stays out of the mode list',
      vm.runInContext(`modeKeyOf({ playlist: 6, arena: 'Stadium_P' })`, sandbox),
      null);
vm.runInContext(`selectTab('settings')`, sandbox);
check('settings pane shows the clear win/loss bar at the bottom',
      els['mbody'].innerHTML, /clrHist[^>]*>Clear win\/loss data/);
vm.runInContext('clearWinLoss()', sandbox);
vm.runInContext(`selectTab('charts')`, sandbox);   // historyCleared -> empty
check('clearing empties the charts',
      els['mbody'].innerHTML, /No matches tracked yet/);
check('cleared charts keep the honest empty state',
      els['mbody'].innerHTML, /play a match and it lands here/);

/* ---- 33: updater - Settings section, confirm token, sidebar badge ---- */
vm.runInContext(`selectTab('settings')`, sandbox);
check('settings pane carries an Updates section',
      els['mbody'].innerHTML, /gname">Updates[\s\S]*updStatus[\s\S]*updBtn/);
check('update button ships hidden until a check reports something',
      els['mbody'].innerHTML, /tbtn hidden" id="updBtn"/);

/* The client must send the confirmation token the server now demands - a
 * bare POST is refused (safeguard after the accidental wipe). Stub fetch
 * just long enough to record the call, synchronously. */
const fetchCalls = [];
sandbox.fetch = (url, opts) => {
  fetchCalls.push({ url, opts });
  return { then() { return this; }, catch() { return this; } };
};
vm.runInContext('clearWinLoss()', sandbox);
delete sandbox.fetch;
const clearCall = fetchCalls.find(c => c.url === '/clear-history');
check('clear sends a POST to /clear-history', !!clearCall, true);
check('clear carries the CLEAR confirmation token',
      (clearCall && clearCall.opts && clearCall.opts.body) || 'MISSING',
      '{"confirm":"CLEAR"}');

/* A synchronous thenable makes checkUpdate run inline, so the badge can be
 * asserted without an event loop. It must chain values like a real promise:
 * r.json() feeds the next callback, that callback's result feeds the next. */
function syncFetch(firstVal) {
  let val = firstVal;
  return {
    then(cb) { try { val = cb(val); } catch (_) { /* keep going */ } return this; },
    catch() { return this; },
  };
}
const updResp = { ok: true, current: '1.0.0', latest: '1.1.0', update: true };
sandbox.fetch = () => syncFetch({ json: () => updResp });
vm.runInContext('checkUpdate()', sandbox);
delete sandbox.fetch;
check('update available: Settings tab shows the badge dot',
      els['mtabs'].innerHTML, /data-tab="settings"[\s\S]*upd-dot/);
check('update available: status names the new version',
      vm.runInContext('updateInfo.latest', sandbox), '1.1.0');
check('update pending is true after a positive check',
      vm.runInContext('updatePending()', sandbox), true);

/* Up-to-date: the dot must disappear. */
sandbox.fetch = () => syncFetch({ json: () => ({ ok: true, current: '1.0.0', latest: '1.0.0', update: false }) });
vm.runInContext('checkUpdate()', sandbox);
delete sandbox.fetch;
check('up to date: no badge dot on Settings',
      /upd-dot/.test(els['mtabs'].innerHTML), false);
check('up to date: updatePending flips back to false',
      vm.runInContext('updatePending()', sandbox), false);

/* ---- 34: no console window may ever pop from the server ----
 * After an in-app update the server runs detached with NO console, so any
 * execFile child without windowsHide would pop a visible window (tasklist
 * alone would flash one every 2 seconds). Every execFile must hide. */
const srvSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const execCalls = [...srvSrc.matchAll(/execFile\(/g)].length;
const execHidden = [...srvSrc.matchAll(/execFile\(/g)]
  .filter(m => srvSrc.slice(m.index, m.index + 300).includes('windowsHide: true')).length;
check('server.js spawns console children via execFile', execCalls >= 5, true);
check('every execFile sets windowsHide (no popping windows)',
      execHidden === execCalls, true);

/* ---- tracker.gg bridge: slug, headers, hosts, body parsing ---- */
check('the pull uses the slug tracker.gg actually serves',
      /api\/v2\/rocket-league\/standard\/profile/.test(srvSrc), true);
check('the dead rocketleague.tracker.gg host is gone from the server',
      srvSrc.includes('rocketleague.tracker.gg'), false);
check('the pull runs through curl.exe, window hidden',
      /execFile\('curl\.exe'[\s\S]{0,200}?windowsHide: true/.test(srvSrc), true);
check('the pull carries the site-context headers the SPA sends',
      srvSrc.includes("'Origin: https://tracker.gg'") &&
      srvSrc.includes("'sec-fetch-site: same-site'"), true);
check('the profile button host is tracker.gg now',
      srcHtml.includes('https://tracker.gg/rocket-league/profile/'), true);
check('the dead host is gone from the page too',
      srcHtml.includes('rocketleague.tracker.gg'), false);

/* The pure pieces, executed for real against real response bodies. */
const trkStart = srvSrc.indexOf('function mapTrackerPlatform');
const trkEnd = srvSrc.indexOf('function getTracker');
check('the bridge pieces are extractable', trkStart > 0 && trkEnd > trkStart, true);
const trkCtx = {};
vm.createContext(trkCtx);
vm.runInContext(srvSrc.slice(trkStart, trkEnd), trkCtx);
check('server maps PS4 to psn', vm.runInContext(`mapTrackerPlatform('PS4')`, trkCtx), 'psn');
check('server passes epic through unchanged',
      vm.runInContext(`mapTrackerPlatform('Epic')`, trkCtx), 'epic');
const trkSample = JSON.stringify({
  data: { platformInfo: { platformSlug: 'epic' }, segments: [
    { metadata: { name: 'Lifetime' }, stats: { wins: { value: 42 } } },
    { metadata: { name: 'Ranked Doubles 2v2' }, stats: {
        tier: { metadata: { name: 'Champion II' } },
        division: { metadata: { name: 'Division I' } },
        rating: { value: 1234 }, matchesPlayed: { value: 30 } } },
    { metadata: { name: 'Ranked Duel 1v1' }, stats: {
        tier: { metadata: { name: 'Gold I' } },
        division: { metadata: { name: 'Division II' } },
        rating: { value: 500 }, matchesPlayed: { value: 5 } } },
    { metadata: { name: 'Casual' }, stats: {
        tier: { metadata: { name: 'Unranked' } },
        rating: { value: 9999 }, matchesPlayed: { value: 500 } } },
    { metadata: { name: 'Hoops' }, stats: { peakRating: { value: 4000 } } },
  ] },
});
const trkOk = JSON.parse(vm.runInContext(
  'JSON.stringify(parseTrackerBody(' + JSON.stringify(trkSample) + '))', trkCtx));
check('a profile body becomes ok with main-playlist rank, mmr and wins',
      [trkOk.ok, trkOk.tier, trkOk.rank, trkOk.mmr, trkOk.wins].join('|'),
      'true|Ranked Doubles 2v2|Champion II Division I|1234|42');
check('the most-played ranked playlist wins over a more-rated casual one',
      trkOk.mmr, 1234);
const trkMiss = JSON.parse(vm.runInContext(
  `JSON.stringify(parseTrackerBody('{"errors":[{"code":"NotFound","message":"Not found"}]}'))`,
  trkCtx));
check('NotFound becomes an honest no-profile', trkMiss.reason, 'no-profile');
const trkHtml = JSON.parse(vm.runInContext(
  `JSON.stringify(parseTrackerBody('<!doctype html><title>Access Blocked</title>'))`, trkCtx));
check('an Access Blocked page stays blocked',
      trkHtml.ok + '/' + trkHtml.reason, 'false/blocked');
const trk500 = JSON.parse(vm.runInContext(
  `JSON.stringify(parseTrackerBody('{"errors":[{"code":null,"message":"An unhandled exception"}]}'))`,
  trkCtx));
check('a TRN 500 is not mistaken for a profile', trk500.ok, false);
check('the route lets digit platforms through (ps4/ps5)',
      srvSrc.includes('^[a-z0-9]{2,6}$'), true);
check('a Warden challenge backs the cache off instead of hammering',
      srvSrc.includes('Warden') && srvSrc.includes('900e3'), true);
check('pulls share one spaced lane so bursts never trip the WAF',
      srvSrc.includes('TRACKER_SPACING_MS') && srvSrc.includes('trackerNextAt') &&
      srvSrc.includes('trackerBlockedUntil'), true);
check('concurrent requests for one player share a single pull',
      srvSrc.includes('trackerPending'), true);

/* ---- 35: bottom-left name, the player page and the Incognito switch ----
 * The Stats API has no local-player field, so the SERVER deduces the name
 * from your own team's rosters over the last 2-3 games, the rail shows it
 * in the bottom-left corner, and clicking it opens the player page - whose
 * Incognito switch stops RECORDING only (live view + old charts untouched). */
check('rail carries the identity button', /id="railMe"/.test(srcHtml), true);
check('identity button is pinned to the bottom of the rail',
      /\.railme \{[^}]*margin-top: auto/.test(srcHtml), true);
check('rail ships an incognito dot on that button',
      /class="incdot"/.test(srcHtml) && /\.railme\.inc \.incdot \{[^}]*display: block/.test(srcHtml), true);
check('name is undecided before any game', els['railName'].textContent, 'Playing as…');
check('undecided name is dimmed', els['railName'].classList.contains('dim'), true);
check('incognito starts OFF (no dot on the rail)', els['railMe'].classList.contains('inc'), false);
check('the player page is never a sidebar button',
      /data-tab="you"/.test(els['mtabs'].innerHTML), false);

els['railMe'].click();
check('clicking the name opens the page fullscreen', els['menu'].classList.contains('full'), true);
check('page says the identity is still pending', els['mbody'].innerHTML, /Not identified yet/);
check('page explains the 2-3 game rule', els['mbody'].innerHTML, /after 2-3 games/);
check('page holds the Incognito switch', els['mbody'].innerHTML, /id="incSw"/);
check('switch renders as OFF', els['mbody'].innerHTML, /class="sw" id="incSw"/);
check('incognito tag reads Off', els['mbody'].innerHTML, /class="youtag">Off</);
check('page promises old Charts data survives', els['mbody'].innerHTML, /everything already in\s+Charts stays/);

/* The switch talks to the SERVER (only it writes history.json). */
const meCalls = [];
const stubMe = body => {
  meCalls.length = 0;
  sandbox.fetch = (url, opts) => {
    meCalls.push({ url, opts });
    return syncFetch({ json: () => ({ ok: true, settings: { incognito: body } }) });
  };
  vm.runInContext('toggleIncognito()', sandbox);
  delete sandbox.fetch;
};
stubMe(true);
const incCall = meCalls.find(c => c.url === '/settings');
check('switch POSTs the setting to /settings', !!incCall, true);
check('POST body turns incognito on',
      (incCall && incCall.opts && incCall.opts.body) || 'MISSING', '{"incognito":true}');
check('client believes incognito is on', vm.runInContext('incognito', sandbox), true);
check('rail dot lights up', els['railMe'].classList.contains('inc'), true);
check('page retags to On', els['mbody'].innerHTML, /class="youtag on">On</);
check('switch renders as ON', els['mbody'].innerHTML, /class="sw on" id="incSw"/);
check('the page confirms recording stopped',
      (els['youNote'] || {}).textContent || '', /no longer recorded/);

stubMe(false);
check('switch turns incognito back off', vm.runInContext('incognito', sandbox), false);
check('rail dot clears', els['railMe'].classList.contains('inc'), false);
check('page retags to Off again', els['mbody'].innerHTML, /class="youtag">Off</);

/* The server pushes the deduced name over SSE -> rail + page repaint. */
vm.runInContext(
  `applyMe({ name: 'Cyphør', id: 'Epic|aa|0', games: 3, incognito: false, candidates: [] })`,
  sandbox);
check('SSE name paints the bottom-left rail', els['railName'].textContent, 'Cyphør');
check('avatar takes the initial', els['railAv'].textContent, 'C');
check('known name is no longer dimmed', els['railName'].classList.contains('dim'), false);
check('page shows the deduced name', els['mbody'].innerHTML, /class="pname">Cyphør</);
check('page states how many games it took', els['mbody'].innerHTML, /across your last\s+3 games/);
check('page names the platform', els['mbody'].innerHTML, /class="mdim">Epic</);

/* Ambiguity (a regular party queue) is reported as candidates, never guessed. */
vm.runInContext(
  `applyMe({ name: null, id: null, games: 3, incognito: false, candidates: [
      { id: 'Epic|aa|0', name: 'Cyphør' }, { id: 'Epic|bb|0', name: 'Buddy' }] })`,
  sandbox);
check('undecided page asks who you are', els['mbody'].innerHTML, /Who are you\?/);
check('both constant candidates are offered', els['mbody'].innerHTML,
      /data-me="Epic\|aa\|0"[^>]*>Cyphør[\s\S]*data-me="Epic\|bb\|0"[^>]*>Buddy/);
check('rail falls back to the placeholder', els['railName'].textContent, 'Playing as…');

meCalls.length = 0;
sandbox.fetch = (url, opts) => { meCalls.push({ url, opts }); return syncFetch({ json: () => ({}) }); };
vm.runInContext(`confirmMe('not-a-candidate')`, sandbox);
delete sandbox.fetch;
check('an id the server never deduced is refused', meCalls.length, 0);

sandbox.fetch = (url, opts) => {
  meCalls.push({ url, opts });
  return syncFetch({ json: () => ({
    ok: true, name: 'Cyphør', id: 'Epic|aa|0', games: 3,
    incognito: false, candidates: [],
  }) });
};
vm.runInContext(`confirmMe('Epic|aa|0')`, sandbox);
delete sandbox.fetch;
const confCall = meCalls.find(c => c.url === '/me');
check('tapping your name POSTs to /me', !!confCall, true);
check('confirm body carries the chosen candidate',
      (confCall && confCall.opts && confCall.opts.body) || 'MISSING',
      '{"confirm":"Epic|aa|0"}');
check('rail takes the confirmed name', els['railName'].textContent, 'Cyphør');
check('page settles on the confirmed identity', els['mbody'].innerHTML, /class="pname">Cyphør</);

/* ---- 36: server side - the incognito gate and the identity endpoints ---- */
check('incognito ships default OFF', /incognito: false/.test(srvSrc), true);
check('settings.json load restores a stored switch',
      /typeof s\.incognito === 'boolean'\) settings\.incognito = s\.incognito/.test(srvSrc), true);
check('settings POST accepts only a boolean incognito',
      /hasOwnProperty\.call\(s, 'incognito'\)[\s\S]{0,200}typeof s\.incognito === 'boolean'/.test(srvSrc), true);
const gateAt = srvSrc.indexOf('if (settings.incognito)');
const pushAt = srvSrc.indexOf('history.push(rec)');
check('the incognito gate sits before the only history write',
      gateAt > 0 && pushAt > 0 && gateAt < pushAt, true);
check('a gated match returns without recording',
      /if \(settings\.incognito\) \{[\s\S]{0,900}?\r?\n\s+return;\r?\n\s+\}/.test(srvSrc), true);
check('unknown-event payloads also stop hitting disk while private',
      /if \(!settings\.incognito\) fs\.appendFile\(UNKNOWN_LOG/.test(srvSrc), true);
check('server exposes GET /me', /url === '\/me'\)/.test(srvSrc), true);
check('POST /me only accepts a deduced candidate',
      /\.find\(c => c\.id === JSON\.parse\(body \|\| '\{\}'\)\.confirm\)/.test(srvSrc), true);
check('SSE pushes identity + incognito to every page',
      /Object\.assign\(\{ type: 'me' \}, meState\(\)\)/.test(srvSrc), true);
check('the live view is never gated - only recording is',
      srvSrc.indexOf('if (settings.incognito)') > srvSrc.indexOf("event === 'MatchEnded'"), true);

/* ---- 36b: only RANKED matches reach history ---- */
const rankedSet = /const RANKED_PLAYLISTS = new Set\(\[([\s\S]*?)\]\)/.exec(srvSrc);
const rankedIds = rankedSet
  ? rankedSet[1].replace(/\/\/[^\n]*/g, '').match(/\d+/g).map(Number) : [];
check('the allowlist holds exactly the ranked playlists',
      JSON.stringify(rankedIds), JSON.stringify([10, 11, 12, 13, 27, 28, 29, 30]));
const rankedAt = srvSrc.indexOf('RANKED_PLAYLISTS.has(rec.playlist)');
check('the ranked gate sits before the only history write',
      rankedAt > 0 && rankedAt < srvSrc.indexOf('history.push(rec)'), true);
check('a non-ranked match returns without recording',
      /if \(!RANKED_PLAYLISTS\.has\(rec\.playlist\)\) \{[\s\S]{0,600}?\r?\n\s+return;\r?\n\s+\}/.test(srvSrc), true);
check('skipped matches still feed identity detection',
      /if \(!RANKED_PLAYLISTS[\s\S]{0,600}?liveRosters\.push/.test(srvSrc), true);

/* ---- 37: the deduced-name heuristic, run for real ----
 * Extracted straight from server.js and executed on synthetic rosters, so
 * the rule ("the one player on your side in the last 2-3 games") is tested,
 * not just the fact that the code mentions it. */
const idStart = srvSrc.indexOf('function teamRoster');
const idEnd = srvSrc.indexOf('/* What the dashboard is told');
check('identity functions are present in server.js', idStart > 0 && idEnd > idStart, true);
const idCtx = { history: [] };
vm.createContext(idCtx);
vm.runInContext(srvSrc.slice(idStart, idEnd), idCtx);
const deduce = (hist, live) => JSON.parse(vm.runInContext(
  'history = ' + JSON.stringify(hist) +
  '; liveRosters = ' + JSON.stringify(live || []) +
  '; JSON.stringify(deduceMe())', idCtx));
const mkGame = (at, myTeam, mine, theirs) => ({
  endedAt: at, myTeam,
  players: mine.map(x => ({ id: x[0], name: x[1], team: myTeam }))
            .concat(theirs.map(x => ({ id: x[0], name: x[1],
                                       team: myTeam === 1 ? 0 : 1 }))),
});
const OPP = [['Epic|zz|0', 'Foe'], ['Epic|yy|0', 'Rival2']];
const solo  = mkGame('2026-12-22T10:00:00.000Z', 1, [['Epic|aa|0', 'Cyphør']], OPP);
const duo   = mkGame('2026-12-22T10:20:00.000Z', 1,
                     [['Epic|aa|0', 'Cyphør'], ['Epic|bb|0', 'Buddy']], OPP);
const trio  = mkGame('2026-12-22T10:40:00.000Z', 1,
                     [['Epic|aa|0', 'Cyphør'], ['Epic|cc|0', 'RandomOne']], OPP);
const spect = mkGame('2026-12-22T10:50:00.000Z', null, [], []);
/* the same party queue three games running: nobody can be picked out */
const PARTY = [['Epic|aa|0', 'Cyphør'], ['Epic|bb|0', 'Buddy']];
const p1 = mkGame('2026-12-21T10:00:00.000Z', 1, PARTY, OPP);
const p2 = mkGame('2026-12-21T10:20:00.000Z', 1, PARTY, OPP);
const p3 = mkGame('2026-12-21T10:40:00.000Z', 0, PARTY, OPP);   // side flips, party stays

const asJson = v => JSON.stringify(v);

check('one game is not enough to claim a name',
      asJson(deduce([solo])), asJson({ candidates: [], games: 1 }));
check('two games with you alone pin the name down',
      asJson(deduce([solo, trio])),
      asJson({ key: 'Epic|aa|0', name: 'Cyphør', games: 2 }));
check('rotating team-mates never survive the intersection',
      asJson(deduce([solo, duo, trio])),
      asJson({ key: 'Epic|aa|0', name: 'Cyphør', games: 3 }));
check('the opponents are never candidates',
      asJson(deduce([solo, trio])).includes('Foe'), false);
const partyHit = deduce([p1, p2, p3]);
check('a constant party queue stays undecided (no guessing)',
      partyHit.key, undefined);
check('both party candidates are offered with their names',
      asJson(partyHit.candidates),
      asJson([{ id: 'Epic|aa|0', name: 'Cyphør' }, { id: 'Epic|bb|0', name: 'Buddy' }]));
check('a spectating match is skipped, not counted as evidence',
      asJson(deduce([solo, spect, trio])),
      asJson({ key: 'Epic|aa|0', name: 'Cyphør', games: 2 }));
const liveHit = JSON.parse(vm.runInContext(
  'history = ' + JSON.stringify([solo]) +
  '; liveRosters = [{ at: ' + JSON.stringify(trio.endedAt) +
  ', roster: teamRoster(' + JSON.stringify(trio) + ') }]' +
  '; JSON.stringify(deduceMe())', idCtx));
check('a match watched under incognito still counts as evidence',
      asJson(liveHit), asJson({ key: 'Epic|aa|0', name: 'Cyphør', games: 2 }));

/* A tie in the last 3 games is widened to the WHOLE history before anything
 * is offered as a guess: you are in every one of your own games, a regular
 * team-mate can easily have missed one. Only a tie that survives the entire
 * history stays undecided. */
const e1 = mkGame('2026-12-20T10:00:00.000Z', 1, [['Epic|aa|0', 'Cyphør']], OPP);
const e2 = mkGame('2026-12-20T10:20:00.000Z', 1, [['Epic|aa|0', 'Cyphør']], OPP);
const widened = deduce([e1, e2, p1, p2, p3]);
check('last-3 tie widens to the whole history', widened.key, 'Epic|aa|0');
check('widening counts every game it used', widened.games, 5);
check('a tie that survives the whole history stays a tie', partyHit.games, 3);

console.log(failed ? '\nRESULT: SOME TESTS FAILED' : '\nRESULT: ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
