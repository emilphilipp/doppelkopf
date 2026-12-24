// Doppelkopf web UI: local play vs bots, pass-and-play (several humans on one device), online play via PeerJS.
// The host's browser runs the game; online players only receive their own view (no hidden cards).
// Rules, bots and the network run in Rust (dokors.wasm) behind doko.js; this file is presentation and networking.
'use strict';
const $ = id => document.getElementById(id);
const E = Doko;

const BOT_TYPES = {
  dmc: { label: 'Bot: KI (Stark, trainiert)', bot: 'dmc' },
  heuristic: { label: 'Bot: Einfach (Regeln)', bot: 'heuristic' },
  'uct-fast': { label: 'Bot: Mittel (UCT schnell)', bot: 'uct', opts: { dets: 5, iters: 300 } },
  uct: { label: 'Bot: Stark (UCT Sievers)', bot: 'uct', opts: { dets: 10, iters: 1000 } },
  'uct-strong': { label: 'Bot: Sehr stark (UCT)', bot: 'uct', opts: { dets: 30, iters: 3000 } },
  random: { label: 'Bot: Zufall', bot: 'random' },
};
const SEAT_TYPES = Object.assign({ human: 'Mensch (dieses Gerät)', remote: 'Online-Mitspieler' },
  Object.fromEntries(Object.entries(BOT_TYPES).map(([k, b]) => [k, b.label])));
const isBot = t => t in BOT_TYPES;

const store = {
  get(k, d) { try { const x = localStorage.getItem('doko.' + k); return x ? JSON.parse(x) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('doko.' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
};
let cfg = store.get('cfg', null) || { names: ['Du', 'Anna', 'Ben', 'Clara'], seats: ['human', 'dmc', 'dmc', 'dmc'],
  ruleset: 'house', listGames: 24 };
if (!cfg.ruleset) { cfg.ruleset = 'house'; cfg.listGames = 24; delete cfg.rules; }   // configs from before the house rules
const rulesOf = c => Object.assign({}, c.ruleset === 'ddv' ? E.DEFAULT_RULES : E.HOUSE_RULES, { listGames: c.listGames || 24 });

// display prefs: design (skin), bot speed, auto-collect tricks, 2-tap card play, coach/Q
let speed = Math.max(1, store.get('speed', 1.6));   // 1 = fastest offered
let autoAck = store.get('autoAck', true);           // auto-collect completed tricks after a short pause (tap table to skip)
let twoTap = store.get('twoTap', false);            // opt-in: first tap selects card, second tap plays it
let coachOn = store.get('coachLive', false);        // live: the coach's cost in points on each of my cards (the review after a game works without it)
let showQ = store.get('showQ', false);              // show the network's opinion (expected points, or % for a policy network) next to my options

// anonymous game log (to train and test the KI on games with people): deal, seats, moves, result — no names, no IP
const LOG_URL = 'https://doko-log.doko-games.workers.dev/games';   // log-worker/ (Cloudflare); '' = logging off
const logHere = window.DOKO_LOG_SEND || (LOG_URL && location.hostname === 'emilphilipp.github.io');
let logGames = store.get('logGames', true);
function sendLog(rec) {
  const body = JSON.stringify(rec);
  if (window.DOKO_LOG_SEND) return window.DOKO_LOG_SEND(body);
  fetch(LOG_URL, { method: 'POST', body, headers: { 'Content-Type': 'text/plain' }, keepalive: true }).catch(() => { /* offline: the game is just not logged */ });
}
function setSkin(k) {
  document.documentElement.dataset.skin = k; store.set('skin', k);
  document.querySelectorAll('.skin-pick').forEach(b => b.setAttribute('aria-pressed', b.dataset.s === k));
}
setSkin(document.documentElement.dataset.skin || 'klar');
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && userDialog) { e.preventDefault(); if (review && review.open) { review.open = false; } userClose(); return; }
  if ((e.key === 'Enter' || e.key === ' ') && !$('ov').classList.contains('on') && G && (G.waitAck || G.pauseUntil > 0)) { e.preventDefault(); ackTrick(); }
});
$('ov').onclick = e => { if (e.target === $('ov') && userDialog) { if (review && review.open) review.open = false; userClose(); } };
$('b-coach').setAttribute('aria-pressed', coachOn);
$('facts').open = store.get('factsOpen', false); $('facts').ontoggle = () => store.set('factsOpen', $('facts').open);
$('b-coach').onclick = () => {
  const v = mode === 'client' ? client.v : G && G.state;
  if (mode === 'client') return toast('Coach ist im Online-Modus nur für den Gastgeber verfügbar.');
  if (v && v.rules && v.rules.withNines) return toast('Coach gibt es nur mit den Hausregeln (ohne Neunen).');
  coachOn = !coachOn; store.set('coachLive', coachOn); $('b-coach').setAttribute('aria-pressed', coachOn);
  toast(coachOn ? 'Coach an: jede spielbare Karte zeigt, wie viele Punkte sie kostet (★ = beste).' : 'Coach aus – die Analyse am Spielende gibt es trotzdem.');
  refresh();
};
$('practice-exit').onclick = () => {
  if (G && G.practice) endPractice();
  else if (G && koehlerOn()) { cfg = Object.assign({}, cfg, { koehler: false }); store.set('cfg', cfg); userDialog = false; closeDialog(); startMatch(); }
};
$('mid').addEventListener('mouseenter', () => {
  hoverMid = true;
  if (G && G.pauseUntil > 0 && !G.waitAck) renderLocal();
});
$('mid').addEventListener('mouseleave', () => {
  hoverMid = false;
  if (G && G.pauseUntil > 0 && !G.waitAck) {
    if (Date.now() >= G.pauseUntil) { G.pauseUntil = 0; update(); }
    else renderLocal();
  }
});

let mode = 'local';          // 'local' | 'host' | 'client'
let G = null;                // match state (local / host)
let viewSeat = 0, coverFor = -1, userDialog = false;
let pickedCard = -1;         // for twoTap mode
let hoverMid = false;        // mouse hovering over the trick in the middle holds auto-collect
let lastTrickSig = '', prevTrickIds = [];   // to animate only newly played trick cards
let pendingCallouts = [];                   // [{ q, txt }] popped once on the seat without re-triggering on re-render
let seenAnn = 0, seenSchwein = -1, seenResv = [null, null, null, null], seenGameNo = -1;
let client = { conn: null, seat: -1, v: null, meta: null };
let peer = null, roomCode = '', remote = [null, null, null, null];

// ---- bots (web worker, main-thread fallback) ------------------------------------------------------
let worker = null, botWaiting = null, botReq = 0, botTimer = 0;
try {
  worker = new Worker('worker.js?v=44');
  worker.onmessage = e => 'koehler' in e.data ? gotKoehler(e.data) : ('coach' in e.data || 'q' in e.data || 'review' in e.data || 'preds' in e.data ? ('coach' in e.data && gotCoach(e.data), 'q' in e.data && gotQ(e.data), 'review' in e.data && gotReview(e.data), 'preds' in e.data && gotSignals(e.data)) : e.data.err ? workerBroken(e.data.err) : botWaiting && botWaiting(e.data));
  worker.onerror = e => { if (e.preventDefault) e.preventDefault(); workerBroken(e.message || 'worker error'); };
} catch (e) { worker = null; }
// the worker failed (script error, stale cached file, hang): bots continue on the main thread with the simple rules
function workerBroken(why) {
  if (!worker) return;
  console.warn('bot worker failed:', why); worker = null; clearTimeout(botTimer);
  toast('KI-Bot nicht verfügbar – die Bots spielen nach einfachen Regeln. Bitte Seite neu laden.');
  if (botWaiting) { botWaiting = null; if (G) { G.thinking = false; update(); } }
  if (G && G.dealing) { G.dealing = 0; dealNormal(); }
}
function askBot(seat, cb) {
  const t = BOT_TYPES[G.cfg.seats[seat]], view = E.view(G.state, seat), legal = E.legalActions(G.state);
  const seed = (Math.random() * 2 ** 32) >>> 0, id = ++botReq;
  if (worker) {
    botWaiting = d => { if (d.id === id) { botWaiting = null; clearTimeout(botTimer); cb(d.a, d.vals, d.model); } };
    clearTimeout(botTimer); botTimer = setTimeout(() => workerBroken('no answer after 60 s'), 60000);
    worker.postMessage({ id, view, legal, bot: t.bot, opts: t.opts || {}, seed });
  }
  else setTimeout(() => cb(E.BOTS[t.bot === 'dmc' ? 'heuristic' : t.bot].make(t.opts || {})(view, legal, E.rng(seed))), 0);   // no worker: no network
}

// ---- the network's opinion on my options (expected points per legal action, or for a policy network the chance
// it would pick each one; asked from the worker) -----------
let qShown = { key: '', q: null }, qAsked = { id: 0, key: '' }, qPct = false;
function wantQ(v, legal) {   // cached values for this decision, or null (then asks the worker and re-renders on reply)
  const key = JSON.stringify([v.seat, v.phase, v.hands[v.seat], v.trick, v.tricks.length, v.resv, v.povGiven, v.povBack, v.annBy, legal]);
  if (qShown.key === key) return qShown.q;
  if (worker && qAsked.key !== key) { qAsked = { id: ++botReq, key }; worker.postMessage({ id: qAsked.id, view: v, legal, q: true }); }
  return null;
}
function gotQ(d) {
  if (d.id !== qAsked.id) return;
  qShown = { key: qAsked.key, q: d.q }; qPct = !!d.pct;
  if (!d.q && !gotQ.warned) { gotQ.warned = true; toast('KI-Tipps gibt es nur mit den Hausregeln'); }
  refresh();
}
// ---- coach: how many points each of my cards costs compared with the coach's best card. Values come from a separate
// network trained on what each card is worth from the player's own view (it never sees the hidden cards). Live: a badge
// on each card; after the game: a review of every card I played (replayed from the game record) --------------------
let coachShown = { key: '', d: null }, coachAsked = { id: 0, key: '' };
const coachKey = (v, legal) => JSON.stringify(['c', v.seat, v.phase, v.turn, v.hands[v.seat], v.trick, v.tricks.length, v.resv, v.annBy, legal]);
function wantCoach(v, legal) {
  const key = coachKey(v, legal);
  if (coachShown.key === key) return coachShown.d;
  if (worker && coachAsked.key !== key) { coachAsked = { id: ++botReq, key }; worker.postMessage({ id: coachAsked.id, view: v, legal, coachQ: true }); }
  return null;
}
function gotCoach(d) { if (d.id === coachAsked.id) { coachShown = { key: coachAsked.key, d: d.coach }; if (coachOn) refresh(); } }
// labels as in chess reviews; thresholds in expected points per game (the coach's costs were checked against real play-outs)
const COACH_LEVELS = [[0.05, 'best', '★', 'Beste Wahl'], [0.25, 'good', '✓', 'Gut'], [1, 'inacc', '?!', 'Ungenau'], [2.5, 'mistake', '?', 'Fehler'], [1e9, 'blunder', '??', 'Grober Fehler']];
const coachLevel = c => COACH_LEVELS.find(([t]) => c < t);
const ratedCards = legal => legal.map((x, i) => i).filter(i => legal[i] < E.ACT_ANN);
function cardCosts(legal, vals) {   // card type → cost vs the coach's best card
  const cards = ratedCards(legal), b = cards.reduce((m, i) => vals[i] > vals[m] ? i : m, cards[0]), out = {};
  for (const i of cards) out[legal[i] >> 1] = Math.max(0, vals[b] - vals[i]);
  return { costs: out, best: legal[b] };
}
// Announcements: announcing now vs not (not = the best card on my turn, or "pass" when asked out of turn); keyed by
// action, "not announcing" under E.ACT_ANN
function annCosts(legal, vals) {
  let vNo = -Infinity; legal.forEach((a, i) => { if (a <= E.ACT_ANN) vNo = Math.max(vNo, vals[i]); });
  let best = vNo, bestA = E.ACT_ANN; legal.forEach((a, i) => { if (isAnn(a) && vals[i] > best) { best = vals[i]; bestA = a; } });
  const out = { [E.ACT_ANN]: best - vNo }; legal.forEach((a, i) => { if (isAnn(a)) out[a] = best - vals[i]; });
  return { costs: out, best: bestA };
}
// Vorbehalte: cost vs the coach's best option for the whole list (c), split into this game (g) and the rest of the
// list (r), both relative to that option (positive = better than it) — they differ when a solo uses up the Pflichtsolo.
// The whole-list values are learned from this game's points + the value of the list situation afterwards, measured on
// simulated lists (rl/list_value.py; until 25 Nov they came from the critic, which undervalued a good Pflichtsolo).
function resvCosts(legal, d) {
  const b = d.vals.reduce((m, x, i) => x > d.vals[m] ? i : m, 0), out = {};
  legal.forEach((a, i) => { const g = d.game ? d.game[i] - d.game[b] : null;
    out[a] = { c: Math.max(0, d.vals[b] - d.vals[i]), g, r: g === null ? null : d.vals[i] - d.vals[b] - g }; });
  return { costs: out, best: legal[b] };
}
// Armut: giving all trumps is no choice (they must all go); a card step is rated only when there is a real choice
const povForced = (v, legal) => v.phase === 'povGive' && legal.length <= 3 - v.povGiven.length;
const isPovCards = ph => ph === 'povGive' || ph === 'povReturn';
function optCosts(legal, vals) {   // plain options (take the Armut or not): action → cost vs the coach's best
  const b = vals.reduce((m, x, i) => x > vals[m] ? i : m, 0), out = {};
  legal.forEach((a, i) => { out[a] = vals[b] - vals[i]; });
  return { costs: out, best: legal[b] };
}
function costBadge(c) {
  const [, cls, sign] = coachLevel(c);
  return `<small class="cq ${cls}" title="${coachLevel(c)[3]}: kostet im Schnitt ${c.toFixed(2)} Punkte">${c < 0.05 ? '★' : '−' + c.toFixed(1)}</small>`;
}
const fmtG = g => `${g >= 0.05 ? '+' : g <= -0.05 ? '−' : '±'}${Math.abs(g).toFixed(1)}`;
const gameTag = (g, r) => g === null || g === undefined ? '' : `<small class="cg" title="nur dieses Spiel">Spiel ${fmtG(g)}</small><small class="cg" title="Rest der Liste: Pflichtsolo erfüllt oder noch offen">Rest ${fmtG(r)}</small>`;
function annBadge(costs, a) {   // ★ +gain when announcing is the coach's choice, else what it costs
  const c = costs[a];
  return c < 0.05 && costs[E.ACT_ANN] >= 0.05 ? `<small class="cq best" title="Beste Wahl: bringt im Schnitt ${costs[E.ACT_ANN].toFixed(2)} Punkte">★ +${costs[E.ACT_ANN].toFixed(1)}</small>` : costBadge(c);
}
// certain facts (dokors/src/facts.rs, in every view): only what follows from the play so far and my own cards — teams
// that are public, who can't follow a suit, the cards still out (and who must have them), card points won
const CLS_DE = ['♣', '♠', '♥', '♦', 'Trumpf'];
function factsHTML(f, seat, names) {
  const nm = q => q === seat ? 'Du' : esc(names[q]), seats = [0, 1, 2, 3], others = [1, 2, 3].map(r => (seat + r) % 4);
  const out = t => Array(Math.max(0, f.unseen[t])).fill(E.cardName(t * 2)), L = [];
  const side = p => seats.filter(q => f.team[q] === p), open = seats.filter(q => f.team[q] === null);
  L.push('<b>Parteien:</b> ' + [side(1).length ? `Re: ${side(1).map(nm).join(', ')}` : '', side(0).length ? `Kontra: ${side(0).map(nm).join(', ')}` : '',
    open.length ? `noch offen: ${open.map(nm).join(', ')}` : ''].filter(Boolean).join(' · '));
  const vd = others.filter(q => f.void[q].length).map(q => `${nm(q)}: kein ${f.void[q].map(k => CLS_DE[k]).join(', kein ')}`);
  if (vd.length) L.push(`<b>Kann nicht bedienen:</b> ${vd.join(' · ')}`);
  const tr = f.trumps.flatMap(out), suits = [0, 1, 2, 3].map(k => [...Array(24).keys()].filter(t => f.cls[t] === k).flatMap(out)).map((c, k) => c.length ? `${CLS_DE[k]} ${c.length}${c.some(x => /A|10/.test(x)) ? ` (${c.filter(x => /A|10/.test(x)).map(x => x.slice(1)).join(', ')})` : ''}` : '').filter(Boolean);
  const trTxt = f.trumps.length ? [`${tr.length} Trumpf${tr.length ? ` (${tr.slice(0, 5).join(' ')}${tr.length > 5 ? ' …' : ''})` : ''}`] : [];   // a Fleischloser has none
  L.push(`<b>Noch draußen:</b> ${trTxt.concat(suits).join(' · ') || 'nichts'}`);
  const sure = others.map(q => [q, [...Array(24).keys()].filter(t => f.unseen[t] > 0 && f.holders[t].length === 1 && f.holders[t][0] === q).flatMap(out)]).filter(([, c]) => c.length);
  if (sure.length) L.push(`<b>Sicher:</b> ${sure.map(([q, c]) => `${nm(q)} hat ${c.join(' ')}`).join(' · ')}`);
  const pts = open.length ? seats.filter(q => f.won[q]).map(q => `${nm(q)} ${f.won[q]}`) : [[1, 'Re'], [0, 'Kontra']].map(([p, w]) => `${w} ${side(p).reduce((a, q) => a + f.won[q], 0)}`);
  if (pts.length) L.push(`<b>Augen:</b> ${pts.join(' · ')}`);
  return L.map(x => `<div class="fx">${x}</div>`).join('');
}
// prediction heads (models/predict, rl/predict_heads.py): probabilities from my own view for what is still open; the
// certain facts come first (a card nobody else can have → 0 %, the only possible holder → 100 %)
const pct = x => `${Math.round(100 * x)} %`;
function predOf(p0, f, seat, gt) {   // only facts say 0 % or 100 %; a head's estimate stays within 1–99 %
  const rel = q => (q - seat + 4) % 4, p = p0.map(z => Math.min(0.99, Math.max(0.01, z))), clip = x => Math.min(0.99, Math.max(0.01, x));
  // In a normal game "X is my partner" and "X has a ♣D" are one question (I'm Kontra: X has none; Re: X has the other
  // one), but two heads answer it and can disagree. So one estimate: their average, scaled to the one partner still
  // open (held-out games: slightly better than either head alone; a silent wedding breaks the rule, but is rare).
  const CQ = E.T(E.C, E.Q), mine = f.team[seat], others = [1, 2, 3].map(r => (seat + r) % 4), open = others.filter(q => f.team[q] === null), joint = {};
  if (gt === 'normal' && mine !== null && open.length > 1 && !others.some(q => f.team[q] === mine)) {
    const raw = open.map(q => { const cq = p0[6 + (rel(q) - 1) * 24 + CQ]; return (p0[rel(q) - 1] + (mine === 0 ? 1 - cq : cq)) / 2; }), sum = raw.reduce((a, b) => a + b, 0);
    open.forEach((q, i) => { joint[q] = clip(raw[i] / sum); });
  }
  const team = q => q in joint ? joint[q] : p[rel(q) - 1];
  // a card's possible holders: "holds one" adds up to 1 with one copy out, to 1–2 with two (held-out games: 35 % of
  // one-copy cases were off by > 5 points; rescaled is slightly more accurate)
  const raw = (q, t) => p0[6 + (rel(q) - 1) * 24 + t];
  const scale = t => { const s = f.holders[t].reduce((a, q) => a + raw(q, t), 0), u = f.unseen[t]; return s > 0 ? Math.min(Math.max(s, 1), u) / s : 1; };
  const card = (q, t) => !f.holders[t].includes(q) ? 0 : f.holders[t].length === 1 ? 1 : t === CQ && q in joint ? (mine === 0 ? 1 - joint[q] : joint[q]) : clip(raw(q, t) * scale(t));
  const trump = q => f.void[q].includes(4) ? 0 : f.trumps.some(t => f.unseen[t] > 0 && f.holders[t].length === 1 && f.holders[t][0] === q) ? 1 : p[3 + rel(q) - 1];
  const who = t => { const w = [0, 1, 2, 3].map(q => p0[107 + 4 * t + rel(q)]), sum = w.reduce((a, b) => a + b, 0) || 1; return w.map(x => x / sum); };   // by seat
  // a decided game (facts.rs: all parties public, no announcement possible any more) and Augen thresholds already reached
  // or out of reach are facts, not estimates
  const game = f.decided != null ? f.decided : p[102];
  const augen = [90, 151, 181, 211].map((x, i) => !f.myAugen ? p[103 + i] : f.myAugen[0] >= x ? 1 : f.myAugen[1] < x ? 0 : p[103 + i]);
  return { team, trump, card, trick: t => p[78 + t], game, augen, who };
}
function predHTML(p, f, seat, names, gt) {
  const P = predOf(p, f, seat, gt), nm = q => esc(names[q]), others = [1, 2, 3].map(r => (seat + r) % 4), L = [];
  const open = others.filter(q => f.team[q] === null), ts = open.map(q => P.team(q)), avg = ts.reduce((a, b) => a + b, 0) / (open.length || 1);
  const flat = open.length > 1 && ts.every(t => Math.abs(t - avg) < 0.1);   // all within 10 points of each other's mean: no real hint yet
  if (open.length) L.push(`<b>Mit dir in einer Partei:</b> ${flat ? `noch keine klare Tendenz (je etwa ${pct(avg)})` : open.map(q => `${nm(q)} ${pct(P.team(q))}`).join(' · ')}`);
  if (f.trumps.length && f.trumps.some(t => f.unseen[t] > 0)) L.push(`<b>Hat noch Trumpf:</b> ${others.map(q => `${nm(q)} ${pct(P.trump(q))}`).join(' · ')}`);
  for (const t of f.trumps.filter(t => f.unseen[t] > 0).slice(0, 2))
    L.push(`<b>${E.cardName(t * 2)}${f.unseen[t] > 1 ? ' (2×)' : ''} bei:</b> ${others.map(q => `${nm(q)} ${pct(P.card(q, t))}`).join(' · ')}`);
  L.push(`<b>Deine Partei gewinnt:</b> ${pct(P.game)} · holt ≥ 90 Augen: ${pct(P.augen[0])} · Gegner unter 90: ${pct(P.augen[1])}`);
  return L.map(x => `<div class="fx">${x}</div>`).join('');
}
// announcements and the Augen heads: what each one needs, as the heads' chance from my view (before announcing)
const ANN_NEED = { 1: ['Sieg', 'game'], 2: ['Gegner unter 90', 1], 3: ['Gegner unter 60', 2], 4: ['Gegner unter 30', 3] };
function annChanceHTML(p, legal) {
  const P = i => i === 'game' ? p[102] : p[103 + i];
  const xs = legal.filter(isAnn).map(a => ANN_NEED[a - E.ACT_ANN]).filter(Boolean);
  return xs.length ? `<small class="hint cg-hint">Chancen aus deiner Sicht (vor der Ansage): ${xs.map(([w, i]) => `${w} ${pct(P(i))}`).join(' · ')}</small>` : '';
}
const cardPts = id => E.PTS[(id >> 1) % 6];
function partnerTxt(q, f, P, seat) {   // "sicher dein Partner" / "wohl Gegner (70 %)" — facts first
  if (f.team[q] !== null && f.team[seat] !== null) return f.team[q] === f.team[seat] ? 'sicher dein Partner' : 'sicher Gegner';
  if (!P || f.team[seat] === null) return '';
  const t = P.team(q); return t >= 0.5 ? `wohl dein Partner (${pct(t)})` : `wohl Gegner (${pct(1 - t)})`;
}
// trick chance per card type, facts first (head: P.trick): when none of my cards beats the trick's current winner, my
// card does not change who wins it → one chance for all (same = true); at position 4 the winner is known once the card
// is chosen → 100 % / 0 % (or the partner chance while the parties are open)
function trickOdds(v, f, legal, P, seat) {
  const types = [...new Set(ratedCards(legal).map(i => legal[i] >> 1))], idOf = t => legal.find(a => a < E.ACT_ANN && a >> 1 === t);
  const last = v.tricks.length === v.handSize - 1, odds = {};
  const side = q => q === seat ? 1 : f.team[q] !== null && f.team[seat] !== null ? (f.team[q] === f.team[seat] ? 1 : 0) : P && f.team[seat] !== null ? P.team(q) : null;
  const wins = t => E.trickWinnerIdx(v, [...v.trick, idOf(t)], last) === v.trick.length;
  // a card that wins now and that no card still out can beat (e.g. the Schweinchen, the last high trump): certain
  const sure = t => { const id = idOf(t); if (!wins(t)) return false;
    for (let x = 0; x < 24; x++) if (f.unseen[x] > 0) { const xi = x * 2 === id ? x * 2 + 1 : x * 2;
      if (E.trickWinnerIdx(v, [...v.trick, id, xi], last) !== v.trick.length) return false; }
    return true; };
  if (v.trick.length === 3) for (const t of types) { const s = side((v.leader + E.trickWinnerIdx(v, [...v.trick, idOf(t)], last)) % 4); odds[t] = s !== null ? s : P ? P.trick(t) : null; }
  else if (v.trick.length && !types.some(wins)) {
    const xs = P ? types.map(t => P.trick(t)) : [], avg = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
    types.forEach(t => { odds[t] = avg; }); return { odds, same: true, types };
  } else {
    types.forEach(t => { odds[t] = v.trick.length < 3 && sure(t) ? 1 : P ? P.trick(t) : null; });
    // cards that don't take the trick now all leave it to the players after me: one chance for them (the head alone
    // still differs by ~5 points there, see docs/coach-plan.md, v37)
    const lose = v.trick.length ? types.filter(t => !wins(t)) : [];
    if (P && lose.length > 1) { const avg = lose.reduce((x, t) => x + P.trick(t), 0) / lose.length; lose.forEach(t => { odds[t] = avg; }); }
  }
  return { odds, same: false, types, sure };
}
function trickLineHTML(it, v, seat) {
  const O = trickOdds(v, v.facts, it.legal, predOf(it.pred, v.facts, seat, v.gameType), seat);
  if (O.same) return `<p class="hint">Stich für deine Partei: ${O.odds[O.types[0]] !== null ? pct(O.odds[O.types[0]]) : '?'} – egal, welche Karte du legst</p>`;
  return `<p class="hint">Stich für deine Partei: ${O.types.slice().sort((x, y) => O.odds[y] - O.odds[x]).map(t => `${E.cardName(t * 2)} ${pct(O.odds[t])}`).join(' · ')}</p>`;
}
// "why" for a card that cost something: who holds the trick and its points, the trick odds of my card vs the coach's,
// points given away or smeared, and higher cards still out (facts first, then the heads)
function whyHTML(it, v, f, p, seat, names) {
  if (it.type !== 'card' || it.forced || it.cost < 0.25 || it.best === undefined || (it.best >> 1) === (it.a >> 1)) return '';
  const P = p ? predOf(p, f, seat, v.gameType) : null, a = it.a >> 1, b = it.best >> 1, L = [];
  const O = trickOdds(v, f, it.legal, P, seat), tp = t => O.odds[t] !== undefined && O.odds[t] !== null ? O.odds[t] : P ? P.trick(t) : null;
  const whoTxt = t => { if (!P || p.length < 203) return ''; const w = P.who(t), q = w.indexOf(Math.max(...w));
    return w[q] >= 0.4 ? ` (der Stich geht wohl an ${q === seat ? 'dich' : esc(names[q])}, ${pct(Math.min(0.99, w[q]))})` : ''; };
  if (v.trick.length) {
    var w = (v.leader + E.trickWinnerIdx(v, v.trick, v.tricks.length === 9)) % 4; const pts = v.trick.reduce((x, id) => x + cardPts(id), 0), pt = partnerTxt(w, f, P, seat);
    L.push(`Den Stich (bisher ${pts} Augen) hält gerade ${esc(names[w])}${pt ? ` – ${pt}` : ''}.`);
  }
  const toPartner = v.trick.length > 0 && w !== seat && (f.team[w] !== null && f.team[seat] !== null ? f.team[w] === f.team[seat] : P && f.team[seat] !== null && P.team(w) >= 0.5);
  const ord = t => f.trumps.indexOf(t);   // trump rank (0 = highest)
  if (O.same) {   // facts: my card does not decide this trick
    L.push(`Keine deiner Karten schlägt ${E.cardName(v.trick[E.trickWinnerIdx(v, v.trick, v.tricks.length === v.handSize - 1)])} – welche du legst, ändert an diesem Stich nichts${tp(a) !== null ? ` (deine Partei gewinnt ihn zu ${pct(tp(a))}, je nachdem, was nach dir kommt)` : ''}.`);
    if (ord(a) >= 0 && ord(b) >= 0 && ord(a) < ord(b) && cardPts(it.a) <= cardPts(it.best) + 1) L.push(`${E.cardName(it.a)} ist höher als ${E.cardName(it.best)} – die höhere Karte hebst du besser für später auf.`);
  }
  // first the trick itself (a clear difference in the chance to win it), then the Augen (only if the chance is similar)
  const dT = P && !O.same && tp(a) !== null && tp(b) !== null ? tp(b) - tp(a) : 0, dP = cardPts(it.best) - cardPts(it.a);
  if (dT >= 0.15) L.push(`Mit ${E.cardName(it.best)} gewinnt deine Partei diesen Stich ${tp(b) >= 0.995 ? 'sicher' : `zu ${pct(tp(b))}`}${O.sure && O.sure(b) ? ` (${E.cardName(it.best)} kann keine Karte mehr schlagen)` : whoTxt(b)}, mit ${E.cardName(it.a)} nur zu ${pct(tp(a))}${whoTxt(a)}${dP >= 7 ? ` – und ${E.cardName(it.best)} bringt dabei noch ${cardPts(it.best)} Augen mit` : ''}.`);
  else if (dT <= -0.15) L.push(`Mit ${E.cardName(it.a)} gewinnt deine Partei diesen Stich eher (${pct(tp(a))} statt ${pct(tp(b))}) – der Vorteil von ${E.cardName(it.best)} liegt also später im Spiel.`);
  else if (P && dP >= 7 && tp(b) >= 0.65)
    L.push(`${toPartner ? 'Schmieren: ' : ''}${E.cardName(it.best)} bringt ${cardPts(it.best)} Augen in einen Stich, den deine Partei ${O.same ? 'so oder so' : 'mit beiden Karten etwa gleich oft'} zu ${pct(tp(b))} gewinnt (${E.cardName(it.a)} nur ${cardPts(it.a)}).`);
  else if (P && -dP >= 7 && tp(a) < 0.4)
    L.push(`${E.cardName(it.a)} gibt ${cardPts(it.a)} Augen in einen Stich, den deine Partei nur zu ${pct(tp(a))} gewinnt – ${E.cardName(it.best)} kostet ${cardPts(it.best)}.`);
  else if (!O.same && tp(a) !== null && tp(b) !== null) {   // same chance, few Augen apart: the difference lies in the later play
    const both = tp(a) >= 0.995 && tp(b) >= 0.995, more = dP ? ` – ${E.cardName(dP > 0 ? it.best : it.a)} bringt ${Math.abs(dP)} Auge${Math.abs(dP) === 1 ? '' : 'n'} mehr` : '';
    if (both && v.trick.length) L.shift();   // who holds the trick now doesn't matter: both cards take it
    L.push(`${both ? 'Beide Karten gewinnen den Stich sicher' : `Mit beiden Karten gewinnt deine Partei den Stich etwa gleich oft (${pct(tp(b))} / ${pct(tp(a))})`}${more}. `
      + `Der Unterschied liegt im weiteren Spiel: der Coach behält lieber ${E.cardName(it.a)} als ${E.cardName(it.best)} – eine Einschätzung aus vielen Spielen, keine feste Regel.`);
  }
  const k = f.cls[a], order = k === 4 ? f.trumps : [...Array(24).keys()].filter(t => f.cls[t] === k).sort((x, y) => x % 6 - y % 6);
  const higher = order.slice(0, Math.max(0, order.indexOf(a))).filter(t => f.unseen[t] > 0);
  const where = t => { if (f.holders[t].length === 1) return ` (sicher bei ${esc(names[f.holders[t][0]])})`;
    if (!P) return ''; const q = f.holders[t].reduce((m, x) => P.card(x, t) > P.card(m, t) ? x : m, f.holders[t][0]); const c = P.card(q, t); return ` (${c >= 0.5 ? 'wohl' : 'am ehesten'} bei ${esc(names[q])}, ${pct(c)})`; };
  // partner signal: in a normal game the ♣D shows everyone that its player is Re (while that is not public yet)
  const CQ = E.T(E.C, E.Q), secret = v.gameType === 'normal' && v.known && v.known[seat] === null;
  if (secret && b === CQ && a !== CQ) L.push(`Mit ${E.cardName(it.best)} hättest du gezeigt, dass du Re bist – dein Partner weiß es dann.`);
  else if (secret && a === CQ && b !== CQ) L.push(`Mit ${E.cardName(it.a)} zeigst du allen, dass du Re bist – auch den Gegnern.`);
  const winsNow = v.trick.length < 3 && (!v.trick.length || E.trickWinnerIdx(v, [...v.trick, it.a], v.tricks.length === 9) === v.trick.length);   // could still be overtaken
  if (higher.length && winsNow && (!P || tp(a) < 0.5)) L.push(`Höher als ${E.cardName(it.a)} ist noch draußen: ${higher.slice(0, 3).map(t => E.cardName(t * 2) + where(t)).join(', ')}.`);
  return L.length ? `<p class="hint rv-why"><b>Warum?</b> ${L.join(' ')}</p>` : '';
}
// rules of thumb (rules.js, measured against the bot in docs/rules-check.md): shown when my move broke a rule, cost
// points, and in this position a move that follows the rule is clearly better (coach values)
function ruleHTML(it, v) {
  if (it.forced || it.cost < 0.25 || typeof DokoRules === 'undefined' || (it.type !== 'card' && it.type !== 'ann')) return '';
  const card = it.type === 'card', cost = a => card ? it.costs[a >> 1] : it.costs[a], mine = a => card ? a >> 1 === it.a >> 1 : a === it.a;
  const hits = DokoRules.check(v, it.legal).filter(r => r.B.some(mine) && (card ? Math.min(...r.G.map(cost)) : cost(E.ACT_ANN)) <= it.cost - 0.2);
  return hits.sort((x, y) => DokoRules.INFO[y.id].d[0] - DokoRules.INFO[x.id].d[0]).slice(0, 2).map(r => { const I = DokoRules.INFO[r.id];
    const d = [...new Set(I.d.filter(x => x !== null).map(x => (x >= 0 ? '+' : '') + x.toFixed(1)))].join(' bis ');
    return `<p class="hint rv-why"><b>Faustregel</b> <small>(${esc(I.src)})</small>: „${esc(I.text)}“${r.est !== null ? ` Deine Hand nach der Checkliste der Dokoschule: ca. ${r.est} Augen.` : ''}
      <small>Unser Test mit dem Bot: er hält sich in ${I.bot} % der Fälle daran; die Regel bringt dort im Schnitt ${d} P.${I.note ? ` (${esc(I.note)})` : ''}</small></p>`; }).join('');
}
// the review: replay the game record — my Vorbehalt, one step per trick (my card), and announcements (made, or the
// coach would have made one) — and ask the worker for all real choices at once
let review = null;   // { id, rec, seat, tricks, items: [{type, v, legal, a, forced, costs, best, cost}], at, all } or null
function startReview(seat) {
  if (!G || !G.rec || mode === 'client' || !worker || G.rules.withNines) { review = null; return; }
  if (review && review.rec === G.rec && review.seat === seat) return;
  const r = G.rec, s = E.newGame({ dealer: r.dealer, rules: G.rules, hands: r.hands, duty: r.duty, forced: r.forced, listLeft: r.listLeft });
  const items = [], item = (type, a, legal) => ({ type, v: E.view(s, seat), all: s.hands.map(h => h.slice()), legal, a, forced: false, costs: {}, cost: 0 });
  for (const [k, x] of r.actions.entries()) {
    if (x.s === seat) {
      const legal = E.legalActions(s);
      if (s.phase === 'reserve' && legal.length > 1) items.push(item('resv', x.a, legal));
      else if (isPovCards(s.phase) && legal.length > 1) { const it = item('pov', x.a, legal); it.forced = povForced(it.v, legal); items.push(it); }
      else if (s.phase === 'povAsk') items.push(item('povask', x.a, legal));
      else if (s.phase === 'play' && legal.some(isAnn)) items.push(item('ann', isAnn(x.a) ? x.a : E.ACT_ANN, legal));   // asked out of turn, or on my turn before my card
      if (s.phase === 'play' && x.a < E.ACT_ANN) { const it = item('card', x.a, legal); it.forced = ratedCards(legal).length < 2; it.st = E.clone(s); it.k = k; items.push(it); }
    }
    E.step(s, x.a);
  }
  const ask = items.filter(it => !it.forced);
  review = { id: ++botReq, rec: r, seat, items, ask, tricks: s.tricks, team: s.team.slice(), at: 0, ready: !ask.length };
  if (ask.length) worker.postMessage({ id: review.id, coachQ: true, view: ask[0].v, items: ask.map(it => ({ view: it.v, legal: it.legal })) });
}
function gotReview(d) {
  if (!review || d.id !== review.id) return;
  if (!d.review) { review = null; return; }
  review.ask.forEach((it, k) => {
    const res = d.review[k];
    const card = it.type === 'card' || it.type === 'pov';
    const c = card ? cardCosts(it.legal, res.vals) : it.type === 'ann' ? annCosts(it.legal, res.vals) : it.type === 'povask' ? optCosts(it.legal, res.vals) : resvCosts(it.legal, res);
    it.costs = c.costs; it.best = c.best; it.pred = res.pred || null; it.exact = res.exact || 0;
    it.cost = card ? c.costs[it.a >> 1] || 0 : it.type === 'ann' || it.type === 'povask' ? c.costs[it.a] : c.costs[it.a].c;
  });
  // announcements: only those I made, and the first moment each one the coach would have made was missed
  const missed = new Set();
  const keep = it => it.type !== 'ann' || isAnn(it.a) || it.cost >= 0.25 && !missed.has(it.best) && missed.add(it.best);
  review.items = review.items.filter(keep); review.ask = review.ask.filter(it => review.items.includes(it));
  review.ready = true; askSignals();
  if (review.open) showReview(); else refresh();
}
// what my card tells the others: from each other player's view (while my party is not public to them), the heads'
// chance that I am on their side — before my card, after it, and after the coach's card (a second worker pass)
function askSignals() {
  const R = review, views = [], meta = [];
  for (const it of R.items) {
    if (it.type !== 'card' || it.forced || !it.st || !it.pred) continue;
    const after = a => { const c = E.clone(it.st); E.step(c, a); return c; }, mine = after(it.a), best = (it.best >> 1) !== (it.a >> 1) ? after(it.best) : null;
    for (const q of [1, 2, 3].map(k => (R.seat + k) % 4)) {
      const v0 = E.view(it.st, q); if (v0.known[R.seat] !== null) continue;
      meta.push({ it, q, k: views.length }); views.push(v0, E.view(mine, q)); if (best) views.push(E.view(best, q));
    }
  }
  if (!views.length) return;
  R.sigId = ++botReq; R.sigMeta = meta; R.sigViews = views; worker.postMessage({ id: R.sigId, predQ: true, views });
}
function gotSignals(d) {
  const R = review; if (!R || d.id !== R.sigId || !d.preds) return;
  const chance = (v, p, q) => v.facts.team[R.seat] !== null && v.facts.team[q] !== null ? +(v.facts.team[R.seat] === v.facts.team[q])
    : predOf(p, v.facts, q, v.gameType).team(R.seat);   // facts first, then the heads (consistent with ♣D)
  for (const { it, q, k } of R.sigMeta) {
    const V = R.sigViews, ps = d.preds, hasBest = (it.best >> 1) !== (it.a >> 1);
    (it.sig = it.sig || []).push({ q, before: chance(V[k], ps[k], q), mine: chance(V[k + 1], ps[k + 1], q), best: hasBest ? chance(V[k + 2], ps[k + 2], q) : null });
  }
  if (R.open) showReview();
}
function signalHTML(it, seat, names, team) {
  const xs = (it.sig || []).filter(x => Math.abs(x.mine - x.before) >= 0.1 || x.best !== null && Math.abs(x.mine - x.best) >= 0.1);
  if (!xs.length) return '';
  return `<p class="hint rv-why"><b>Was deine Karte verrät</b> (Chance, dass du in derselben Partei bist): ${xs.map(x => `aus Sicht von ${esc(names[x.q])} <small>(${team[x.q] === team[seat] ? 'dein Partner' : 'Gegner'})</small> vorher ${pct(x.before)} → jetzt ${pct(x.mine)}${x.best !== null ? ` (mit ${E.cardName(it.best)}: ${pct(x.best)})` : ''}`).join(' · ')}</p>`;
}
function reviewSummary() {   // counts per label + total expected loss, or '' while the coach still works
  if (!review || !review.ready || !review.ask.length) return '';
  const n = COACH_LEVELS.map(() => 0); let tot = 0;
  for (const it of review.ask) { n[COACH_LEVELS.indexOf(coachLevel(it.cost))]++; tot += it.cost; }
  return COACH_LEVELS.map(([, cls, sign, word], k) => n[k] ? `<span class="cq ${cls}">${sign}</span> ${n[k]}× ${word}` : '').filter(Boolean).join(' · ') +
    `<br>Zusammen ca. <b>${tot.toFixed(1)} Punkte</b> verschenkt (erwartete Punkte aus deiner Sicht – ohne Kartenglück)`;
}
const qFmt = q => qPct ? `${Math.round(q)} %` : `${q > 0 ? '+' : ''}${q.toFixed(1)}`;
function qBadge(q, best) { return `<small class="qv${best ? ' best' : ''}" title="${qPct ? 'so wahrscheinlich würde die KI das spielen' : 'erwartete Punkte laut KI'}">${qFmt(q)}</small>`; }

// ---- match controller (local + host) ------------------------------------------------------------
function startMatch() {
  G = { cfg: JSON.parse(JSON.stringify(cfg)), scores: [0, 0, 0, 0], history: [], gameNo: 0, dealer: 3, state: null,
    pauseUntil: 0, waitAck: false, recorded: false, thinking: false, sameDealer: false,
    duty: [true, true, true, true], listCount: 0 };   // Pflichtsolo: who still owes one; games counted in this list
  G.rules = rulesOf(G.cfg);
  const humans = humanSeats(); viewSeat = humans.length ? humans[0] : 0;
  nextGame();
}
function humanSeats() { return [0, 1, 2, 3].filter(q => G.cfg.seats[q] === 'human'); }
function nextGame() {
  G.gameNo++; if (!G.sameDealer) G.dealer = (G.dealer + 1) % 4;
  G.sameDealer = false;
  if (koehlerOn()) askKoehler(); else dealNormal();
}
function dealNormal() {
  let duty = [false, false, false, false], forced = -1;
  if (G.rules.dutySolo) {
    if (G.listCount >= G.rules.listGames && !G.duty.some(x => x)) { G.listCount = 0; G.duty = [true, true, true, true]; }   // new list
    duty = G.duty.slice();
    // Vorführung: as many games left as players still owing → the first of them left of the dealer must play now
    const owing = [1, 2, 3, 4].map(i => (G.dealer + i) % 4).filter(q => G.duty[q]);
    if (owing.length && G.rules.listGames - G.listCount <= owing.length) forced = owing[0];
  }
  const listLeft = G.rules.dutySolo ? Math.max(0, G.rules.listGames - G.listCount) : -1;   // as in training (the KI reads it)
  startGame(E.newGame({ dealer: G.dealer, rules: G.rules, duty, forced, listLeft }), { duty, forced, listLeft });
}
function startGame(s, { duty, forced, listLeft, hands, actions }) {   // hands, actions: a game that starts after the bidding
  G.state = s;
  G.rec = { v: 1, site: 'v' + window.DOKO_VERSION, rules: G.cfg.ruleset === 'ddv' ? 'ddv' : 'house', listGames: G.rules.listGames, model: null,
    dealer: G.dealer, hands: hands || s.hands.map(h => h.slice()), duty, forced, listLeft, seats: G.cfg.seats.slice(), actions: actions || [] };
  G.recorded = false; G.pauseUntil = 0; G.waitAck = false; G.ackBy = new Set(); G.armed = [0, 0, 0, 0];
  pickedCard = -1; lastTrickSig = ''; prevTrickIds = [];
  update();
}
// Köhler-Training (checkbox under "Neu", or ?koehler): in every game a KI bot plays Köhler. The worker (it has the network)
// looks for a deal; the game starts after the bidding, nobody owes a Pflichtsolo, and it is not sent to the game log
// (chosen deals would distort the statistics). G.dealing: id of the request while there is no new game yet.
const KOEHLER_LIST = 12;   // "games left in the list" for the network: the middle of a list
const koehlerOn = () => !!(worker && G.cfg.koehler && G.cfg.ruleset !== 'ddv' && G.cfg.seats.includes('dmc'));
function askKoehler() {
  G.dealing = ++botReq;
  $('status').textContent = 'Suche ein Blatt für Köhler…';
  worker.postMessage({ id: G.dealing, seed: (Math.random() * 2 ** 32) >>> 0, koehler: { rules: G.rules, dealer: G.dealer, seats: G.cfg.seats, listLeft: KOEHLER_LIST } });
}
function gotKoehler(d) {
  if (!G || G.dealing !== d.id) return;   // a new round was started meanwhile
  G.dealing = 0;
  if (!d.koehler) { toast('Kein Köhler gefunden – normales Spiel'); dealNormal(); return; }
  const { state, hands } = d.koehler;
  toast(`${G.cfg.names[state.soloist]} spielt Köhler`);
  startGame(state, { duty: [false, false, false, false], forced: -1, listLeft: KOEHLER_LIST, hands, actions: state.log.map(x => ({ s: x.seat, a: x.a })) });
  G.rec.koehler = true;
}
function act(seat, a, q, model) {   // q, model: the KI bot's values for its legal moves (logged)
  if (!G || G.dealing || G.state.phase === 'done' || seat !== G.state.turn || Date.now() < G.pauseUntil || G.waitAck) return;
  const legal = E.legalActions(G.state);
  if (!legal.includes(a)) {
    if (a >= 100) return;
    const same = legal.find(x => x < 100 && (x >> 1) === (a >> 1));   // other copy of the same card
    if (same === undefined || !G.state.hands[seat].includes(a)) return;
  }
  const nt = G.state.tricks.length;
  const x = { s: seat, a };
  // capped: the log server takes |value| < 1000, and a policy network's hopeless options (logits × 4) go far below
  if (q) { x.q = q.map(v => Math.max(-999, Math.min(999, Math.round(v * 100) / 100))); if (model) G.rec.model = model; }
  if (G.cfg.seats[seat] === 'human' && showQ) x.h = 1;   // the person saw the KI-Tipps for this move
  G.rec.actions.push(x);
  E.step(G.state, a);
  pickedCard = -1;
  // a finished trick stays on the table: auto-collect after a short pause (tap to skip), or wait for manual confirmation
  if (G.state.tricks.length > nt) {
    const hasHuman = G.cfg.seats.some(t => t === 'human' || t === 'remote');
    if (hasHuman && !autoAck) { G.waitAck = true; G.ackBy = new Set(); }
    else G.pauseUntil = Date.now() + 1350 * speed;
  }
  update();
}
function update() {
  if (G.dealing) return;
  const s = G.state;
  if (s.phase === 'done' && !G.recorded && G.practice) G.recorded = true;   // a practice game counts for nothing
  if (s.phase === 'done' && !G.recorded) {
    G.recorded = true;
    const r = s.result;
    // a Pflichtsolo and a thrown-in Armut don't use up a deal: the same dealer deals again
    if (r.redeal) G.sameDealer = true;
    else if (r.dutyGame) { G.duty[s.soloist] = false; G.sameDealer = true; }
    else G.listCount++;
    r.perSeat.forEach((x, q) => { G.scores[q] += x; });
    if (logHere && logGames && !G.rec.koehler && mode !== 'client' && G.cfg.seats.some(t => t === 'human' || t === 'remote'))
      sendLog(Object.assign(G.rec, { result: { perSeat: r.perSeat, gameType: s.gameType, soloist: s.soloist, redeal: !!r.redeal } }));
    if (!r.redeal) G.history.push({ gameNo: G.gameNo, gameType: s.gameType, soloist: s.soloist, bride: s.bride,
      re: [0, 1, 2, 3].filter(q => s.team[q] === 1), duty: !!r.dutyGame, winner: r.winner, value: r.value, perSeat: r.perSeat, rePts: r.re });
  }
  if (G.pauseUntil > 0 && Date.now() >= G.pauseUntil && !hoverMid) G.pauseUntil = 0;
  const holding = hoverMid && G.pauseUntil > 0;
  const pause = Date.now() < G.pauseUntil || G.waitAck || holding;
  if (!pause && s.phase === 'play' && !isBot(G.cfg.seats[s.turn]) && autoAnn()) return;
  // which seat does this screen show? (not switched while the finished trick waits for confirmation)
  const humans = humanSeats();
  if (!G.waitAck && s.phase !== 'done' && humans.includes(s.turn) && s.turn !== viewSeat) {
    if (humans.length > 1) coverFor = s.turn; else viewSeat = s.turn;
  }
  broadcast();
  renderLocal();
  if (G.waitAck || (holding && Date.now() >= G.pauseUntil)) return;
  if (pause) { setTimeout(update, Math.max(20, G.pauseUntil - Date.now() + 10)); return; }
  if (s.phase === 'done') return;
  const t = G.cfg.seats[s.turn];
  if (isBot(t) && !G.thinking) {
    G.thinking = true;
    const t0 = Date.now(), g = G, st = s, n = s.log.length;
    askBot(s.turn, (a, q, model) => {
      const wait = st.annAsk && st.annAsk.length ? 0 : Math.max(0, (st.phase === 'reserve' ? 350 : 550) * speed - (Date.now() - t0));
      setTimeout(() => { if (G !== g) return; g.thinking = false; if (g.state === st && st.log.length === n) act(st.turn, a, q, model); else update(); }, wait);
    });
  }
}
// Announcements at any time (house and DDV rules): the engine asks everyone who could announce before each card. People
// aren't asked: an announcement tapped outside their own turn is queued and made at the next moment the rules allow
// (before the next card); without one the question is passed (no click after every card, as in the app).
const isAnn = a => a > E.ACT_ANN && a < E.ACT_RES;
function annOption(v, seat) {   // the announcement this seat could make now, if any
  return v.phase === 'play' ? E.legalActions(Object.assign({}, v, { turn: seat, annAsk: [seat] })).find(isAnn) : undefined;
}
function autoAnn() {   // the person to move: a queued announcement, or pass an out-of-turn question (→ act → update)
  const s = G.state, q = s.turn, a = G.armed[q];
  if (a && annOption(s, q) !== a) G.armed[q] = 0;   // no longer possible (deadline passed, or the level moved on)
  else if (a) { G.armed[q] = 0; act(q, a); return true; }
  if (s.annAsk.length) { act(q, E.ACT_ANN); return true; }
  return false;
}
function arm(seat, a) { G.armed[seat] = G.armed[seat] === a ? 0 : a; update(); }
function ackTrick(fromSeat) {
  if (mode === 'client') { if (client.conn) client.conn.send({ t: 'ack' }); return; }
  if (!G) return;
  if (G.waitAck) {
    // in online mode, wait for all connected online players unless the host clicks Weiter
    if (mode === 'host' && fromSeat !== undefined && fromSeat !== viewSeat) {
      G.ackBy.add(fromSeat);
      const need = [0, 1, 2, 3].filter(q => G.cfg.seats[q] === 'human' || (G.cfg.seats[q] === 'remote' && remote[q] && remote[q].open));
      if (!need.every(q => G.ackBy.has(q))) { broadcast(); renderLocal(); return; }
    }
    G.waitAck = false; G.ackBy = new Set(); update();
  } else if (G.pauseUntil > 0) {
    G.pauseUntil = 0; update();
  }
}
function holdTrick() {
  if (!G || mode === 'client') return;
  G.waitAck = true; G.pauseUntil = 0; G.ackBy = new Set();
  update();
}
function canUndo() {
  if (!G || G.dealing || mode !== 'local' || G.thinking || G.waitAck || Date.now() < G.pauseUntil) return false;
  if (humanSeats().length !== 1 || G.state.phase !== 'play' || G.state.turn !== viewSeat) return false;
  return G.rec.actions.some(x => x.s === viewSeat && x.a < E.ACT_ANN);
}
function undoMove() {
  if (!canUndo()) return;
  const r = G.rec;
  let cut = -1;
  for (let i = r.actions.length - 1; i >= 0; i--) {
    if (r.actions[i].s === viewSeat && r.actions[i].a < E.ACT_ANN) { cut = i; break; }
  }
  if (cut < 0) return;
  const s = E.newGame({ dealer: r.dealer, rules: G.rules, hands: r.hands, duty: r.duty, forced: r.forced, listLeft: r.listLeft });
  const kept = r.actions.slice(0, cut);
  for (const x of kept) E.step(s, x.a);
  r.actions = kept; r.undone = true;
  G.state = s; G.armed = [0, 0, 0, 0]; G.pauseUntil = 0; G.waitAck = false; pickedCard = -1;
  toast('Letzter Zug zurückgenommen');
  update();
}
function metaFor(seat) {
  const holding = hoverMid && G.pauseUntil > 0;
  return { names: G.cfg.names, seats: G.cfg.seats, scores: G.scores, history: G.history, gameNo: G.gameNo,
    listCount: G.listCount, listGames: G.rules.listGames,
    pause: Date.now() < G.pauseUntil || G.waitAck || holding, holding, ack: G.waitAck, acked: G.ackBy && G.ackBy.has(seat), me: seat, host: mode !== 'client', thinking: G.thinking, armed: G.armed[seat] };
}
function renderLocal() {
  if (mode === 'client' || !G || G.dealing) return;
  render(E.view(G.state, viewSeat), metaFor(viewSeat));
}
function humanAct(a) {
  if (mode === 'client') { if (client.conn) client.conn.send({ t: 'act', a }); return; }
  if (G && G.cfg.seats[viewSeat] === 'human') {
    if (isAnn(a) && G.state.turn !== viewSeat) return arm(viewSeat, a);
    act(viewSeat, a);
  }
}

// ---- rendering ------------------------------------------------------------------------------------
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function cardHTML(id, gt, extra = '', badge = '') {
  const t = id >> 1, su = (t / 6) | 0, rk = t % 6, red = su === E.H || su === E.D;
  const trump = E.TABLES[gt || 'normal'].cls[t] === 4;
  return `<div class="card s${su}${red ? ' red' : ''}${trump ? ' trump' : ''}${rk >= 2 && rk <= 4 ? ' court' : ''} ${extra}" data-id="${id}" title="${E.SUIT_DE[su]} ${E.RANK_DE[rk]}">` +
    `<div class="tl">${E.RANK_DE[rk]}<small>${E.SUIT_SYM[su]}</small></div><div class="ctr">${rk >= 2 && rk <= 4 ? E.RANK_DE[rk] : E.SUIT_SYM[su]}</div><div class="big">${E.SUIT_SYM[su]}</div>${badge}</div>`;
}
function partyBadges(v, q, meta) {
  const out = [];
  const known = v.phase === 'reserve' ? null : v.phase === 'done' ? v.team[q] : (q === meta.me ? v.team[q] : v.known[q]);
  if (v.soloist === q && v.phase !== 'reserve' && (v.gameType !== 'normal')) out.push('<span class="badge re">Solo</span>');
  else if (v.bride === q) out.push('<span class="badge re">Hochzeit</span>');
  else if (known === 1) out.push('<span class="badge re">Re</span>');
  else if (known === 0) out.push('<span class="badge ko">Kontra</span>');
  for (const a of v.annBy.filter(x => x.seat === q))
    out.push(`<span class="badge ann">${a.level === 1 ? (a.party ? 'Re' : 'Kontra') : E.ANN_DE[E.ANN[a.level]]}</span>`);
  if (v.schwein === q) out.push('<span class="badge ann">Schweinchen</span>');
  if (v.rules.dutySolo && v.duty[q] && v.phase === 'reserve') out.push('<span class="badge dealer">Pflichtsolo offen</span>');
  if (v.phase === 'reserve' && v.resv[q]) out.push(`<span class="badge">${v.resv[q] === 'healthy' ? 'gesund' : v.resv[q] === 'reserved' ? 'Vorbehalt' : E.RESV_DE[v.resv[q]]}</span>`);
  return out.join(' ');
}
const BOT_FACES = ['🦊', '🦉', '🐻', '🐸'];
function avatar(q, meta) {   // bots get an animal face, people their initial
  const t = meta.seats[q];
  return isBot(t) ? BOT_FACES[q] : esc((meta.names[q] || '?').trim().charAt(0).toUpperCase() || '?');
}
function triggerCallout(q, txt) {
  pendingCallouts.push({ q, txt });
}
function trackEvents(v, meta) {
  if (seenGameNo !== meta.gameNo) {
    seenGameNo = meta.gameNo; seenAnn = 0; seenSchwein = -1; seenResv = [null, null, null, null]; pendingCallouts = [];
    document.querySelectorAll('.seat .callout').forEach(n => n.remove());
  }
  if (v.annBy.length > seenAnn) {
    for (let i = seenAnn; i < v.annBy.length; i++) {
      const a = v.annBy[i];
      triggerCallout(a.seat, a.level === 1 ? (a.party ? 'Re!' : 'Kontra!') : E.ANN_DE[E.ANN[a.level]] + '!');
    }
    seenAnn = v.annBy.length;
  }
  if (v.schwein >= 0 && v.schwein !== seenSchwein) {
    seenSchwein = v.schwein; triggerCallout(v.schwein, 'Schweinchen!');
  }
  if (v.phase === 'reserve') {
    for (let q = 0; q < 4; q++) if (v.resv[q] && v.resv[q] !== seenResv[q]) {
      seenResv[q] = v.resv[q];
      if (q !== meta.me && v.resv[q] !== 'healthy') triggerCallout(q, 'Vorbehalt!');
    }
  }
}
function seatHTML(v, q, meta) {
  const tricks = v.tricks.filter(t => t.winner === q).length, n = v.handCounts[q];
  const icon = meta.seats[q] === 'remote' ? ' 🌐' : '';
  return `<div class="av${isBot(meta.seats[q]) ? ' bot' : ''}">${avatar(q, meta)}</div><div class="nm">${esc(meta.names[q])}${icon}</div>` +
    `<div class="sub">${partyBadges(v, q, meta)}${v.dealer === q ? '<span class="badge dealer">Geber</span>' : ''}</div>` +
    `<div class="sub"><span>${tricks} Stich${tricks === 1 ? '' : 'e'}</span><span>${meta.scores[q] > 0 ? '+' : ''}${meta.scores[q]} P</span></div>` +
    `<div class="backs">${'<i></i>'.repeat(Math.min(n, 12))}</div>`;
}
function gameLabel(v, meta) {
  const nm = q => esc(meta.names[q]);
  if (v.phase === 'reserve') return 'Vorbehalte' + (v.forced >= 0 ? ` · Vorführung: ${nm(v.forced)}` : '');
  if (v.gameType === 'poverty') return `Armut von ${nm(v.poor)}` + (v.acceptor >= 0 ? ` · mitgenommen von ${nm(v.acceptor)}` + (v.povTrumps[1] >= 0 ? ` (${v.povTrumps[1]} Trumpf zurück)` : '') : '');
  if (v.gameType === 'wedding') return `Hochzeit von ${nm(v.bride)}` + (v.partner >= 0 ? ` · Partner: ${nm(v.partner)}` : v.soloist >= 0 ? ' · allein' : ' · Partner offen');
  if (v.gameType === 'silent') return 'Stille Hochzeit (du spielst allein)';
  if (v.gameType !== 'normal') return `${v.dutyGame ? 'Pflicht-' : ''}${E.RESV_DE[v.gameType]} von ${nm(v.soloist)}`;
  return 'Normalspiel';
}
function openSoloPicker(soli, v, qOf, coachOf) {
  userDialog = true;
  const btns = soli.map(a => `<button class="solo-btn" data-a="${a}"><span class="solo-nm">${esc(E.actionName(a, v))}</span><span class="solo-tags">${qOf(a)}${coachOf(a)}</span></button>`).join('');
  openDialog(`<h2>Solo wählen</h2><p class="hint">Wähle das Solo, das du spielen möchtest:</p><div class="solo-grid">${btns}</div>
    <div class="row" style="justify-content:flex-end;margin-top:8px"><button class="btn" id="solo-cancel">Abbrechen</button></div>`);
  $('dlg').querySelectorAll('.solo-btn').forEach(b => {
    b.onclick = () => { const a = +b.dataset.a; userDialog = false; closeDialog(); humanAct(a); };
  });
  $('solo-cancel').onclick = userClose;
}
function render(v, meta) {
  const me = meta.me, rel = q => (q - me + 4) % 4;
  trackEvents(v, meta);
  // practice mode banner
  const pbar = $('practice-bar');
  const inPractice = !!(G && G.practice && mode !== 'client');
  const inKoehler = !!(G && !inPractice && mode !== 'client' && koehlerOn());
  pbar.hidden = !inPractice && !inKoehler;
  if (inPractice) $('practice-txt').textContent = `Übungsspiel ab Stich ${G.practice.it.v.tricks.length + 1} – zählt nicht`;
  if (inKoehler) $('practice-txt').textContent = 'Köhler-Training: in jedem Spiel spielt ein Bot Köhler';
  $('practice-exit').textContent = inKoehler ? 'Training beenden' : 'Übung beenden';
  // coach header availability
  const coachOk = mode !== 'client' && !(v.rules && v.rules.withNines);
  $('b-coach').style.opacity = coachOk ? '' : '.5';
  $('b-coach').setAttribute('aria-pressed', coachOk && coachOn);

  const posEl = { 1: $('s-left'), 2: $('s-top'), 3: $('s-right') };
  for (let q = 0; q < 4; q++) if (q !== me) {
    const el = posEl[rel(q)];
    let inner = el.querySelector('.seat-in');
    if (!inner) { inner = document.createElement('div'); inner.className = 'seat-in'; inner.style.display = 'contents'; el.appendChild(inner); }
    inner.innerHTML = seatHTML(v, q, meta);
    el.classList.toggle('turn', v.phase !== 'done' && v.turn === q && !meta.pause);
  }
  while (pendingCallouts.length) {
    const { q, txt } = pendingCallouts.shift();
    if (q === me) continue;
    const el = posEl[rel(q)];
    if (!el) continue;
    el.querySelectorAll('.callout').forEach(n => n.remove());
    const c = document.createElement('div');
    c.className = 'callout'; c.textContent = txt;
    c.onanimationend = () => c.remove();
    el.appendChild(c);
  }
  const myTricks = v.tricks.filter(t => t.winner === me).length;
  $('me-av').innerHTML = avatar(me, meta); $('me-av').classList.toggle('turn', v.phase !== 'done' && v.turn === me && !meta.pause);
  $('me-name').textContent = meta.names[me] + (meta.scores[me] ? ` (${meta.scores[me] > 0 ? '+' : ''}${meta.scores[me]})` : '');
  $('me-tricks').textContent = `${myTricks} Stich${myTricks === 1 ? '' : 'e'}`;
  $('me-badges').innerHTML = partyBadges(v, me, meta) + (v.dealer === me ? ' <span class="badge dealer">Geber</span>' : '');
  const listTxt = v.rules && v.rules.dutySolo && meta.listGames ? ` · Liste ${Math.min(meta.listCount + 1, meta.listGames)}/${meta.listGames}` : '';
  $('gameinfo').innerHTML = `Spiel ${meta.gameNo}${listTxt} · ${gameLabel(v, meta)}`;

  // trick in the middle (after a completed trick: show it for a moment with the winner highlighted)
  const showLast = meta.pause && v.tricks.length && !v.trick.length;
  const tr = showLast ? v.tricks[v.tricks.length - 1] : { leader: v.leader, cards: v.trick, winner: -1 };
  const sig = `${meta.gameNo}:${v.tricks.length}:${showLast ? 1 : 0}`;
  if (sig !== lastTrickSig) { lastTrickSig = sig; prevTrickIds = []; }
  const off = [[-50, 6], [-160, -50], [-50, -106], [60, -50]];
  const fromOff = [[0, 45], [-45, 0], [0, -45], [45, 0]];
  $('trick').innerHTML = tr.cards.map((id, i) => {
    const q = (tr.leader + i) % 4, r = rel(q), [x, y] = off[r], [fx, fy] = fromOff[r];
    const fresh = !prevTrickIds.includes(id);
    return `<div class="trickcard${q === tr.winner ? ' win' : ''}${i === 0 && tr.cards.length > 0 ? ' lead' : ''}${fresh ? ' fresh' : ''}" style="--tx:${x}%;--ty:${y}%;--fx:${fx}%;--fy:${fy}%;--rot:${(r - 1.5) * 3 + (id * 37 % 11 - 5)}deg">${cardHTML(id, v.gameType)}</div>`;
  }).join('');
  prevTrickIds = tr.cards.slice();
  $('lasttrick').hidden = !v.tricks.length || v.phase === 'done';

  // status + actions
  const myTurn = v.phase !== 'done' && v.turn === me && !meta.pause && coverFor < 0 && meta.seats[me] !== 'remote' && !isBot(meta.seats[me]) || (mode === 'client' && v.phase !== 'done' && v.turn === me && !meta.pause);
  const legal = myTurn ? E.legalActions(v) : [];
  if (!myTurn) pickedCard = -1;
  const qv = showQ && legal.length > 1 ? wantQ(v, legal) : null, qBest = qv ? Math.max(...qv) : 0;
  // coach: my cards and announcements on my turn, my Vorbehalt, or an announcement I could make out of turn
  const annNow = !myTurn && coachOn && coachOk && meta.seats[me] === 'human' && coverFor < 0 ? annOption(v, me) : undefined;
  const vAsk = annNow ? Object.assign({}, v, { turn: me, annAsk: [me] }) : null, legalAsk = vAsk ? E.legalActions(vAsk) : null;
  const coachable = myTurn && legal.length > 1 && (v.phase === 'reserve' || v.phase === 'play' || v.phase === 'povAsk' || isPovCards(v.phase) && !povForced(v, legal));
  const cd = coachOn && coachOk ? coachable ? wantCoach(v, legal) : vAsk ? wantCoach(vAsk, legalAsk) : null : null;
  const cc = cd && myTurn && (v.phase === 'play' || isPovCards(v.phase)) && ratedCards(legal).length > 1 ? cardCosts(legal, cd.vals).costs : null;
  const cp = cd && myTurn && v.phase === 'povAsk' ? optCosts(legal, cd.vals) : null;
  const ca = cd && v.phase === 'play' ? myTurn ? legal.some(isAnn) && annCosts(legal, cd.vals).costs : annCosts(legalAsk, cd.vals).costs : null;
  const cr = cd && myTurn && v.phase === 'reserve' ? resvCosts(legal, cd) : null;
  const coachOf = a => cp ? costBadge(cp.costs[a]) : ca && ca[a] !== undefined ? annBadge(ca, a) : cr ? costBadge(cr.costs[a].c) + gameTag(cr.costs[a].g, cr.costs[a].r) : '';
  const qOf = a => { const i = legal.indexOf(a); return qv && i >= 0 ? qBadge(qv[i], qv[i] === qBest) : ''; };
  const qCard = {}; if (qv) legal.forEach((a, i) => { if (a < 100) qCard[a >> 1] = qBadge(qv[i], qv[i] === qBest); });
  let status = '';
  if (v.phase === 'done') status = 'Spiel vorbei';
  else if (meta.pause) status = `${esc(meta.names[v.tricks[v.tricks.length - 1].winner])} bekommt den Stich` +
    (meta.ack ? '' : mode === 'client' ? '' : meta.holding ? ' <small>(gehalten – Maus wegbewegen oder klicken)</small>' : ' <small>(Tippen zum Überspringen)</small>');
  else if (myTurn) status = v.phase === 'reserve' ? (v.forced === me ? '<b>Vorführung:</b> <small>du musst jetzt dein Pflichtsolo spielen</small>' : '<b>Vorbehalt?</b> <small>Gesund = normales Spiel</small>')
    : v.phase === 'povGive' ? `<b>Armut:</b> <small>gib ${3 - v.povGiven.length} Karte(n) ab – alle Trümpfe zuerst</small>`
    : v.phase === 'povAsk' ? `<b>${esc(meta.names[v.poor])} hat Armut</b> <small>(${v.povTrumps[0]} Trumpf) – mitnehmen?</small>`
    : v.phase === 'povReturn' ? `<b>Armut:</b> <small>gib ${3 - v.povBack.length} Karte(n) zurück</small>`
    : pickedCard >= 0 ? `<b>${E.cardName(pickedCard)} gewählt</b> <small>– nochmal tippen zum Ausspielen</small>`
    : `<b>Du bist dran</b>${v.trick.length ? '' : ' <small>– spiel aus</small>'}`;
  else status = `${esc(meta.names[v.turn])} ${isBot(meta.seats[v.turn]) ? 'überlegt…' : 'ist dran'}`;
  if (qv) { const b = qv.indexOf(qBest); status += ` <small class="qhint">KI würde: ${E.actionName(legal[b], v)} ${qBadge(qBest, true)}</small>`; }
  if (cr || cp) status += ` <small class="qhint">Coach: ${E.actionName((cr || cp).best, v)} <span class="cq best">★</span></small>`;
  let acts = '';
  const soli = myTurn && v.phase === 'reserve' ? legal.filter(a => E.isSoloResv(E.RESV[a - E.ACT_RES])) : [];
  if (myTurn && v.phase === 'reserve') {
    for (const a of legal.filter(a => !E.isSoloResv(E.RESV[a - E.ACT_RES]))) acts += `<button class="btn" data-a="${a}">${E.actionName(a, v)}${qOf(a)}${coachOf(a)}</button>`;
    if (soli.length) acts += `<button class="btn" id="b-solo">Solo wählen…</button>`;
    if (cr && cr.costs[legal[0]].g !== null) acts += `<small class="hint cg-hint">Coach: Punkte für die ganze Liste = dieses Spiel („Spiel“) + Rest der Liste („Rest“: ein Solo jetzt erfüllt das Pflichtsolo, ein offenes ist später etwas wert)</small>`;
  } else if (myTurn && v.phase === 'povAsk') for (const a of legal) acts += `<button class="btn" data-a="${a}">${E.actionName(a, v)}${qOf(a)}${coachOf(a)}</button>`;
  else if (myTurn && v.phase === 'play') {
    for (const a of legal.filter(a => a >= E.ACT_ANN)) acts += `<button class="btn" data-a="${a}">${E.actionName(a, v)}${qOf(a)}${coachOf(a)}</button>`;
    if (canUndo()) acts += `<button class="btn small" id="b-undo" title="Letzten Zug rückgängig machen">↩ Zurück</button>`;
    if (cd && cd.pred && legal.some(isAnn)) acts += annChanceHTML(cd.pred, legal);
  }
  else if (v.phase === 'play' && coverFor < 0 && (mode === 'client' || meta.seats[me] === 'human')) {   // not my turn: queue it
    const a = annOption(v, me), on = a && meta.armed === a;
    if (a) acts += `<button class="btn${on ? ' armed' : ''}" data-a="${a}" title="${on ? 'angemeldet – nochmal tippen zum Zurücknehmen' : 'wird vor der nächsten Karte angesagt'}">${E.actionName(a, Object.assign({}, v, { turn: me }))}${on ? ' ✓' : ''}${coachOf(a)}</button>`;
    if (on) status += ` <small>– ${E.actionName(a, Object.assign({}, v, { turn: me }))} kommt vor der nächsten Karte</small>`;
    if (a && cd && cd.pred && legalAsk) acts += annChanceHTML(cd.pred, legalAsk);
  }
  $('status').innerHTML = status;
  const canAck = meta.ack && (mode === 'client' || meta.seats[me] === 'human');
  const canSkip = meta.pause && !meta.ack && mode !== 'client';
  if (canAck) acts = meta.acked ? '<button class="btn" id="ack" disabled>Warte auf andere…</button>' : '<button class="btn primary" id="ack">▶ Weiter</button>';
  else if (canSkip) acts = '<button class="btn small" id="hold" title="Stich anhalten, bis du auf Weiter klickst">⏸ Pausieren</button>';
  $('actions').innerHTML = acts;
  $('mid').onclick = (canAck && !meta.acked) || canSkip ? e => { if (!e.target.closest('button')) ackTrick(me); } : null;
  $('mid').classList.toggle('ackable', (canAck && !meta.acked) || canSkip);
  $('actions').querySelectorAll('button[data-a]').forEach(b => { b.onclick = () => humanAct(+b.dataset.a); });
  if (canAck && !meta.acked && $('ack')) $('ack').onclick = () => ackTrick(me);
  if (canSkip && $('hold')) $('hold').onclick = holdTrick;
  if ($('b-solo')) $('b-solo').onclick = () => openSoloPicker(soli, v, qOf, coachOf);
  if ($('b-undo')) $('b-undo').onclick = undoMove;

  // my hand (with subtle gaps between trumps and Fehlfarben suits)
  const handGt = v.phase === 'play' || v.phase === 'done' ? v.gameType : 'normal';
  const hand = E.sortHand(v.hands[me] || [], handGt);
  const tbl = E.TABLES[handGt || 'normal'];
  const cardPhase = v.phase === 'play' || v.phase === 'povGive' || v.phase === 'povReturn';
  const legalTypes = new Set(cardPhase ? legal.filter(a => a < 100).map(a => a >> 1) : []);
  if (pickedCard >= 0 && (!hand.includes(pickedCard) || !legalTypes.has(pickedCard >> 1))) pickedCard = -1;
  let gaps = 0;
  const gapAt = hand.map((id, i) => {
    if (i === 0) return false;
    const g = tbl.cls[id >> 1] !== tbl.cls[hand[i - 1] >> 1];
    if (g) gaps++;
    return g;
  });
  const H = $('hand');
  H.className = (myTurn && cardPhase ? 'myturn' : '') + (coverFor >= 0 ? ' covered' : '');
  const w = Math.min(document.documentElement.clientWidth - 24, 760), cw = window.innerWidth <= 520 ? 50 : 62;
  const pad = parseFloat(getComputedStyle(H).paddingLeft) * 2 || 8;   // fanned designs keep room at the sides
  H.style.setProperty('--ov', Math.min(-4, Math.floor((w - 4 - pad - cw - gaps * 10) / Math.max(1, hand.length - 1) - cw)) + 'px');
  H.innerHTML = hand.map((id, i) => {
    const isLegal = legalTypes.has(id >> 1);
    const cls = (isLegal ? 'legal' : '') + (gapAt[i] ? ' gap' : '') + (id === pickedCard ? ' picked' : '');
    return cardHTML(id, handGt, cls, (isLegal && qCard[id >> 1] || '') + (cc && cc[id >> 1] !== undefined ? costBadge(cc[id >> 1]) : ''));
  }).join('');
  H.style.setProperty('--n', hand.length); [...H.children].forEach((c, i) => c.style.setProperty('--i', i));
  const playOrPick = id => {
    if (twoTap && cardPhase && pickedCard !== id) { pickedCard = id; refresh(); return; }
    pickedCard = -1; humanAct(id);
  };
  H.querySelectorAll('.card.legal').forEach(c => {
    c.tabIndex = 0;
    c.setAttribute('role', 'button');
    c.onclick = () => playOrPick(+c.dataset.id);
    c.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); playOrPick(+c.dataset.id); } };
  });
  const fx = $('facts'), showFx = coachOn && coachOk && v.phase === 'play' && !!v.facts && coverFor < 0;   // live with the coach on; closed by default (counting is part of the game)
  fx.hidden = !showFx; if (showFx) $('facts-body').innerHTML = factsHTML(v.facts, me, meta.names) + (cd && cd.pred && myTurn ? `<div class="fx fx-sub">Wahrscheinlich (aus deiner Sicht):</div>${predHTML(cd.pred, v.facts, me, meta.names, v.gameType)}` : '');

  // overlays driven by the game (not over a dialog the user opened)
  if (userDialog) return;
  if (coverFor >= 0) return showCover(meta);
  if (v.phase === 'done' && !meta.pause) return showResult(v, meta);
  closeDialog();
}

function showCover(meta) {
  openDialog(`<h2>Gerät weitergeben</h2><p><b>${esc(meta.names[coverFor])}</b> ist dran. Die anderen bitte wegschauen.</p>
    <button class="btn primary" id="uncover">Ich bin ${esc(meta.names[coverFor])}</button>`);
  $('uncover').onclick = () => { if (coverFor < 0) return; viewSeat = coverFor; coverFor = -1; closeDialog(); renderLocal(); };
}
function openReview() {
  if (!review || !review.ready || !review.items.length) return;
  // jump straight to the first noticeable mistake if one exists
  const firstErr = review.items.findIndex(it => !it.forced && it.cost >= 0.25);
  review.at = firstErr >= 0 ? firstErr : 0;
  review.open = true; userDialog = true;
  showReview();
}
function showResult(v, meta) {  // stays open until the next game starts
  const r = v.result, nm = q => esc(meta.names[q]);
  if (meta.host && meta.seats[meta.me] === 'human') startReview(meta.me);
  if (r.redeal) {
    openDialog(`<h2>Neu geben</h2><p>Niemand hat die Armut von ${nm(v.poor)} mitgenommen.</p><div class="row" style="justify-content:flex-end">
      ${meta.host ? '<button class="btn primary" id="r-next">Nächstes Spiel</button>' : '<span class="hint">Warte auf den Gastgeber…</span>'}</div>`);
    if (meta.host && $('r-next')) $('r-next').onclick = () => { closeDialog(); nextGame(); };
    return;
  }
  const re = [0, 1, 2, 3].filter(q => v.team[q] === 1), ko = [0, 1, 2, 3].filter(q => v.team[q] === 0);
  const wtxt = r.winner === 1 ? `Re gewinnt (${re.map(nm).join(' & ')})` : r.winner === 0 ? `Kontra gewinnt (${ko.map(nm).join(' & ')})` : 'Keine Partei gewinnt';
  const lines = r.lines.map(([l, p]) => `<tr><td>${esc(l)}</td><td class="${p > 0 ? 'pos' : 'neg'}">${p > 0 ? 'Re' : 'Kontra'} +${Math.abs(p)}</td></tr>`).join('');
  const seats = [0, 1, 2, 3].map(q => `<tr><td>${nm(q)} <span class="badge ${v.team[q] ? 're' : 'ko'}">${v.team[q] ? 'Re' : 'Kontra'}</span></td><td class="${r.perSeat[q] >= 0 ? 'pos' : 'neg'}">${r.perSeat[q] > 0 ? '+' : ''}${r.perSeat[q]}</td></tr>`).join('');
  const P = G && G.practice;
  const revBtn = review && review.items.length
    ? (review.ready ? '<button class="btn" id="r-rev">Analyse</button>' : '<button class="btn" id="r-rev" disabled>Analyse lädt…</button>')
    : '';
  openDialog(`<h2>${P ? 'Übungsspiel: ' : ''}${wtxt}</h2><p class="hint">${gameLabel(v, meta)} · Augen: Re ${r.re} – Kontra ${r.ko}${P ? ' · zählt nicht' : ''}</p>
    <table class="res">${lines}</table><h3>Punkte</h3><table class="res">${seats}</table>${coachHTML()}
    <div class="row" style="justify-content:flex-end;margin-top:12px">${revBtn}<button class="btn" id="r-look">Stiche ansehen</button>
    ${P ? '<button class="btn" id="r-again">Nochmal ab dort</button><button class="btn primary" id="r-back">Zurück zur Runde</button>'
      : meta.host ? '<button class="btn primary" id="r-next">Nächstes Spiel</button>' : '<span class="hint">Warte auf den Gastgeber…</span>'}</div>`);
  if (P) { $('r-again').onclick = () => startPractice(P.it, P.seat, P.r); $('r-back').onclick = endPractice; }
  $('r-look').onclick = () => showTricks(v, meta);
  if ($('r-rev') && review && review.ready) $('r-rev').onclick = openReview;
  if (meta.host && $('r-next')) $('r-next').onclick = () => { closeDialog(); nextGame(); };
}
// "Ab hier nachspielen": the reviewed game from just before one of my cards, against the same bots — a practice game
// (not logged, no effect on scores or the list); afterwards back to the match where it was
const canPractice = () => G && mode !== 'client' && !G.cfg.seats.includes('remote');
function startPractice(it, seat, r) {
  const base = G.practice ? G.saved : G;
  G = { cfg: base.cfg, rules: base.rules, scores: base.scores.slice(), history: [], gameNo: base.gameNo, dealer: base.dealer, duty: base.duty.slice(),
    listCount: base.listCount, state: E.clone(it.st), rec: Object.assign({}, r, { actions: r.actions.slice(0, it.k) }), recorded: false, pauseUntil: 0,
    waitAck: false, ackBy: new Set(), thinking: false, sameDealer: false, armed: [0, 0, 0, 0], practice: { it, seat, r }, saved: base };
  review = null; viewSeat = seat; userDialog = false; closeDialog(); toast(`Übungsspiel ab Stich ${it.v.tricks.length + 1} – zählt nicht`); update();
}
function endPractice() { G = G.saved; review = null; userDialog = false; closeDialog(); refresh(); }
function coachHTML() {   // the coach's verdict on my decisions of this game
  if (!review || !review.ask.length) return '';
  return `<h3>Coach</h3><p class="hint">${review.ready ? reviewSummary() : 'Der Coach bewertet deine Entscheidungen…'}</p>`;
}
const FORCED = [0, 'none', '·', 'keine Wahl'];
function showReview() {   // chess.com-style: step through my Vorbehalt, every trick (my card) and my announcements
  const R = review, it = R.items[R.at], meta = metaFor(R.seat), nm = q => esc(meta.names[q]), v = it.v, gt = it.type === 'resv' ? 'normal' : v.gameType;
  const lvl = x => x.forced ? FORCED : coachLevel(x.cost);
  const chipTxt = x => x.type === 'resv' ? 'V' : x.type === 'ann' ? 'A' : x.type === 'pov' || x.type === 'povask' ? 'Ar' : x.v.tricks.length + 1;
  const what = x => x.type === 'resv' ? 'Vorbehalt' : x.type === 'ann' ? `Ansage (Stich ${x.v.tricks.length + 1})` : x.type === 'povask' ? 'Armut mitnehmen?'
    : x.type === 'pov' ? (x.v.phase === 'povGive' ? 'Armut: abgeben' : 'Armut: zurückgeben') : `Stich ${x.v.tricks.length + 1}`;
  const pov = it.type === 'pov' || it.type === 'povask', cardItem = it.type === 'card' || it.type === 'pov';
  const strip = R.items.map((x, k) => { const [, cls, sign, word] = lvl(x);
    return `<button class="rv-chip cq ${cls}${k === R.at ? ' on' : ''}" data-k="${k}" title="${what(x)}: ${word}">${chipTxt(x)}<b>${sign}</b></button>`; }).join('');
  const errIdx = R.items.map((x, k) => !x.forced && x.cost >= 0.25 ? k : -1).filter(k => k >= 0);
  const nextErr = errIdx.find(k => k > R.at) ?? errIdx[0];
  const [, cls, sign, word] = lvl(it);
  const table = it.type === 'resv' || pov ? '' : v.trick.length ? v.trick.map((id, j) => `<div class="rv-c">${cardHTML(id, gt)}<span>${nm((v.leader + j) % 4)}</span></div>`).join('') : '<span class="hint">Du spielst aus.</span>';
  const hand = E.sortHand(v.hands[R.seat], gt).map(id => { const c = cardItem ? it.costs[id >> 1] : undefined;
    return cardHTML(id, gt, !cardItem ? 'legal' : (c === undefined && id !== it.a ? 'off' : 'legal') + (id === it.a ? ' played' : ''), c === undefined ? '' : costBadge(c)); }).join('');
  // Vorbehalt and announcements: the options as a list (Vorbehalt: the 6 best and mine)
  let opts = '';
  if (it.type === 'resv') {
    const order = Object.keys(it.costs).map(Number).sort((a, b) => it.costs[a].c - it.costs[b].c);
    opts = order.filter((a, k) => k < 6 || a === it.a).map(a => `<div class="rv-opt${a === it.a ? ' mine' : ''}">${costBadge(it.costs[a].c)}${gameTag(it.costs[a].g, it.costs[a].r)} ${esc(E.actionName(a, v))}${a === it.a ? ' <small>(du)</small>' : ''}</div>`).join('');
  } else if (it.type === 'povask') {
    opts = Object.keys(it.costs).map(Number).sort((a, b) => it.costs[a] - it.costs[b]).map(a => `<div class="rv-opt${a === it.a ? ' mine' : ''}">${costBadge(it.costs[a])} ${esc(E.actionName(a, v))}${a === it.a ? ' <small>(du)</small>' : ''}</div>`).join('');
  } else if (it.type === 'ann') {
    opts = Object.keys(it.costs).map(Number).sort((a, b) => it.costs[a] - it.costs[b]).map(a => `<div class="rv-opt${a === it.a ? ' mine' : ''}">${costBadge(it.costs[a])} ${a === E.ACT_ANN ? 'Keine Ansage' : esc(E.actionName(a, v))}${a === it.a ? ' <small>(du)</small>' : ''}</div>`).join('');
  }
  const name = a => it.type === 'ann' && a === E.ACT_ANN ? 'keine Ansage' : E.actionName(a, v);
  const info = it.type === 'resv' ? [v.forced === R.seat ? 'Vorführung: du musst jetzt dein Pflichtsolo spielen' : v.duty && v.duty[R.seat] ? 'dein Pflichtsolo ist noch offen' : '',
    v.listLeft > 0 ? `noch ${v.listLeft} Spiele in der Liste` : ''].filter(Boolean).join(' · ')
    : it.type === 'povask' ? `${nm(v.poor)} gibt ${v.povTrumps[0]} Trumpf ab`
    : it.type === 'pov' ? (v.phase === 'povGive' ? (v.povGiven.length ? `schon abgegeben: ${v.povGiven.map(E.cardName).join(', ')}` : 'alle Trümpfe müssen mit')
      : `bekommen: ${v.povGiven.map(E.cardName).join(', ')}` + (v.povBack.length ? ` · schon zurück: ${v.povBack.map(E.cardName).join(', ')}` : '')) : '';
  const others = [1, 2, 3].map(r => (R.seat + r) % 4).map(q => `<div class="rv-row"><span class="rv-nm">${nm(q)}</span>${E.sortHand(it.all[q], gt).map(id => cardHTML(id, gt)).join('')}</div>`).join('');
  const done = it.type === 'card' ? R.tricks[v.tricks.length] : null;   // how this trick ended
  const foot = it.type === 'povask' ? 'Armut mitnehmen oder nicht: Punkte im Vergleich zur besten Wahl (★), aus deiner Sicht und ohne Kartenglück; nimmt keiner mit, wird neu gegeben (zählt für die Liste nicht).'
    : it.type === 'pov' ? 'Zahl auf der Karte = wie viele Punkte es im Schnitt kostet, diese Karte abzugeben, gegenüber der besten (★) – aus deiner Sicht, ohne Kartenglück.'
    : it.type === 'card' && it.exact ? `Zahl auf der Karte = wie viele Punkte sie gegenüber der besten (★) kostet – exakt berechnet: alle ${it.exact} Kartenverteilungen, die zu deinem Wissen passen, bis zum Ende durchgespielt (alle spielen bestmöglich).`
    : it.type === 'card' ? 'Zahl auf der Karte = wie viele Punkte sie im Schnitt gegenüber der besten (★) kostet – aus deiner Sicht, ohne Kartenglück, wenn danach gut weitergespielt wird.'
    : it.type === 'ann' ? 'Ansagen: was die Ansage jetzt im Schnitt bringt oder kostet (Punkte aus deiner Sicht, ohne Kartenglück). Gezeigt werden deine Ansagen und der erste Moment, in dem der Coach selbst angesagt hätte.'
    : 'Vorbehalt: Punkte für die ganze Liste im Vergleich zur besten Wahl (★) = dieses Spiel („Spiel“) + Rest der Liste („Rest“). Ein Solo jetzt erfüllt dein Pflichtsolo; ein offenes Pflichtsolo ist später etwas wert (du kannst auf ein gutes Blatt warten), kurz vor Listenende droht die Vorführung.';
  const extraAnalysis = [
    v.facts ? ruleHTML(it, v) : '',
    it.type === 'card' ? signalHTML(it, R.seat, meta.names, R.team) : '',
    it.type === 'ann' && it.pred ? `<p class="hint">${annChanceHTML(it.pred, it.legal)}</p>` : '',
    it.type === 'card' && it.pred && !it.forced && v.facts ? trickLineHTML(it, v, R.seat) : '',
  ].filter(Boolean).join('');
  R.sec = R.sec || {};
  openDialog(`<div class="rv-head">
      <div class="row" style="justify-content:space-between;margin:0"><h2 style="margin:0">Analyse</h2>
      ${errIdx.length ? `<button class="btn small" id="rv-err">Nächster Fehler (${errIdx.length})</button>` : '<span class="hint">Keine Fehler 🎉</span>'}</div>
      <p class="hint" style="margin:4px 0">${reviewSummary()}</p>
      <div class="rv-strip">${strip}</div>
    </div>
    <h3 style="margin-top:6px">${what(it)} · ${it.type === 'resv' ? 'Vorbehalte' : gameLabel(v, meta)}</h3>${info ? `<p class="hint">${info}</p>` : ''}
    ${table ? `<div class="rv-row rv-table">${table}</div>` : ''}
    <p class="rv-verdict"><span class="cq ${cls}">${sign}</span> Du: <b>${esc(name(it.a))}</b> – ${it.forced ? it.type === 'pov' ? 'keine Wahl (alle Trümpfe müssen abgegeben werden)' : 'keine Wahl (einzige spielbare Karte)' : word}${!it.forced && it.cost >= 0.05 ? `, kostet ${it.exact ? '' : 'ca. '}${it.cost.toFixed(1)} P. Besser: <b>${esc(name(it.best))}</b>` : ''}${it.exact && !it.forced ? ' <small class="hint">(exakt)</small>' : ''}</p>
    ${opts ? `<div class="rv-opts">${opts}</div>` : ''}
    ${it.type === 'card' && v.facts ? whyHTML(it, v, v.facts, it.pred, R.seat, meta.names) : ''}
    <div class="rv-row rv-hand">${hand}</div>
    ${done ? `<p class="hint">Der Stich: ${done.cards.map((id, j) => `${esc(E.cardName(id))} <small>${nm((done.leader + j) % 4)}</small>`).join(' · ')} → <b>${nm(done.winner)}</b> (${done.points} Augen)</p>` : ''}
    ${extraAnalysis ? `<details class="rv-details" data-sec="extra"${R.sec.extra ? ' open' : ''}><summary>Faustregeln, Signale & Stich-Chancen</summary>${extraAnalysis}</details>` : ''}
    ${cardItem && v.facts ? `<details class="rv-details" data-sec="facts"${R.sec.facts ? ' open' : ''}><summary>Sicher bekannt & Wahrscheinlich</summary>${factsHTML(v.facts, R.seat, meta.names)}${it.pred ? `<div class="fx fx-sub">Wahrscheinlich (aus deiner Sicht):</div>${predHTML(it.pred, v.facts, R.seat, meta.names, v.gameType)}` : ''}</details>` : ''}
    <details class="rv-details" data-sec="all"${R.sec.all ? ' open' : ''}><summary>Karten der anderen zeigen <small class="hint">(Coach kennt sie nicht)</small></summary>${others}</details>
    <details class="rv-details" data-sec="foot"${R.sec.foot ? ' open' : ''}><summary>Wie bewertet der Coach?</summary><p class="hint" style="margin:4px 0 0">${foot}</p></details>
    <div class="rv-foot"><div class="row" style="justify-content:space-between;margin:0"><span><button class="btn" id="rv-prev"${R.at ? '' : ' disabled'}>←</button> <button class="btn" id="rv-next"${R.at < R.items.length - 1 ? '' : ' disabled'}>→</button></span>
    <span>${it.type === 'card' && it.st && canPractice() ? '<button class="btn" id="rv-play" title="Von dieser Stelle gegen dieselben Bots weiterspielen (zählt nicht)">Ab hier nachspielen</button> ' : ''}<button class="btn primary" id="rv-close">Zurück</button></span></div></div>`);
  if ($('rv-play')) $('rv-play').onclick = () => startPractice(it, R.seat, R.rec);
  const go = k => { R.at = Math.max(0, Math.min(R.items.length - 1, k)); showReview(); $('dlg').scrollTop = 0; };
  $('dlg').querySelectorAll('.rv-chip').forEach(b => { b.onclick = () => go(+b.dataset.k); });
  $('rv-prev').onclick = () => go(R.at - 1); $('rv-next').onclick = () => go(R.at + 1);
  if ($('rv-err')) $('rv-err').onclick = () => go(nextErr);
  $('dlg').querySelectorAll('.rv-details').forEach(d => { d.ontoggle = () => { R.sec[d.dataset.sec] = d.open; }; });
  $('rv-close').onclick = () => { R.open = false; userDialog = false; closeDialog(); refresh(); };
}
document.addEventListener('keydown', e => { if (review && review.open && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { review.at = Math.max(0, Math.min(review.items.length - 1, review.at + (e.key === 'ArrowLeft' ? -1 : 1))); showReview(); } });
function showTricks(v, meta) {
  userDialog = true;
  const rows = v.tricks.map((t, i) => `<div class="row"><span class="hint" style="width:22px">${i + 1}</span>` +
    t.cards.map((id, j) => `<div style="text-align:center;font-size:11px">${cardHTML(id, v.gameType)}${esc(meta.names[(t.leader + j) % 4]).slice(0, 6)}</div>`).join('') +
    `<span class="hint">→ ${esc(meta.names[t.winner])} (${t.points})</span></div>`).join('');
  openDialog(`<h2>Stiche</h2><div style="--cardw:44px;--cardh:64px">${rows}</div><button class="btn primary" id="t-close">Zurück</button>`);
  $('t-close').onclick = () => { userDialog = false; closeDialog(); refresh(); };
}

// ---- dialogs --------------------------------------------------------------------------------------
function openDialog(html) { $('dlg').innerHTML = html; $('ov').classList.add('on'); }
function closeDialog() { $('ov').classList.remove('on'); $('dlg').innerHTML = ''; }
function refresh() { if (mode === 'client') { if (client.v) render(client.v, client.meta); } else renderLocal(); }
function toast(msg) { const t = $('toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => { t.style.display = 'none'; }, 3500); }
function userOpen(html) { userDialog = true; openDialog(html + '<div class="row" style="justify-content:flex-end"><button class="btn" id="d-close">Schließen</button></div>'); $('d-close').onclick = userClose; }
function userClose() { userDialog = false; closeDialog(); refresh(); }

$('b-scores').onclick = () => {
  const meta = mode === 'client' ? client.meta : G && metaFor(viewSeat);
  if (!meta) return;
  const nm = q => esc(meta.names[q]);
  let cum = [0, 0, 0, 0];
  const rows = meta.history.map(h => { h.perSeat.forEach((x, q) => { cum[q] += x; });
    const type = h.soloist >= 0 && h.gameType !== 'wedding' ? `${h.duty ? 'Pflicht-' : ''}${E.RESV_DE[h.gameType]} ${nm(h.soloist)}`
      : h.gameType === 'wedding' ? 'Hochzeit' : h.gameType === 'poverty' ? 'Armut' : 'Normal';
    return `<tr><td>${h.gameNo}</td><td>${type}</td>${cum.map((c, q) => `<td class="${h.perSeat[q] > 0 ? 'pos' : 'neg'}">${c}</td>`).join('')}</tr>`; }).join('');
  userOpen(`<h2>Spielliste</h2><table class="res"><tr><td></td><td></td>${[0, 1, 2, 3].map(q => `<td><b>${nm(q)}</b></td>`).join('')}</tr>${rows || '<tr><td colspan=6 class="hint">Noch keine Spiele.</td></tr>'}</table>`);
};
$('b-rules').onclick = () => userOpen((mode === 'client' && client.v && client.v.rules ? client.v.rules.withNines : cfg.ruleset === 'ddv') ? `<h2>DDV-Turnierregeln (vereinfacht)</h2>
  <h3>Trumpf</h3><p>♥10 (Dulle) · ♣D ♠D ♥D ♦D · ♣B ♠B ♥B ♦B · ♦A ♦10 ♦K ♦9. Fehlfarben: A 10 K 9 (♥: A K 9). Gleiche Karten: die erste sticht.</p>
  <h3>Parteien</h3><p>Kreuz-Dame = <b>Re</b> (121 Augen nötig), sonst <b>Kontra</b> (120). Beide Kreuz-Damen: Hochzeit oder stille Hochzeit.</p>
  <h3>Wertung</h3><p>Gewonnen · gegen die Alten · unter 90/60/30/schwarz · Re/Kontra je 2 · Absagen · Doppelkopf, Fuchs, Karlchen. Solo ×3.</p>
  <h3>Soli</h3><p>Damen, Buben, Fleischlos, Farbsoli. Ohne Pflichtsolo-Liste ist jedes Solo ein Lustsolo: die normale Vorhand spielt aus (TSR 4.3.1).</p>` : `<h2>Unsere Hausregeln</h2>
  <h3>Blatt</h3><p><b>Ohne Neunen</b> (40 Karten, je 10). Trumpf: ♥10 · ♣D ♠D ♥D ♦D · ♣B ♠B ♥B ♦B · ♦A ♦10 ♦K. <b>Die zweite Dulle sticht die erste</b> (auch im letzten Stich).</p>
  <h3>Schweinchen</h3><p>Wer beide ♦A hat, hat die höchsten Trümpfe – angesagt erst beim Ausspielen. Nur wenn kein Solo gespielt wird.</p>
  <h3>Vorbehalte</h3><p>Solo vor Armut vor Hochzeit.
  <b>Hochzeit:</b> Partner ist, wer den ersten fremden Stich macht – oder, wenn so angesagt, den ersten fremden Fehl- bzw. Trumpfstich (in den ersten 3 Stichen, sonst allein).
  <b>Armut</b> bei höchstens 3 Trümpfen: 3 Karten inkl. aller Trümpfe abgeben, wer mitnimmt, gibt 3 beliebige zurück; nimmt keiner mit, wird neu gegeben.</p>
  <h3>Soli</h3><p>Karo (Trumpfsolo), Kreuz, Pik, Herz, Damen, Buben, <b>Königs-Solo</b> (nur Könige Trumpf), <b>Köhler</b> (Könige > Damen > Buben), Fleischloser.
  Mehrere Soli: Trumpfsolo > Köhler > Damen > Buben > Könige > Farbsolo > Fleischlos. <b>Pflichtsolo:</b> jeder muss pro Liste ein Solo spielen;
  Pflichtsolo geht vor Lustsolo, der Solist spielt aus und der Geber gibt noch einmal. Beim Lustsolo spielt die normale Vorhand aus.
  Am Ende der Liste müssen die Übrigen vorführen.</p>
  <h3>Wertung</h3><p>Wie DDV: gewonnen · gegen die Alten · unter 90/60/30/schwarz · Re/Kontra je 2 · Absagen. Sonderpunkte (nicht im Solo):
  Doppelkopf, Fuchs gefangen, Karlchen, <b>Karlchen gefangen</b>, <b>Fuchs macht letzten Stich</b>. Solo zählt dreifach.</p>
  <h3>KI-Bot und KI-Tipps</h3><p>„Bot: KI“ ist ein selbst trainiertes neuronales Netz (rund 1,1 Mrd. Übungsspiele, meist gegen sich selbst, nur Hausregeln).
  Mit <b>KI-Tipps</b> zeigt es bei jeder deiner Entscheidungen, wie wahrscheinlich es selbst so spielen würde; grün = sein Favorit.
  Achtung: es spielt noch viel zu gern Solo.</p>${logHere ? `
  <h3>Datenschutz</h3><p>Fertige Spiele, an denen ein Mensch teilnimmt, werden <b>anonym</b> gespeichert, um die KI zu verbessern:
  Kartenverteilung, Züge, Ergebnis und Spielversion. <b>Keine Namen, keine IP-Adressen, keine Geräte-Kennung.</b>
  Online-Spiele speichert nur der Gastgeber. Abschalten: „Neu“ → Haken bei „Spiele anonym speichern“ entfernen.</p>` : ''}`);

function openSettings() {
  userDialog = true;
  const curSkin = document.documentElement.dataset.skin || 'klar';
  const skinBtn = (k, label) => `<button class="skin-pick" data-s="${k}" aria-pressed="${curSkin === k}"><span class="skin-dot" data-s="${k}"></span>${label}</button>`;
  const spdBtn = (val, label) => `<button data-spd="${val}" aria-pressed="${speed === val}">${label}</button>`;
  openDialog(`<h2>Einstellungen</h2>
    <h3>Design</h3>
    <div class="skin-picks">${skinBtn('klar', 'Klar')}${skinBtn('stube', 'Stube')}${skinBtn('stamm', 'Stammtisch')}</div>
    <h3>Bot-Tempo</h3>
    <div class="seg" id="set-spd">${spdBtn(1, 'Schnell')}${spdBtn(1.6, 'Normal')}${spdBtn(2.5, 'Langsam')}</div>
    <h3>Bedienung & Hilfen</h3>
    <div class="toggle-row"><label for="set-auto"><b>Stiche automatisch einsammeln</b><span class="hint">Sammelt fertige Stiche nach kurzer Pause ein (Tippen auf den Tisch oder Leertaste überspringt sofort).</span></label><input type="checkbox" id="set-auto"${autoAck ? ' checked' : ''}></div>
    <div class="toggle-row"><label for="set-twotap"><b>Karte erst auswählen, dann spielen</b><span class="hint">Schützt vor Verklicken: erst antippen zum Hochheben, nochmal tippen zum Ausspielen.</span></label><input type="checkbox" id="set-twotap"${twoTap ? ' checked' : ''}></div>
    <div class="toggle-row"><label for="set-q"><b>KI-Tipps anzeigen</b><span class="hint">Zeigt auf Karten/Optionen, wie wahrscheinlich die KI sie spielen würde (nur Hausregeln).</span></label><input type="checkbox" id="set-q"${showQ ? ' checked' : ''}></div>
    ${logHere ? `<div class="toggle-row"><label for="set-log"><b>Spiele anonym speichern</b><span class="hint">Hilft, die KI zu verbessern (Karten, Züge, Ergebnis – keine Namen, keine IP).</span></label><input type="checkbox" id="set-log"${logGames ? ' checked' : ''}></div>` : ''}
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn primary" id="d-close">Fertig</button></div>`);
  $('dlg').querySelectorAll('.skin-pick').forEach(b => { b.onclick = () => setSkin(b.dataset.s); });
  $('dlg').querySelectorAll('#set-spd button').forEach(b => {
    b.onclick = () => { speed = +b.dataset.spd; store.set('speed', speed); $('dlg').querySelectorAll('#set-spd button').forEach(x => x.setAttribute('aria-pressed', +x.dataset.spd === speed)); };
  });
  $('set-auto').onchange = e => { autoAck = e.target.checked; store.set('autoAck', autoAck); };
  $('set-twotap').onchange = e => { twoTap = e.target.checked; store.set('twoTap', twoTap); pickedCard = -1; refresh(); };
  $('set-q').onchange = e => { showQ = e.target.checked; store.set('showQ', showQ); refresh(); };
  if ($('set-log')) $('set-log').onchange = e => { logGames = e.target.checked; store.set('logGames', logGames); };
  $('d-close').onclick = userClose;
}
$('b-settings').onclick = openSettings;

let setupTab = 'local', confirmReset = false;
function setupHTML() {
  const seatRows = [0, 1, 2, 3].map(q => `<div class="row"><input type="text" id="n${q}" value="${esc(cfg.names[q])}" maxlength="12">
    <select id="t${q}">${Object.entries(SEAT_TYPES).map(([k, l]) => `<option value="${k}"${cfg.seats[q] === k ? ' selected' : ''}>${l}</option>`).join('')}</select></div>`).join('');
  const localPane = `<h3>Plätze (in Spielreihenfolge)</h3>${seatRows}
    <p class="hint">Mehrere „Mensch“-Plätze = Gerät herumreichen. „Online-Mitspieler“ treten über den Online-Tab bei.</p>
    <h3>Regeln</h3>
    <div class="row"><select id="rset"><option value="house"${cfg.ruleset !== 'ddv' ? ' selected' : ''}>Unsere Hausregeln</option>
      <option value="ddv"${cfg.ruleset === 'ddv' ? ' selected' : ''}>DDV-Turnierregeln</option></select>
      <label>Liste</label><input type="text" id="rlist" value="${cfg.listGames || 24}" style="width:52px" inputmode="numeric"><span class="hint">Spiele (Pflichtsolo)</span></div>
    <label style="display:flex;gap:8px;align-items:flex-start;margin-top:10px"><input type="checkbox" id="koe"${cfg.koehler ? ' checked' : ''}>
      <span><b>Köhler-Training</b><br><span class="hint">In jedem Spiel spielt ein KI-Bot Köhler und du verteidigst. Nur mit Hausregeln und mindestens einem KI-Bot; ohne Pflichtsolo, wird nicht gespeichert.</span></span></label>
    ${logHere ? `<label class="hint" style="display:flex;gap:8px;align-items:flex-start;margin-top:8px"><input type="checkbox" id="logg"${logGames ? ' checked' : ''}>
      <span>Spiele anonym speichern, um die KI zu verbessern (Karten, Züge, Ergebnis – keine Namen, keine IP)</span></label>` : ''}`;
  const hasActiveMatch = G && !G.practice && (G.history.length > 0 || (G.state && G.state.tricks.length > 0));
  const goLabel = confirmReset ? 'Wirklich neu starten?' : hasActiveMatch ? 'Neue Runde starten' : 'Spielen';
  return `<h2>Neues Spiel</h2>
    <div class="tabs"><button class="tab${setupTab === 'local' ? ' on' : ''}" data-tab="local">Lokal / Bots</button><button class="tab${setupTab === 'online' ? ' on' : ''}" data-tab="online">Online${mode !== 'local' ? ' ●' : ''}</button></div>
    <div id="setup-local"${setupTab === 'local' ? '' : ' hidden'}>${localPane}</div>
    <div id="online"${setupTab === 'online' ? '' : ' hidden'}>${onlineHTML()}</div>
    <div class="row" style="justify-content:space-between;margin-top:14px">
      <button class="btn" id="d-close">Schließen</button>
      ${setupTab === 'local' || mode === 'host' ? `<button class="btn primary" id="go">${goLabel}</button>` : ''}
    </div>`;
}
function onlineHTML() {
  if (mode === 'host') {
    const link = location.href.split('?')[0] + '?join=' + roomCode;
    const seats = [0, 1, 2, 3].filter(q => cfg.seats[q] === 'remote');
    return `<p>Raum-Code: <span class="code">${roomCode}</span></p><div class="row"><input type="text" readonly value="${esc(link)}" style="flex:1;width:auto" id="link"><button class="btn small" id="copy">Link kopieren</button></div>
      <ul class="lobby">${seats.map(q => {
        const ok = remote[q] && remote[q].open;
        const botBtn = !ok && G && G.cfg.seats[q] === 'remote' ? ` <button class="btn small" data-botify="${q}">Bot übernimmt</button>` : '';
        return `<li>Platz ${q + 1}: ${ok ? '✅ ' + esc(cfg.names[q]) : '⏳ wartet…'}${botBtn}</li>`;
      }).join('') || '<li class="hint">Stell im Tab „Lokal / Bots“ mindestens einen Platz auf „Online-Mitspieler“.</li>'}</ul>
      <div class="row" style="margin-top:10px"><button class="btn small" id="leave-room">Raum schließen</button></div>`;
  }
  if (mode === 'client') return `<p>Verbunden mit Raum <span class="code">${roomCode}</span> als Platz ${client.seat + 1}.</p>
    <div class="row" style="margin-top:10px"><button class="btn small" id="leave-room">Verbindung trennen</button></div>`;
  return `<h3>Raum eröffnen</h3>
    <div class="row"><button class="btn primary" id="host">Raum eröffnen</button><span class="hint">Teile danach den Link oder Code mit Freunden.</span></div>
    <h3>Raum beitreten</h3>
    <div class="row"><input type="text" id="jcode" placeholder="Code" maxlength="5" style="width:84px;text-transform:uppercase"><input type="text" id="jname" placeholder="Dein Name" maxlength="12" style="flex:1">
      <button class="btn" id="join">Beitreten</button></div>
    <p class="hint">Peer-to-peer über PeerJS – kein eigener Server nötig. In manchen Mobilfunk-/Firmennetzen klappt die Verbindung nicht.</p>`;
}
function readSetup() {
  if (!$('n0')) return;
  cfg = { names: [0, 1, 2, 3].map(q => $('n' + q).value.trim() || 'Spieler ' + (q + 1)), seats: [0, 1, 2, 3].map(q => $('t' + q).value),
    koehler: $('koe').checked, ruleset: $('rset').value, listGames: Math.max(4, Math.min(200, parseInt($('rlist').value, 10) || 24)) };
  store.set('cfg', cfg);
  if ($('logg')) { logGames = $('logg').checked; store.set('logGames', logGames); }
}
function leaveOnline() {
  try { if (peer) peer.destroy(); } catch (e) { /* ignore */ }
  peer = null; roomCode = ''; remote = [null, null, null, null];
  client = { conn: null, seat: -1, v: null, meta: null };
  mode = 'local';
  // replace any remaining remote seats with bots so local play doesn't hang
  let changed = false;
  cfg.seats = cfg.seats.map(s => s === 'remote' ? (changed = true, 'dmc') : s);
  if (changed) store.set('cfg', cfg);
  if (G) { G.cfg.seats = G.cfg.seats.map(s => s === 'remote' ? 'dmc' : s); update(); }
  toast('Online-Verbindung beendet');
  if (!G) startMatch();
  setupTab = 'local';
  openSetup();
}
function openSetup(prefillJoin) {
  if (prefillJoin) setupTab = 'online';
  else if (mode !== 'local') setupTab = 'online';
  confirmReset = false;
  userDialog = true; openDialog(setupHTML());
  wireSetup(prefillJoin);
}
function wireSetup(prefillJoin) {
  $('d-close').onclick = userClose;
  $('dlg').querySelectorAll('.tab').forEach(t => {
    t.onclick = () => { readSetup(); setupTab = t.dataset.tab; confirmReset = false; openDialog(setupHTML()); wireSetup(); };
  });
  if ($('go')) $('go').onclick = () => {
    readSetup();
    if (mode === 'client') return toast('Du bist Gast – der Gastgeber startet das Spiel.');
    const hasActiveMatch = G && !G.practice && (G.history.length > 0 || (G.state && G.state.tricks.length > 0));
    if (hasActiveMatch && !confirmReset) { confirmReset = true; $('go').textContent = 'Wirklich neu starten?'; return; }
    userDialog = false; closeDialog(); startMatch();
  };
  wireOnline();
  if (prefillJoin && $('jcode')) { $('jcode').value = prefillJoin; $('jname').focus(); }
}
function wireOnline() {
  if ($('host')) $('host').onclick = () => {
    readSetup();
    if (!cfg.seats.includes('remote')) {
      cfg.seats[1] = 'remote'; store.set('cfg', cfg);
      if ($('t1')) $('t1').value = 'remote';
      toast('Platz 2 wurde automatisch auf „Online-Mitspieler“ gestellt.');
    }
    hostRoom();
  };
  if ($('join')) $('join').onclick = () => { const c = $('jcode').value.trim().toUpperCase(), n = $('jname').value.trim(); if (c && n) joinRoom(c, n); else toast('Code und Name eingeben'); };
  if ($('copy')) $('copy').onclick = () => { $('link').select(); try { navigator.clipboard.writeText($('link').value); toast('Link kopiert'); } catch (e) { document.execCommand('copy'); } };
  if ($('leave-room')) $('leave-room').onclick = leaveOnline;
  $('dlg').querySelectorAll('button[data-botify]').forEach(b => {
    b.onclick = () => {
      const q = +b.dataset.botify;
      cfg.seats[q] = 'dmc'; store.set('cfg', cfg);
      if (G) { G.cfg.seats[q] = 'dmc'; update(); }
      toast(`${cfg.names[q]} wird ab jetzt von einem Bot gespielt.`);
      refreshLobby();
    };
  });
  ['t0', 't1', 't2', 't3'].forEach(id => { if ($(id)) $(id).onchange = () => { readSetup(); if (mode === 'host') $('online').innerHTML = onlineHTML(), wireOnline(); }; });
}
function refreshLobby() {
  if (!userDialog || !$('online')) return;
  if (mode === 'host' && !$('go')) { openDialog(setupHTML()); wireSetup(); }
  else { $('online').innerHTML = onlineHTML(); wireOnline(); }
}
$('b-setup').onclick = () => { setupTab = mode !== 'local' ? 'online' : 'local'; openSetup(); };
$('lasttrick').onclick = () => {
  const v = mode === 'client' ? client.v : G && !G.dealing && E.view(G.state, viewSeat), meta = mode === 'client' ? client.meta : metaFor(viewSeat);
  if (!v || !v.tricks.length) return;
  const t = v.tricks[v.tricks.length - 1];
  userOpen(`<h2>Letzter Stich</h2><div class="row">${t.cards.map((id, j) => `<div style="text-align:center;font-size:12px">${cardHTML(id, v.gameType)}${esc(meta.names[(t.leader + j) % 4])}</div>`).join('')}</div><p>→ ${esc(meta.names[t.winner])} (${t.points} Augen)</p>`);
};
window.addEventListener('resize', refresh);

// ---- online (PeerJS) ------------------------------------------------------------------------------
const PEER_PREFIX = 'dokorl-';
function loadPeer(cb) {
  if (window.Peer) return cb();
  const sc = document.createElement('script');
  sc.src = 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js';
  sc.onload = cb; sc.onerror = () => toast('PeerJS konnte nicht geladen werden');
  document.head.appendChild(sc);
}
function hostRoom() {
  if ($('host')) { $('host').disabled = true; $('host').textContent = 'Eröffne Raum…'; }
  loadPeer(() => {
    try { if (peer) peer.destroy(); } catch (e) { /* ignore */ }
    roomCode = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[(Math.random() * 24) | 0]).join('');
    peer = new Peer(PEER_PREFIX + roomCode.toLowerCase());
    peer.on('open', () => { mode = 'host'; refreshLobby(); toast('Raum ' + roomCode + ' offen'); });
    peer.on('error', e => {
      if ($('host')) { $('host').disabled = false; $('host').textContent = 'Raum eröffnen'; }
      toast('Online-Fehler: ' + e.type);
      if (e.type === 'unavailable-id') hostRoom();
    });
    peer.on('connection', c => {
      c.on('data', d => hostMsg(c, d));
      c.on('close', () => { refreshLobby(); toast('Ein Mitspieler hat die Verbindung verloren (unter „Neu → Online“ kann ein Bot übernehmen)'); });
    });
  });
}
function hostMsg(c, d) {
  if (d.t === 'hello') {
    const free = [0, 1, 2, 3].filter(q => cfg.seats[q] === 'remote' && !(remote[q] && remote[q].open));
    const seat = free.find(q => cfg.names[q] === d.name) ?? free[0];
    if (seat === undefined) { c.send({ t: 'full' }); return; }
    remote[seat] = c; cfg.names[seat] = String(d.name).slice(0, 12); store.set('cfg', cfg);
    if (G) G.cfg.names[seat] = cfg.names[seat];
    c.send({ t: 'seat', seat, code: roomCode });
    refreshLobby(); toast(cfg.names[seat] + ' ist beigetreten');
    if (G) { broadcast(); renderLocal(); } else c.send({ t: 'lobby' });
  } else if (d.t === 'ack') {
    const seat = remote.indexOf(c);
    if (seat >= 0) ackTrick(seat);
  } else if (d.t === 'act') {
    const seat = remote.indexOf(c);
    if (seat >= 0 && G && !G.dealing && G.cfg.seats[seat] === 'remote') { if (isAnn(d.a) && G.state.turn !== seat) arm(seat, d.a); else act(seat, d.a); }
  }
}
function broadcast() {
  if (mode !== 'host' || !G || G.dealing) return;
  for (let q = 0; q < 4; q++) if (remote[q] && remote[q].open && G.cfg.seats[q] === 'remote')
    remote[q].send({ t: 'state', v: E.view(G.state, q), meta: Object.assign(metaFor(q), { host: false }) });
}
function joinRoom(code, name) {
  const resetBtn = () => { if ($('join')) { $('join').disabled = false; $('join').textContent = 'Beitreten'; } };
  if ($('join')) { $('join').disabled = true; $('join').textContent = 'Verbinde…'; }
  loadPeer(() => {
    try { if (peer) peer.destroy(); } catch (e) { /* ignore */ }
    peer = new Peer();
    let opened = false;
    const tout = setTimeout(() => {
      if (!opened) { resetBtn(); toast('Verbindung dauert zu lange – evtl. blockiert das Netz (Mobilfunk/Firewall) oder der Code stimmt nicht.'); }
    }, 12000);
    peer.on('error', e => { clearTimeout(tout); resetBtn(); toast('Online-Fehler: ' + e.type); });
    peer.on('open', () => {
      const c = peer.connect(PEER_PREFIX + code.toLowerCase(), { reliable: true });
      c.on('open', () => { opened = true; clearTimeout(tout); c.send({ t: 'hello', name }); });
      c.on('data', d => {
        if (d.t === 'seat') { mode = 'client'; roomCode = code; client.conn = c; client.seat = d.seat; G = null; userDialog = false; closeDialog(); toast('Verbunden – Platz ' + (d.seat + 1)); $('status').textContent = 'Warte auf den Gastgeber…'; }
        else if (d.t === 'full') { resetBtn(); toast('Raum ist voll'); }
        else if (d.t === 'state') { client.v = d.v; client.meta = d.meta; render(d.v, d.meta); }
      });
      c.on('close', () => { resetBtn(); toast('Verbindung zum Gastgeber getrennt'); });
    });
  });
}

// ---- boot -----------------------------------------------------------------------------------------
$('status').textContent = 'Spiel wird geladen…';
const params = new URLSearchParams(location.search), joinCode = params.get('join');
if (params.has('koehler')) cfg = Object.assign({}, cfg, { koehler: true, ruleset: 'house' });
if (params.has('demo')) cfg = Object.assign({}, cfg, { seats: ['uct-fast', 'heuristic', 'uct-fast', 'heuristic'] });   // watch bots play
if (logHere && !store.get('logNotice', false)) { store.set('logNotice', true); setTimeout(() => toast('Spiele werden anonym gespeichert (ohne Namen/IP), um die KI zu verbessern – abschaltbar unter „⚙“.'), 1500); }
E.ready.then(() => { if (joinCode) openSetup(joinCode.toUpperCase()); else startMatch(); },
  e => { $('status').textContent = 'Die Spiel-Engine konnte nicht geladen werden (' + e.message + '). Bitte einen aktuellen Browser verwenden.'; });
