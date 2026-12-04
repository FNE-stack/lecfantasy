// ═══════════════════════════════════════════════════════════════════════════
// app.js — the whole site as one app with real URLs (#/spieler/<id> etc.).
//
// Logged out: only public LEC data (results, schedule, pro players) + login.
// Logged in:  the league, which comes ONLY from the Worker after login — it is
//             private, there is no public file with members or picks.
// Rules from scoring.js, data + display bits from common.js, admin in
// admin-ui.js. Nothing in here can write anything without the Worker.
// ═══════════════════════════════════════════════════════════════════════════
(function () {
'use strict';

const WORKER = 'https://lecfantasy-draft.fabian-neidl.workers.dev';
const GW = 'https://esports-api.lolesports.com/persisted/gw/';
const GW_KEY = '0TvQnueqKa5mxJntVWt0w4LpLfEkrV1Ta8rQBb9Z';   // public key of lolesports.com
const FEED = 'https://feed.lolesports.com/livestats/v1/';
const U = window.LECUI, S = window.LECScoring, esc = U.esc, fmt = U.fmt;
const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} },
};

let D = null;                     // public data; D.league set from the Worker
let LIVE = null;                  // last /api/state
let session = store.get('lf.session', '');
let SEASON = new Map(), CAL = null, PK = null;
const ui = { role: '', team: '', q: '', avail: true, watch: false, sort: 'pts', psort: 'pts', prole: '', busy: false, table: null };
let watch = store.get('lf.watch', []);           // ordered: also the auto-pick queue
let lastPickCount = null, wasMyTurn = false, routeKey = '', liveNow = [];

// ── helpers ───────────────────────────────────────────────────────────────
// While a preview is running every page reads the SYNTHESIZED league instead
// of the real one, so the normal views render the previewed stage unchanged.
// Nothing is written while it is on (LECPreview.guard blocks the writes).
const L = () => (window.LECPreview && window.LECPreview.isOn() ? window.LECPreview.league() : (D && D.league));
const REAL_L = () => D && D.league;
// The admin logs in through the same form but has no team. While only the
// admin is logged in, the site shows the whole league read-only instead of
// looking logged out on every page outside #/admin.
const adminTok = () => { try { const t = JSON.parse(localStorage.getItem('lf.admin') || 'null'); return t && t.exp * 1000 > Date.now() ? t.token : null; } catch (e) { return null; } };
const asAdmin = () => !session && !!adminTok();
const loggedIn = () => !!((session || asAdmin()) && LIVE && D.league && (session ? !LIVE.admin : LIVE.admin));
const adminOnly = () => loggedIn() && !!LIVE.admin;
let liveErr = null;
const me = () => (LIVE && LIVE.me ? LIVE.me.id : '');
const status = () => (L() ? S.draftStatus(L()) : 'lobby');
const mgr = id => ((L() && L().managers) || []).find(m => m.id === id);
const mgrName = id => { const m = mgr(id); return m ? m.name : id; };
const initials = n => String(n || '?').trim().slice(0, 1).toUpperCase();
const splitLabel = slug => String(slug || '').replace(/^(lec|lck|lpl|lcs)_/, '').replace(/_\d{4}$/, '').replace(/^split_(\d)$/, 'Split $1').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
const weekName = b => (b || '').replace(/^Week (\d+)$/, 'Woche $1').replace('Finals', 'Finale');
// a calendar key is "split|block"; plain block names still work
const blockLabel = k => String(k || '').includes('|') ? splitLabel(k.split('|')[0]) + ' · ' + weekName(k.split('|').slice(1).join('|')) : weekName(k);
const splitNo = sp => (String(sp).match(/split_(\d)/) || [])[1] || String(((D.season.tournaments || []).findIndex(t => t.slug === sp) + 1) || '?');
const shortBlock = k => { const [sp, b] = String(k).split('|'); return 'S' + splitNo(sp) + ' ' + weekName(b).replace('Woche ', 'W').replace('Playoffs', 'PO').replace('Finale', 'F'); };
const scoring = () => (L() && L().scoring) || U.DEFAULT_SCORING;
const season = id => { if (!SEASON.has(id)) SEASON.set(id, U.playerSeason(D, id)); return SEASON.get(id); };
const owner = id => (L() ? S.ownership(L()).get(id) || null : null);
const f1 = n => (Number(n) || 0).toFixed(1).replace('.', ',');
const dt = iso => new Date(iso).toLocaleString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const day = iso => new Date(iso).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });
const tourLabel = () => (D.stats.season ? 'Saison ' + D.stats.season + ' · ' : '') + splitLabel(D.stats.tournament || '');
const logo = (code, size) => U.teamLogo(D, code, size || 20);
// special events (events-ui.js), built on first use with this closure's helpers
let EVU;
const EV = () => {
  if (EVU === undefined) EVU = window.LECEventsInit ? window.LECEventsInit({ get D() { return D; }, L, S, U, esc, fmt, card, loggedIn, adminOnly, me,
    api: (p, o) => api(p, o), toast: (h, pid) => toast(h, pid), render: () => render(), store, path: () => path(), scoring: () => scoring(),
    adminApi: (m, p, b) => adminApi(m, p, b), refresh: () => pollLive(true) }) : null;
  return EVU;
};
const pcell = (id, opts) => U.playerCell(D, id, Object.assign({ link: true }, opts || {}));
const card = (title, body, right) => `<section class="card"><div class="card-h"><h2>${title}</h2>${right ? `<span class="r">${right}</span>` : ''}</div>${body}</section>`;
const pageHead = (eyebrow, title, right) => `<div class="row" style="justify-content:space-between;margin-bottom:16px;flex-wrap:wrap;gap:12px"><div><div class="eyebrow">${eyebrow}</div><h1 style="font-size:40px">${title}</h1></div>${right || ''}</div>`;

function rebuild() {
  SEASON = new Map();
  CAL = S.calendar(D.schedule);
}
const playedKeys = () => CAL.keys.filter(k => D.stats.games.some(g => CAL.blockOf.get(g.match) === k));
const nextKey = () => CAL.keys.find(k => CAL.start.get(k) > Date.now()) || null;

function teamRecord(code) {
  let w = 0, l = 0;
  for (const e of D.schedule.events || []) {
    if (e.state !== 'completed') continue;
    const t = e.teams.find(x => x.code === code);
    if (!t) continue;
    if (t.outcome === 'win') w++; else if (t.outcome === 'loss') l++;
  }
  return { w, l };
}
const upcomingEvents = () => (D.schedule.events || []).filter(e => e.state !== 'completed' && new Date(e.start).getTime() > Date.now() - 4 * 3600e3);
const nextMatch = code => upcomingEvents().find(e => e.teams.some(t => t.code === code)) || null;
const opp = (e, code) => { const o = e.teams.find(t => t.code !== code); return o ? o.code : '?'; };
// the block being played now/next; else the last one that was played
function currentBlock() {
  const up = upcomingEvents()[0];
  if (up && up.block) return S.blockKey(up);
  const played = playedKeys();
  return played[played.length - 1] || CAL.keys[0] || null;
}

function standings() {
  const rows = S.standings(L(), D.stats, D.P, D.schedule, D.season, D.standings);
  const pk = playedKeys(), lastBlock = pk[pk.length - 1];
  const lead = rows.length ? rows[0].total : 0;
  return rows.map((r, i) => Object.assign(r, {
    rank: i + 1, gap: lead - r.total, week: lastBlock ? r.byBlock[lastBlock] || 0 : 0,
    ids: r.perPlayer.filter(p => p.current).map(p => p.player),
  }));
}
const h2h = () => S.h2h(L(), D.stats, D.schedule, D.P);

// ── small renderers ───────────────────────────────────────────────────────
function avatars(ids, n) {
  return '<span class="avatars">' + ids.slice(0, n || 6).map(id => {
    const p = D.P.get(id);
    return p && p.photo ? `<img src="${esc(p.photo)}" alt="" title="${esc(p.name)}" loading="lazy">` : '';
  }).join('') + '</span>';
}
function spark(id, n) {
  const rows = season(id).rows.slice(-(n || 8));
  if (!rows.length) return '<span class="dim">—</span>';
  return '<span class="spark" title="letzte Spiele">' + rows.map(r => {
    const p = Math.max(0, S.gamePoints(r, scoring()));
    return `<i class="${r.win ? '' : 'l'}" style="height:${Math.max(3, Math.min(22, p / 2.6))}px"></i>`;
  }).join('') + '</span>';
}
function matchLine(e, code) {
  const [a, b] = e.teams;
  const done = e.state === 'completed';
  const score = done ? `<b class="num">${a.wins ?? 0}:${b.wins ?? 0}</b>` : `<span class="dim">Bo${e.bestOf}</span>`;
  const mark = code && done ? ((e.teams.find(t => t.code === code) || {}).outcome === 'win' ? ' <span class="wl w">W</span>' : ' <span class="wl l">L</span>') : '';
  return `<span class="row" style="gap:8px">${logo(a.code, 22)}<b>${esc(a.code)}</b>${score}<b>${esc(b.code)}</b>${logo(b.code, 22)}${mark}</span>`;
}
function eventRows(list, withDate) {
  return list.length ? list.map(e => `<div class="row" style="padding:11px 16px;border-bottom:1px solid var(--line);justify-content:space-between;gap:8px">
    ${matchLine(e)}<span class="dim" style="font-size:12px;white-space:nowrap">${withDate ? esc(dt(e.start)) : esc(blockLabel(S.blockKey(e)))}</span></div>`).join('')
    : '<div class="empty">—</div>';
}
function topProsCard(n, withOwner) {
  const top = D.players.players.map(p => ({ p, s: season(p.id) })).sort((a, b) => b.s.pts - a.s.pts).slice(0, n);
  return card('Top Spieler', '<table><tbody>' + top.map((x, i) => {
    const o = withOwner && owner(x.p.id);
    return `<tr class="click" data-href="#/spieler/${esc(x.p.id)}"><td class="rank r${i + 1}" style="width:30px;font-size:16px">${i + 1}</td>
      <td class="fill">${pcell(x.p.id, { photo: true })}${withOwner ? `<div class="dim" style="font-size:12px;margin-top:2px">${o ? 'bei <b style="color:var(--gold-hi)">' + esc(mgrName(o)) + '</b>' : 'frei'}</div>` : ''}</td>
      <td class="num pts">${fmt(x.s.pts)}</td></tr>`;
  }).join('') + '</tbody></table>', `Fantasy-Punkte · <a href="#/spieler">alle</a>`);
}
function seasonFeed() {
  const results = (D.schedule.events || []).filter(e => e.state === 'completed').slice(-6).reverse();
  const next = upcomingEvents().slice(0, 6);
  return card('Nächste Spiele', next.length ? eventRows(next, true) : '<div class="empty">Noch keine Spiele angesetzt — der Spielplan kommt, sobald Riot ihn veröffentlicht.</div>')
    + card('Letzte Ergebnisse', eventRows(results), '<a href="#/lec">Spielplan</a>');
}

// ── public views (logged out) ─────────────────────────────────────────────
function loginCard() {
  return card('Einloggen', `<div class="card-b">
    <label>Name</label><input id="lname" autocomplete="username" style="width:100%">
    <label>Passwort</label><input id="lpw" type="password" autocomplete="current-password" style="width:100%">
    <div style="margin-top:14px"><button class="btn gold" id="doLogin">Einloggen</button></div>
    <div id="loginmsg" style="margin-top:12px"></div>
    <p class="muted" style="margin:14px 0 0;font-size:13px">Noch nicht dabei? Du brauchst einen <b style="color:var(--text)">Einladungslink</b> vom Admin.</p>
  </div>`);
}
function viewLanding() {
  return `<section class="hero">
      <div class="eyebrow">${esc(tourLabel())} · LEC</div>
      <h1>LEC Fantasy</h1>
      <div class="sub">Private Liga. Draft dein Team aus echten LEC-Profis und sammle Punkte mit jedem Spiel.</div>
    </section>
    <div class="grid g-main"><div class="stack">${seasonFeed()}</div>
      <div class="stack">${loginCard()}${topProsCard(5, false)}</div></div>`;
}
function bindLogin() {
  const btn = $('doLogin');
  if (!btn) return;
  const go = async () => {
    btn.disabled = true;
    try {
      // the admin logs in through the same form - and lands in the admin area,
      // not in a player account (the two are deliberately separate)
      if ($('lname').value.trim().toLowerCase() === 'admin') {
        const r = await api('/api/admin/login', { method: 'POST', body: { username: 'admin', password: $('lpw').value } });
        try { localStorage.setItem('lf.admin', JSON.stringify(r)); } catch (e) {}
        location.hash = '#/admin';
        return;
      }
      const r = await api('/api/login', { method: 'POST', body: { name: $('lname').value, password: $('lpw').value } });
      await startSession(r.token);
    } catch (e) { $('loginmsg').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; btn.disabled = false; }
  };
  btn.onclick = go;
  $('lpw').onkeydown = e => { if (e.key === 'Enter') go(); };
}

let joinInfo = null;
function viewJoin(code) {
  if (joinInfo === null) {
    joinInfo = 'loading';
    api('/api/invite', { method: 'POST', body: { code } })
      .then(r => { joinInfo = r; render(true); })
      .catch(e => { joinInfo = { error: e.message }; render(true); });
  }
  if (joinInfo === 'loading') return card('Einladung', '<div class="empty">prüfe Einladung …</div>');
  if (joinInfo.error) return `<div style="max-width:520px;margin:30px auto">${card('Einladung', `<div class="card-b"><div class="msg err">${esc(joinInfo.error)}</div><a href="#/">Zur Startseite</a></div>`)}</div>`;
  const open = joinInfo.status === 'lobby', full = joinInfo.members >= joinInfo.capacity;
  return `<div style="max-width:520px;margin:10px auto">
    <section class="hero"><div class="eyebrow">Einladung</div><h1>${esc(joinInfo.name || 'LEC Fantasy')}</h1>
      <div class="sub">${joinInfo.members} Manager dabei · Platz für ${joinInfo.capacity}</div></section>
    ${!open ? card('Beitreten', '<div class="card-b"><div class="msg err">Die Anmeldung ist geschlossen — der Draft hat schon begonnen. Frag den Admin.</div></div>')
      : full ? card('Beitreten', '<div class="card-b"><div class="msg err">Die Liga ist voll.</div></div>')
      : card('Beitreten', `<div class="card-b">
        <label>Dein Name (sehen alle in der Liga, damit loggst du dich ein)</label><input id="jname" maxlength="24" autocomplete="username" style="width:100%">
        <label>Passwort (min. 6 Zeichen)</label><input id="jpw" type="password" autocomplete="new-password" style="width:100%">
        <label>Passwort wiederholen</label><input id="jpw2" type="password" autocomplete="new-password" style="width:100%">
        <div style="margin-top:14px"><button class="btn gold lg" id="doJoin">Beitreten</button></div>
        <div id="joinmsg" style="margin-top:12px"></div></div>`)}
  </div>`;
}
function bindJoin(code) {
  const btn = $('doJoin');
  if (!btn) return;
  btn.onclick = async () => {
    const msg = t => { $('joinmsg').innerHTML = `<div class="msg err">${esc(t)}</div>`; };
    if ($('jpw').value !== $('jpw2').value) return msg('Die Passwörter sind nicht gleich.');
    btn.disabled = true;
    try {
      const r = await api('/api/join', { method: 'POST', body: { code, name: $('jname').value, password: $('jpw').value } });
      location.hash = '#/';
      await startSession(r.token);
      toast(`Willkommen in der Liga, <b>${esc(r.me.name)}</b>!`);
    } catch (e) { msg(e.message); btn.disabled = false; }
  };
}

// ── league views (logged in) ──────────────────────────────────────────────
function announcement() {
  const a = L().announcement;
  return a && a.text ? `<div class="note" style="display:flex;gap:10px;align-items:flex-start"><span>📣</span><div>${esc(a.text)}</div></div>` : '';
}

function viewHome() {
  const st = status(), prog = S.draftProgress(L()), clock = S.currentPicker(L());
  const members = L().managers || [];
  const mode = ui.table || L().standingsMode || 'points';
  let h = announcement() + (EV() ? EV().eventBanner() : '');
  const heroSub = st === 'lobby' ? `Anmeldung läuft — ${members.length} Manager dabei. ${L().draft.scheduledAt ? `Draft am <b>${esc(dt(L().draft.scheduledAt))}</b> — noch <b id="countdown" data-deadline="${esc(L().draft.scheduledAt)}">…</b>.` : 'Der Admin startet den Draft.'}`
    : st === 'live' ? (clock ? `Draft läuft · Pick ${prog.done + 1}/${prog.total} — <b>${esc(mgrName(clock))}</b> ist am Zug.` : 'Draft läuft.')
    : 'Kader stehen. Punkte kommen automatisch nach jedem LEC-Spieltag.';
  h += `<section class="hero">
    <div class="eyebrow">${st === 'live' ? '<span class="live-dot"></span>&nbsp; Draft live' : st === 'lobby' ? 'Anmeldung' : 'Saison'} · ${esc(tourLabel())}</div>
    <h1>${esc(L().name || 'LEC Fantasy')}</h1><div class="sub">${heroSub}</div>
    <div class="hero-stats">
      <div><div class="big-num">${members.length}</div><div class="k">Manager</div></div>
      <div><div class="big-num">${prog.done}/${prog.total}</div><div class="k">Picks</div></div>
      <div><div class="big-num">${new Set(D.stats.games.map(g => g.game)).size}</div><div class="k">Spiele erfasst</div></div>
    </div>
    <div class="cta">${st !== 'done' ? '<a class="btn gold lg" href="#/draft">Zum Draft</a>' : '<a class="btn gold lg" href="#/mein-team">Mein Team</a>'}</div>
  </section>`;

  const toggle = `<span class="chips"><button class="chip ${mode === 'points' ? 'on' : ''}" data-table="points">Punkte</button><button class="chip ${mode === 'h2h' ? 'on' : ''}" data-table="h2h">Head-to-Head</button></span>`;
  let table;
  if (mode === 'h2h') {
    const hh = h2h();
    table = `<table><thead><tr><th>#</th><th>Manager</th><th class="num">S–N–U</th><th class="num hide-s">Punkte für</th><th class="num hide-s">gegen</th></tr></thead><tbody>` +
      hh.table.map((r, i) => `<tr class="click ${r.manager === me() ? 'me' : ''}" data-href="#/manager/${esc(r.manager)}">
        <td class="rank r${i + 1}">${i + 1}</td><td class="fill"><b>${esc(r.name)}</b>${r.manager === me() ? ' <span class="pill gold">Du</span>' : ''}</td>
        <td class="num pts">${r.w}–${r.l}–${r.t}</td><td class="num hide-s">${fmt(r.pf)}</td><td class="num hide-s dim">${fmt(r.pa)}</td></tr>`).join('') + '</tbody></table>';
  } else {
    table = `<table><thead><tr><th>#</th><th>Manager</th><th class="num hide-s">Letzte Woche</th><th class="num hide-s">Rückstand</th><th class="num">Punkte</th></tr></thead><tbody>` +
      standings().map(r => `<tr class="click ${r.manager === me() ? 'me' : ''}" data-href="#/manager/${esc(r.manager)}">
        <td class="rank r${r.rank}">${r.rank}</td>
        <td class="fill"><div class="row" style="gap:10px;min-width:0"><span class="userchip" style="padding:0;border:0;background:none"><span class="av">${esc(initials(r.name))}</span></span>
          <div style="min-width:0"><b>${esc(r.name)}</b>${r.manager === me() ? ' <span class="pill gold">Du</span>' : ''}${r.adjust ? ` <span class="pill" title="Punktekorrektur">${r.adjust > 0 ? '+' : ''}${fmt(r.adjust)}</span>` : ''}
          <div class="hide-s" style="margin-top:3px">${r.ids.length ? avatars(r.ids, 6) : '<span class="dim" style="font-size:12px">noch kein Kader</span>'}</div></div></div></td>
        <td class="num hide-s">${fmt(r.week)}</td><td class="num hide-s dim">${r.rank === 1 ? '—' : '−' + fmt(r.gap)}</td>
        <td class="num pts" style="font-size:16px">${fmt(r.total)}</td></tr>`).join('') + '</tbody></table>';
  }
  h += `<div class="grid g-main"><div class="stack">${card('Tabelle', table, toggle)}${recapCard()}${seasonFeed()}</div><div class="stack">${matchupCard()}${chatCard()}${hallCard()}${topProsCard(5, true)}</div></div>`;
  return h;
}

function matchupCard(only) {
  const b = currentBlock();
  if (!b || (L().managers || []).length < 2) return '';
  const wk = h2h().weeks.find(w => w.block === b);
  if (!wk) return '';
  const games = wk.games.filter(g => !only || g.a === only || g.b === only);
  const side = (id, pts, right) => id
    ? `<div style="flex:1;min-width:0;text-align:${right ? 'right' : 'left'};${id === me() ? 'color:var(--gold-hi)' : ''}"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(mgrName(id))}</b>${wk.played ? `<span class="pts">${fmt(pts)}</span>` : ''}</div>`
    : `<div style="flex:1;text-align:${right ? 'right' : 'left'}" class="dim">spielfrei</div>`;
  const rows = games.map(g => `<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--line);gap:12px">${side(g.a, g.pa)}<span class="dim" style="font-family:var(--display)">VS</span>${side(g.b, g.pb, true)}</div>`).join('');
  return card(only ? 'Dein Duell' : 'Duelle', rows || '<div class="empty">—</div>', esc(blockLabel(b)) + (wk.played ? '' : ' · kommt'));
}

function viewMine() { return viewManager(me(), true); }

function viewManager(id, isMe) {
  const m = mgr(id);
  if (!m) return card('Manager', '<div class="empty">Manager nicht gefunden.</div>');
  const st = standings(), row = st.find(r => r.manager === id) || { total: 0, rank: '–', gap: 0, perPlayer: [], ids: [], adjust: 0 };
  const ids = row.ids, sc = scoring();
  const wk = playedKeys().map(k => ({ block: k, pts: row.byBlock ? row.byBlock[k] || 0 : 0 }));
  const max = Math.max(10, ...wk.map(w => w.pts));
  const ahead = st[row.rank - 2];
  const best = row.perPlayer.find(p => p.current) || row.perPlayer[0];

  const teams = new Map();
  for (const pid of ids) { const p = D.P.get(pid); if (p) (teams.get(p.team) || teams.set(p.team, []).get(p.team)).push(pid); }
  const upcoming = upcomingEvents().filter(e => e.teams.some(t => teams.has(t.code))).slice(0, 6);
  const upH = upcoming.length ? upcoming.map(e => `<div class="row" style="padding:11px 16px;border-bottom:1px solid var(--line);justify-content:space-between;flex-wrap:wrap;gap:8px">
      <div><div class="dim" style="font-size:12px">${esc(dt(e.start))} · ${esc(blockLabel(S.blockKey(e)))}</div>${matchLine(e)}</div>${avatars(e.teams.flatMap(t => teams.get(t.code) || []), 5)}</div>`).join('')
    : `<div class="empty">${ids.length ? 'Noch keine Spiele angesetzt — sobald Riot den Spielplan veröffentlicht, stehen hier die nächsten Spiele deiner Spieler.' : 'Erst draften, dann gibt es Spiele.'}</div>`;

  const rosterRows = ids.map(pid => {
    const p = D.P.get(pid) || {}, s = season(pid), nm = nextMatch(p.team), lastG = s.rows[s.rows.length - 1];
    return `<tr class="click" data-href="#/spieler/${esc(pid)}"><td class="fill">${pcell(pid, { photo: true })}</td>
      <td class="hide-s dim" style="white-space:nowrap;font-size:12px">${nm ? esc(dt(nm.start)) + ' vs ' + esc(opp(nm, p.team)) : '—'}</td>
      <td class="hide-s">${spark(pid)}</td><td class="num hide-s">${lastG ? fmt(S.gamePoints(lastG, sc)) : '—'}</td>
      <td class="num pts">${fmt((row.perPlayer.find(x => x.player === pid) || {}).pts || 0)}</td></tr>`;
  }).join('');
  const former = row.perPlayer.filter(p => !p.current && p.pts);
  const feed = D.stats.games.filter(g => ids.includes(g.player)).sort((a, b) => (b.ts + b.n).localeCompare(a.ts + a.n)).slice(0, 12)
    .map(r => `<tr><td class="dim" style="white-space:nowrap">${esc(day(r.ts))}</td><td class="fill">${pcell(r.player)}</td>
      <td>${U.champIcon(D, r.champ, 22)}</td><td class="num hide-s" style="white-space:nowrap">${r.k}/${r.d}/${r.a}</td>
      <td><span class="wl ${r.win ? 'w' : 'l'}">${r.win ? 'W' : 'L'}</span></td><td class="num pts">${fmt(S.gamePoints(r, sc))}</td></tr>`).join('');

  let h = (isMe ? announcement() : '') + `<section class="hero">
    <div class="eyebrow">${isMe ? 'Mein Team' : 'Manager'} · ${esc(tourLabel())}</div><h1>${esc(m.name)}</h1>
    <div class="sub">${row.rank === 1 && row.total > 0 ? 'Tabellenführer.' : ahead ? `${fmt(row.gap)} Punkte hinter Platz 1 · ${fmt(ahead.total - row.total)} hinter ${esc(ahead.name)}` : ''}</div>
    <div class="hero-stats">
      <div><div class="big-num" style="color:var(--gold-hi)">${row.rank}.</div><div class="k">Platz</div></div>
      <div><div class="big-num">${fmt(row.total)}</div><div class="k">Punkte</div></div>
      <div><div class="big-num">${fmt(wk.length ? wk.reduce((a, w) => a + w.pts, 0) / wk.length : 0)}</div><div class="k">Ø pro Woche</div></div>
      <div><div class="big-num">${ids.length}</div><div class="k">Spieler</div></div>
      ${best ? `<div><div class="big-num">${esc(U.playerName(D, best.player))}</div><div class="k">Bester Spieler</div></div>` : ''}
    </div>
    ${isMe ? '<div class="cta"><button class="btn" id="logout">Abmelden</button></div>' : ''}
  </section>`;
  if (isMe) h += pushCard();
  if (isMe) h += lineupCard();
  if (isMe && status() === 'done') {
    const tr = S.transferRules(L()), win = S.transferWindow(L(), undefined, D.season), n = pendingForMe();
    if ((tr.enabled || tr.freeAgents) && (tr.mode === 'always' || win.open || n)) h += `<a class="note" href="#/transfers" style="display:flex;align-items:center;gap:12px;color:inherit">
      <span>⇄</span><div style="flex:1">${n ? `<b>${n} Trade-Angebot${n > 1 ? 'e' : ''} für dich.</b> ` : ''}Transfers: ${tr.mode === 'always' || win.open ? '<b>Fenster offen</b>' : 'Fenster zu'} — Trades und Free Agents.</div><span class="btn gold sm">Öffnen</span></a>`;
  }
  h += `<div class="grid g-main" style="margin-bottom:18px">
    <div class="stack">${card('Kader', ids.length ? `<table><thead><tr><th>Spieler</th><th class="hide-s">Nächstes Spiel</th><th class="hide-s">Form</th><th class="num hide-s">Letztes</th><th class="num">Punkte</th></tr></thead><tbody>${rosterRows}</tbody></table>`
        : `<div class="empty">Noch kein Kader. ${status() !== 'done' ? '<a href="#/draft">Zum Draft →</a>' : ''}</div>`)}
      ${wk.length ? card('Punkte pro Woche', `<div class="card-b"><div class="bars">${wk.map(w => `<div class="b"><b>${Math.round(w.pts)}</b><i style="height:${Math.max(2, w.pts / max * 92)}px"></i><span>${esc(shortBlock(w.block))}</span></div>`).join('')}</div></div>`, `${wk.length} Wochen`) : ''}
      ${former.length ? card('Ehemalige Spieler', '<table><tbody>' + former.map(p => `<tr><td class="fill">${pcell(p.player, { photo: true })}</td><td class="num pts">${fmt(p.pts)}</td></tr>`).join('') + '</tbody></table>', 'Punkte bis zum Wechsel') : ''}</div>
    <div class="stack">${matchupCard(id)}${card('Nächste Spiele', upH)}${card('Platzierung', standMini(id))}</div></div>`;
  if (feed) h += card(isMe ? 'Letzte Spiele deiner Spieler' : 'Letzte Spiele', `<table><tbody>${feed}</tbody></table>`);
  return h;
}
function standMini(id) {
  return '<table><tbody>' + standings().map(r => `<tr class="click ${r.manager === id ? 'me' : ''}" data-href="#/manager/${esc(r.manager)}">
    <td class="rank r${r.rank}" style="width:34px;font-size:16px">${r.rank}</td><td class="fill"><b>${esc(r.name)}</b></td><td class="num pts">${fmt(r.total)}</td></tr>`).join('') + '</tbody></table>';
}

// ── lineup (weekly) ───────────────────────────────────────────────────────
const lu = { key: null, starters: {}, captain: null, vice: null, busy: false };
function lineupCard() {
  const lc = S.lineupConfig(L());
  if (!lc.enabled || status() !== 'done') return '';
  const key = nextKey();
  const role = id => (D.P.get(id) || {}).role;
  let h = '';
  // last played week: what actually counted
  const row = standings().find(r => r.manager === me());
  const pk = playedKeys(), lastK = pk[pk.length - 1];
  const last = row && lastK && row.lineups ? row.lineups[lastK] : null;
  const lastHtml = last ? `<div class="card-b muted" style="font-size:12px;border-top:1px solid var(--line);line-height:1.7">
      Zuletzt (${esc(blockLabel(lastK))}): ${last.active.map(id => `<b style="color:var(--text)">${esc(U.playerName(D, id))}</b>${id === last.captainScored ? ' ©' : ''}`).join(', ')}
      ${last.subs.length ? ' · Auto-Wechsel: ' + last.subs.map(x => esc(U.playerName(D, x.out)) + ' → ' + esc(U.playerName(D, x.in))).join(', ') : ''}
      ${last.auto ? ' <span class="pill">automatisch</span>' : ''} · <b style="color:var(--text)">${fmt(row.byBlock[lastK] || 0)} Pkt</b></div>` : '';
  if (!key) return card('Aufstellung', '<div class="empty">Gerade keine anstehende Woche — der Spielplan kommt mit dem nächsten Split.</div>' + lastHtml);
  const pv = S.lineupPreview(L(), D.stats, D.P, D.schedule, me(), key);
  if (!pv || !pv.roster.length) return '';
  if (lu.key !== key) { lu.key = key; lu.starters = {}; pv.starters.forEach(id => lu.starters[role(id)] = id); lu.captain = pv.captain; lu.vice = pv.vice; }
  const slots = L().roster.slots || [];
  const chosen = slots.map(r => lu.starters[r]).filter(Boolean);

  // Games per team THIS week. Only worth a column when it actually differs -
  // in the LEC regular season every team plays the same number (3/3/3/2), so
  // the column would show the same figure on every row. It varies in playoffs,
  // in a short week and in Swiss stages, and there it matters a lot.
  const weekGames = new Map();
  for (const e of (D.schedule.events || [])) {
    if (S.blockKey(e) !== key) continue;
    for (const t of (e.teams || [])) if (t.code) weekGames.set(t.code, (weekGames.get(t.code) || 0) + 1);
  }
  const gameCounts = new Set([...weekGames.values()]);
  const showGames = gameCounts.size > 1;

  // Opponents this week, in kickoff order.
  const weekOpp = new Map();
  for (const e of (D.schedule.events || []).slice().sort((a, b) => String(a.start).localeCompare(String(b.start)))) {
    if (S.blockKey(e) !== key) continue;
    const ts = e.teams || [];
    if (ts.length !== 2) continue;
    for (const t of ts) {
      if (!t.code) continue;
      const other = ts.find(x => x.code !== t.code);
      if (!other || !other.code) continue;
      (weekOpp.get(t.code) || weekOpp.set(t.code, []).get(t.code)).push(other.code);
    }
  }

  // One row per player, identical facts for everyone, no ranking and no
  // highlighting: which numbers matter is the manager's call, not ours.
  const rows = slots.map(r => {
    const opts = pv.roster.filter(id => role(id) === r);
    return opts.map((id, i) => {
      const p = D.P.get(id) || {}, st = season(id);
      const lastG = st.rows[st.rows.length - 1];
      const opp = (weekOpp.get(p.team) || []);
      const on = lu.starters[r] === id;
      return `<tr class="lur${on ? ' on' : ''}">
        <td class="lurole">${i === 0 ? esc(r) : ''}</td>
        <td class="lupick"><label style="display:block;cursor:pointer;padding:2px 0">
          <input type="radio" name="lu_${r}" value="${esc(id)}" data-lu="${r}" ${on ? 'checked' : ''}></label></td>
        <td class="fill"><a href="#/spieler/${esc(id)}" style="color:inherit;text-decoration:none">${esc(U.playerName(D, id))}</a>
          <span class="dim" style="font-size:11px"> ${esc(p.team || '')}</span></td>
        ${showGames ? `<td class="num">${weekGames.get(p.team) || 0}</td>` : ''}
        <td class="hide-s dim" style="font-size:12px;white-space:nowrap">${opp.length ? esc(opp.join(', ')) : '—'}</td>
        <td class="hide-s">${spark(id)}</td>
        <td class="num hide-s">${lastG ? fmt(S.gamePoints(lastG, sc)) : '—'}</td>
        <td class="num">${st.games ? fmt(st.avg) : '—'}</td>
        <td class="num dim hide-s">${st.games || 0}</td></tr>`;
    }).join('');
  }).join('');

  const head = `<tr><th></th><th></th><th>Spieler</th>${showGames ? '<th class="num" title="Spiele dieser Woche">Sp.</th>' : ''}
    <th class="hide-s">Gegner</th><th class="hide-s">Form</th><th class="num hide-s">Letztes</th>
    <th class="num" title="Schnitt pro Spiel diese Saison">Ø</th><th class="num dim hide-s">Spiele</th></tr>`;
  const sel = (id, v) => `<select id="${id}">${chosen.map(x => `<option value="${esc(x)}" ${x === v ? 'selected' : ''}>${esc(U.playerName(D, x))}</option>`).join('')}</select>`;
  const lock = CAL.start.get(key);
  const savedHere = (((L().lineups || {})[me()]) || {})[key];
  return card(`Aufstellung — ${esc(blockLabel(key))}`, `<div style="overflow-x:auto"><table class="tight lineup"><thead>${head}</thead><tbody>${rows}</tbody></table></div>
    <div class="card-b row" style="flex-wrap:wrap;gap:12px;border-top:1px solid var(--line)">
      <label style="margin:0">Kapitän ×${String(S.lineupConfig(L()).captain).replace('.', ',')} ${sel('luCap', lu.captain)}</label><label style="margin:0">Vize ${sel('luVice', lu.vice)}</label>
      <button class="btn gold sm" id="luSave" ${lu.busy ? 'disabled' : ''}>Speichern</button>
      <span class="muted" style="font-size:12px">${savedHere ? 'gespeichert' : pv.carried ? 'Vorwoche wird übernommen' : 'noch nichts gesetzt'} · Sperre <b id="countdown" data-deadline="${new Date(lock).toISOString()}">…</b></span></div>
    <div class="card-b muted" style="font-size:12px;padding-top:0">Nur die Starter punkten. Spielt ein Starter in der Woche nicht, springt der Bankspieler seiner Rolle ein; spielt der Kapitän nicht, bekommt der Vize den Bonus.<br>Ohne Änderung läuft deine <b>letzte Aufstellung</b> weiter — es wird nichts für dich optimiert.</div>${lastHtml}`,
    `${pv.roster.length} im Kader`);
}
async function saveLineup() {
  const slots = L().roster.slots || [];
  const starters = slots.map(r => lu.starters[r]);
  lu.captain = $('luCap').value; lu.vice = $('luVice').value;
  if (lu.captain === lu.vice) return toast('<span style="color:#ffb1b3">Kapitän und Vize müssen verschieden sein.</span>');
  lu.busy = true; render();
  try { await api('/api/lineup', { method: 'POST', body: { block: lu.key, starters, captain: lu.captain, vice: lu.vice } }); toast('Aufstellung gespeichert.'); }
  catch (e) { toast(`<span style="color:#ffb1b3">${esc(e.message)}</span>`); }
  finally { lu.busy = false; await pollLive(true); }
}

// ── pick'em ───────────────────────────────────────────────────────────────
const pkForm = {};
async function loadPickem() {
  try { PK = (await api('/api/pickem')).pickems; } catch (e) { PK = {}; }
  if (path() === '/pickem') render();
}
function pickemInput(split, q, val, disabled) {
  const def = S.PICKEM_TYPES[q.type] || {};
  const name = `pk_${split}_${q.id}`;
  const dis = disabled ? 'disabled' : '';
  if (def.kind === 'number') return `<input type="number" step="0.1" data-pk="${esc(split)}" data-q="${esc(q.id)}" value="${esc(val || '')}" style="width:120px" ${dis}>`;
  let opts = [];
  if (def.kind === 'team') opts = D.teams.teams.map(t => [t.code, t.name]);
  if (def.kind === 'player') opts = D.players.players.slice().sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name)).map(p => [p.id, `${p.name} (${p.team} ${p.role})`]);
  if (def.kind === 'champion') opts = Object.entries(D.champs.names || {}).sort((a, b) => a[1].localeCompare(b[1]));
  return `<select data-pk="${esc(split)}" data-q="${esc(q.id)}" ${dis} style="max-width:100%"><option value="">— wählen —</option>${opts.map(([v, l]) => `<option value="${esc(v)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
}
const pickLabel = (q, v) => {
  if (v === undefined || v === null || v === '') return '<span class="dim">—</span>';
  const kind = (S.PICKEM_TYPES[q.type] || {}).kind;
  if (kind === 'team') return logo(v, 18) + ' ' + esc(v);
  if (kind === 'player') return esc(U.playerName(D, v));
  if (kind === 'champion') return U.champIcon(D, v, 20) + ' ' + esc((D.champs.names || {})[v] || v);
  return esc(v);
};
// the admin has no tips: lock state straight from the league, fresh each time
function adminPK() {
  const now = new Date().toISOString();
  return Object.fromEntries(Object.keys(L().pickems || {}).map(sp => { const lock = S.pickemLock(L(), D.schedule, sp); return [sp, { lockAt: lock, locked: !!(lock && lock <= now), mine: {} }]; }));
}
function viewPickem() {
  if (adminOnly()) PK = adminPK();
  if (PK === null) { loadPickem(); return pageHead('Pick\'em', 'Pick\'em') + card('Pick\'em', '<div class="empty">lädt …</div>'); }
  const lg = L();
  const splits = Object.keys(lg.pickems || {}).sort((a, b) => a.localeCompare(b));
  let h = pageHead(esc(tourLabel()), 'Pick\'em', '<span class="dim" style="font-size:12px">Punkte zählen zur Fantasy-Wertung</span>');
  if (!splits.length) return h + card('Pick\'em', adminOnly()
    ? '<div class="empty">Noch kein Pick\'em offen. Du öffnest ihn unter <a href="#/admin">Admin → Pick\'em</a> — Fragen und Punkte wählst du dort.</div>'
    : '<div class="empty">Noch kein Pick\'em offen — der Admin öffnet ihn vor jedem Split.</div>');
  const pts = S.pickemPoints(lg, D.stats, D.schedule, D.P, D.standings);
  for (const split of splits.reverse()) {
    const pe = lg.pickems[split], st = (PK || {})[split] || {};
    const locked = st.locked || pe.revealed;
    const done = S.splitDone(D.schedule, split);
    const truth = S.pickemTruth(lg, D.stats, D.schedule, split, D.P, D.standings.tournaments[split]);
    const mine = pkForm[split] || (pkForm[split] = Object.assign({}, st.mine || {}));
    const max = (pe.questions || []).reduce((n, q) => n + (Number(q.points) || 0), 0);
    let body;
    if (!locked && adminOnly()) {
      body = '<table class="tight"><tbody>' + (pe.questions || []).map(q => `<tr><td class="fill" style="white-space:normal"><b>${esc(q.label || S.PICKEM_TYPES[q.type].label)}</b></td><td class="num"><span class="pill">${q.points} Pkt</span></td></tr>`).join('') + '</tbody></table>'
        + `<div class="card-b muted" style="font-size:12px">Die Spieler tippen bis zum ersten Spiel — <b id="countdown" data-deadline="${esc(st.lockAt || '')}">…</b>. Ihre Tipps siehst du danach hier. Als Admin tippst du nicht mit; Fragen ändern unter <a href="#/admin">Admin → Pick'em</a>.</div>`;
    } else if (!locked) {
      body = '<table class="tight"><tbody>' + (pe.questions || []).map(q => `<tr><td class="fill" style="white-space:normal"><b>${esc(q.label || S.PICKEM_TYPES[q.type].label)}</b> <span class="pill">${q.points} Pkt</span></td>
        <td style="width:45%">${pickemInput(split, q, mine[q.id])}</td></tr>`).join('') + '</tbody></table>'
        + `<div class="card-b row" style="flex-wrap:wrap"><button class="btn gold" data-pksave="${esc(split)}">Tipps speichern</button>
           <span class="muted" style="font-size:12px">Bis zum ersten Spiel änderbar — <b id="countdown" data-deadline="${esc(st.lockAt || '')}">…</b>. Niemand sieht deine Tipps vorher.</span></div>`;
    } else {
      const mgrs = (lg.managers || []);
      const truthOf = q => { const def = S.PICKEM_TYPES[q.type] || {}; if (def.manual) return q.answer ? [q.answer] : []; const t = truth[q.type]; return t instanceof Set ? [...t] : typeof t === 'number' ? [t] : []; };
      body = `<div style="overflow-x:auto"><table class="tight"><thead><tr><th>Frage</th><th>${done ? 'Ergebnis' : 'Stand jetzt'}</th>${mgrs.map(m => `<th>${esc(m.name)}</th>`).join('')}</tr></thead><tbody>` +
        (pe.questions || []).map(q => {
          const tv = truthOf(q);
          return `<tr><td style="white-space:normal;min-width:140px"><b>${esc(q.label || S.PICKEM_TYPES[q.type].label)}</b> <span class="pill">${q.points}</span></td>
            <td>${tv.length ? tv.slice(0, 2).map(v => pickLabel(q, v)).join(', ') : '<span class="dim">offen</span>'}</td>
            ${mgrs.map(m => { const v = ((pe.picks || {})[m.id] || {})[q.id]; const ok = done && pts[m.id] && pts[m.id].bySplit[split] && pts[m.id].bySplit[split].correct.includes(q.id);
              return `<td style="${m.id === me() ? 'background:var(--gold-soft)' : ''}">${pickLabel(q, v)}${ok ? ' <span class="wl w">✓</span>' : ''}</td>`; }).join('')}</tr>`;
        }).join('') + `<tr><td><b>Punkte</b></td><td></td>${mgrs.map(m => `<td class="pts">${done ? fmt((pts[m.id] && pts[m.id].bySplit[split] || {}).pts || 0) : '—'}</td>`).join('')}</tr></tbody></table></div>`;
    }
    h += card(`${esc(splitLabel(split))} ${locked ? (done ? '· ausgewertet' : '· läuft') : '· offen'}`, body, `max. ${max} Punkte`);
  }
  return h;
}
async function savePickem(split) {
  try { await api('/api/pickem', { method: 'POST', body: { split, picks: pkForm[split] || {} } }); toast('Tipps gespeichert.'); await loadPickem(); }
  catch (e) { toast(`<span style="color:#ffb1b3">${esc(e.message)}</span>`); }
}

// ── draft ─────────────────────────────────────────────────────────────────
function viewDraft() {
  const lg = L(), st = status(), prog = S.draftProgress(lg), clock = S.currentPicker(lg);
  const mine = st === 'live' && clock === me();
  const picks = lg.draft.picks || [], last = picks[picks.length - 1];
  const dl = LIVE.deadline, timer = lg.draft.timer || {};
  let h = announcement();
  h += `<div class="clock ${mine ? 'mine' : ''}">
    <div style="min-width:0"><div class="eyebrow">${st === 'lobby' ? 'Anmeldung' : st === 'done' ? 'Draft abgeschlossen' : `Runde ${prog.round} · Pick ${prog.done + 1}/${prog.total}`}</div>
    <div class="who">${st === 'lobby' ? 'Gleich geht\'s los' : st === 'done' ? 'Kader stehen' : mine ? 'Du bist dran' : esc(mgrName(clock)) + ' ist dran'}</div>
    <div class="meta">${st === 'lobby' ? `${(lg.managers || []).length} Manager dabei — ${lg.draft.scheduledAt ? 'Draft am <b>' + esc(dt(lg.draft.scheduledAt)) + '</b>' + (lg.draft.autoStart ? ', startet automatisch' : '') : 'der Admin startet den Draft'}. Stell dir schon mal deine ★ Watchlist zusammen.`
      : last ? `Letzter Pick: <b>${esc(mgrName(last.manager))}</b> → ${esc(U.playerName(D, last.player))}${last.by === 'auto' ? ' <span class="pill">Auto</span>' : ''}` : ''}</div></div>
    <div class="timer">${st === 'lobby' && lg.draft.scheduledAt ? `<div class="big-num" id="countdown" data-deadline="${esc(lg.draft.scheduledAt)}">—</div><div class="meta">bis zum Draft</div>` : st === 'live' && dl ? `<div class="big-num" id="countdown" data-deadline="${esc(dl)}">—</div><div class="meta">${timer.mode === 'auto' ? 'bis Auto-Pick' : 'Zeit für den Pick'}</div>`
      : st === 'live' && last && last.at ? `<div class="big-num" id="elapsed" data-since="${esc(last.at)}">0:00</div><div class="meta">seit letztem Pick</div>` : ''}</div>
  </div>`;

  const own = S.ownership(lg);
  const idx = new Map(D.players.players.map(p => [p.id, p]));
  const level = st === 'live' ? S.relaxLevel(lg, idx, me()) : 0;
  const q = ui.q.toLowerCase();
  let list = D.players.players.filter(p =>
    (!ui.role || p.role === ui.role) && (!ui.team || p.team === ui.team) &&
    (!ui.avail || !own.has(p.id)) && (!ui.watch || watch.includes(p.id)) &&
    (!q || [p.name, p.realName, p.team, (D.T.get(p.team) || {}).name].join(' ').toLowerCase().includes(q)));
  list.sort((a, b) => season(b.id)[ui.sort] - season(a.id)[ui.sort] || a.name.localeCompare(b.name));
  const rows = list.map(p => {
    const taken = own.get(p.id), se = season(p.id);
    const why = st === 'live' && !taken ? S.pickError(lg, idx, me(), p.id, level) : null;
    const cell = taken ? `<span class="pill">${esc(mgrName(taken))}</span>`
      : st !== 'live' ? ''
      : why ? `<span class="why" title="${esc(why)}">${esc(why.length > 18 ? why.slice(0, 17) + '…' : why)}</span>`
      : `<button class="btn gold sm" data-pick="${esc(p.id)}" ${mine && !ui.busy ? '' : 'disabled'}>Pick</button>`;
    return `<tr class="${taken ? 'gone' : ''}"><td style="width:30px"><button class="star ${watch.includes(p.id) ? 'on' : ''}" data-star="${esc(p.id)}" title="Watchlist">★</button></td>
      <td class="fill">${pcell(p.id, { photo: true, real: true })}</td><td class="hide-s">${spark(p.id)}</td>
      <td class="num hide-s">${fmt(se.avg)}</td><td class="num pts">${fmt(se.pts)}</td><td class="num" style="width:1%">${cell}</td></tr>`;
  }).join('') || '<tr><td colspan="6" class="empty">nichts gefunden</td></tr>';
  const teamOpts = '<option value="">Alle Teams</option>' + D.teams.teams.map(t => `<option value="${esc(t.code)}" ${ui.team === t.code ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
  const pool = card('Spieler', `<div class="card-b" style="display:flex;flex-direction:column;gap:10px">
      <div class="row" style="flex-wrap:wrap"><input id="q" placeholder="Spieler, Name, Team …" value="${esc(ui.q)}" style="flex:1;min-width:160px"><select id="teamf">${teamOpts}</select></div>
      <div class="row" style="flex-wrap:wrap;justify-content:space-between">
        <div class="chips">${['', ...(lg.roster.slots || [])].map(r => `<button class="chip ${ui.role === r ? 'on' : ''}" data-role="${r}">${r || 'Alle'}</button>`).join('')}</div>
        <div class="chips"><button class="chip ${ui.avail ? 'on' : ''}" id="tAvail">Nur frei</button><button class="chip ${ui.watch ? 'on' : ''}" id="tWatch">★ Watchlist</button></div></div></div>
    <table class="pool"><thead><tr><th></th><th>Spieler</th><th class="hide-s">Form</th>
      <th class="num hide-s"><a href="#" data-sort="avg" style="color:${ui.sort === 'avg' ? 'var(--text)' : 'inherit'}">Ø</a></th>
      <th class="num"><a href="#" data-sort="pts" style="color:${ui.sort === 'pts' ? 'var(--text)' : 'inherit'}">Pkt</a></th><th></th></tr></thead><tbody>${rows}</tbody></table>`,
    `${list.length} Spieler · Punkte aus ${esc(tourLabel())}`);

  let side = card('Dein Kader', rosterList(S.rosters(lg)[me()] || []), `${(S.rosters(lg)[me()] || []).length}/${S.rosterSize(lg)}`);
  side += card('Bester Verfügbarer', '<div class="best">' + (lg.roster.slots || []).map(r => {
    const p = D.players.players.filter(x => x.role === r && !own.has(x.id)).sort((a, b) => season(b.id).pts - season(a.id).pts)[0];
    return p ? `<div class="r"><span class="rl">${r}</span><span style="flex:1;min-width:0">${pcell(p.id, { photo: true })}</span><span class="pts">${fmt(season(p.id).pts)}</span></div>` : '';
  }).join('') + '</div>', 'pro Rolle');
  const wl = watch.filter(id => D.P.has(id));
  side += card('★ Watchlist', wl.length ? '<div class="best">' + wl.map((id, i) => `<div class="r" style="${own.has(id) ? 'opacity:.4' : ''}"><span class="rl" style="width:22px;color:var(--dim)">${i + 1}</span><span style="flex:1;min-width:0">${pcell(id, { photo: true })}</span>${own.has(id) ? `<span class="pill">${esc(mgrName(own.get(id)))}</span>` : '<span class="pill teal">frei</span>'}</div>`).join('') + '</div>'
    : '<div class="empty">Markier Spieler mit ★.</div>', timer.mode === 'auto' ? 'Reihenfolge = dein Auto-Pick' : '');
  const log = picks.slice().reverse().slice(0, 12).map((p, i) => `<div><span class="n">#${picks.length - i}</span><b>${esc(mgrName(p.manager))}</b><span class="dim">→</span>${pcell(p.player)}${p.by === 'auto' ? '<span class="pill">Auto</span>' : p.by === 'admin' ? '<span class="pill">Admin</span>' : ''}</div>`).join('');
  side += card('Verlauf', `<div class="log">${log || '<div class="dim">noch keine Picks</div>'}</div>`);
  if (st === 'lobby') side = card('Dabei', '<div class="best">' + (lg.managers || []).map(m => `<div class="r"><span class="userchip" style="padding:0;border:0;background:none"><span class="av">${esc(initials(m.name))}</span></span><b style="flex:1">${esc(m.name)}</b>${m.id === me() ? '<span class="pill gold">Du</span>' : ''}</div>`).join('') + '</div>', `${(lg.managers || []).length} Manager`) + side;

  h += `<div class="grid g-main"><div class="stack">${pool}</div><div class="stack">${side}</div></div>`;
  if (st !== 'lobby') h += `<div style="margin-top:18px">${card('Draft Board', board(), 'Snake: jede zweite Runde rückwärts')}</div>`;
  return h;
}
function rosterList(ids) {
  const lg = L(), used = new Set();
  let h = '<div class="best">';
  for (const s of lg.roster.slots || []) {
    const pid = ids.find(p => !used.has(p) && (D.P.get(p) || {}).role === s);
    if (pid) used.add(pid);
    h += `<div class="r"><span class="rl">${s}</span><span style="flex:1;min-width:0">${pid ? pcell(pid, { photo: true }) : '<span class="dim">offen</span>'}</span>${pid ? `<span class="pts">${fmt(season(pid).pts)}</span>` : ''}</div>`;
  }
  for (let i = 0; i < (lg.roster.bench || 0); i++) {
    const pid = ids.find(p => !used.has(p));
    if (pid) used.add(pid);
    h += `<div class="r"><span class="rl" style="color:var(--muted)">BANK</span><span style="flex:1;min-width:0">${pid ? pcell(pid, { photo: true }) : '<span class="dim">offen</span>'}</span>${pid ? `<span class="pts">${fmt(season(pid).pts)}</span>` : ''}</div>`;
  }
  return h + '</div>';
}
function board() {
  const lg = L(), order = lg.draft.order || [], picks = lg.draft.picks || [], n = order.length;
  if (!n) return '<div class="empty">—</div>';
  let h = `<div class="card-b"><div class="board" style="grid-template-columns:34px repeat(${n},minmax(130px,1fr))"><div></div>`;
  for (const id of order) h += `<div class="hd ${id === me() ? 'me' : ''}">${esc(mgrName(id))}</div>`;
  for (let r = 0; r < S.rosterSize(lg); r++) {
    h += `<div class="rd">${r + 1}</div>`;
    const cells = [];
    for (let i = 0; i < n; i++) cells[(lg.draft.snake && r % 2 === 1) ? n - 1 - i : i] = r * n + i;
    for (let c = 0; c < n; c++) {
      const no = cells[c], p = picks[no];
      if (p) {
        const pl = D.P.get(p.player) || {};
        h += `<a class="slotc" href="#/spieler/${esc(p.player)}" style="color:inherit">${pl.photo ? `<img class="ph" src="${esc(pl.photo)}" alt="" loading="lazy">` : ''}
          <div class="t"><b>${esc(pl.name || p.player)}</b><span>${logo(pl.team, 14)} ${esc(pl.role || '')} · #${no + 1}</span></div></a>`;
      } else {
        const now = no === picks.length && status() === 'live';
        h += `<div class="slotc ${now ? 'now' : 'empty'}"><div class="t"><b>${now ? 'am Zug' : ''}</b><span>#${no + 1}</span></div></div>`;
      }
    }
  }
  return h + '</div></div>';
}

// ── transfers (trades + free agents) ──────────────────────────────────────
const tx = { partner: '', give: [], get: [], faOut: '', faIn: '', faQ: '', busy: false };
function pendingForMe() {
  return ((L() && L().trades) || []).filter(t => t.status === 'proposed' && t.to === me()).length;
}
function viewTransfers() {
  const lg = L(), tr = S.transferRules(lg), win = S.transferWindow(lg, undefined, D.season);
  const d = iso => new Date(iso).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const ros = S.rosters(lg), mine = ros[me()] || [], own = S.ownership(lg);
  const done = status() === 'done';
  const statusLine = !done ? 'Transfers gibt es erst nach dem Draft.'
    : !tr.enabled && !tr.freeAgents ? 'In dieser Liga sind keine Transfers erlaubt.'
    : tr.mode === 'always' ? 'Transfers sind jederzeit möglich.'
    : win.open ? `Transferfenster <b>${esc(win.current.label || '')}</b> ist offen bis <b>${d(win.current.to)}</b>.`
    : win.next ? `Transferfenster ist zu — das nächste öffnet am <b>${d(win.next.from)}</b>${win.next.label ? ' (' + esc(win.next.label) + ')' : ''}.`
    : 'Transferfenster ist zu.';
  const open = done && (tr.mode === 'always' || win.open);
  let h = pageHead('Mein Team', 'Transfers') + `<div class="note">${statusLine}</div>`;

  // offers
  const trades = (lg.trades || []).filter(t => t.from === me() || t.to === me());
  const pl = ids => ids.map(id => pcell(id, { photo: true })).join('<br>');
  const offerRows = trades.filter(t => ['proposed', 'agreed'].includes(t.status)).map(t => {
    const incoming = t.to === me();
    const give = incoming ? t.get : t.give, get = incoming ? t.give : t.get;
    const actions = t.status === 'agreed' ? '<span class="pill gold">wartet auf Admin</span>'
      : incoming ? `<button class="btn gold sm" data-tx="accept" data-id="${esc(t.id)}" ${open ? '' : 'disabled'}>Annehmen</button> <button class="btn sm" data-tx="decline" data-id="${esc(t.id)}">Ablehnen</button>`
      : `<button class="btn sm" data-tx="cancel" data-id="${esc(t.id)}">Zurückziehen</button>`;
    return `<div style="padding:14px 16px;border-bottom:1px solid var(--line)">
      <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px"><div><b>${incoming ? 'von ' + esc(mgrName(t.from)) : 'an ' + esc(mgrName(t.to))}</b> <span class="dim" style="font-size:12px">${d(t.at)}</span></div><div style="white-space:nowrap">${actions}</div></div>
      <div class="grid g-2" style="gap:10px;margin-top:10px"><div><div class="eyebrow" style="margin-bottom:4px">Du gibst</div>${pl(give)}</div><div><div class="eyebrow" style="margin-bottom:4px">Du bekommst</div>${pl(get)}</div></div>
      ${tradeLine(give, get)}</div>`;
  }).join('');
  if (tr.enabled) h += card('Angebote', offerRows || '<div class="empty">Keine offenen Angebote.</div>');

  // new trade
  if (tr.enabled && done) {
    const others = (lg.managers || []).filter(m => m.id !== me());
    const theirs = tx.partner ? ros[tx.partner] || [] : [];
    const pick = (ids, key) => ids.map(id => `<label class="row" style="padding:7px 0;gap:10px;margin:0;color:var(--text);cursor:pointer;border-bottom:1px solid var(--line)">
        <input type="checkbox" data-txpick="${key}" value="${esc(id)}" style="width:auto" ${tx[key].includes(id) ? 'checked' : ''}><span style="flex:1;min-width:0">${pcell(id, { photo: true })}</span><span class="pts">${fmt(season(id).pts)}</span></label>`).join('');
    h += card('Neuer Trade', `<div class="card-b">
      <label>Mit wem?</label><select id="txPartner" style="width:100%"><option value="">— Manager wählen —</option>${others.map(m => `<option value="${esc(m.id)}" ${tx.partner === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
      ${tx.partner ? `<div class="grid g-2" style="margin-top:14px;gap:14px"><div><div class="eyebrow" style="margin-bottom:6px">Du gibst</div>${pick(mine, 'give')}</div>
        <div><div class="eyebrow" style="margin-bottom:6px">Du bekommst</div>${pick(theirs, 'get')}</div></div>
        <div class="row" style="margin-top:14px;flex-wrap:wrap"><button class="btn gold" data-tx="propose" ${open && tx.give.length && tx.get.length ? '' : 'disabled'}>Angebot schicken</button>
        <span class="muted" style="font-size:12px">${tr.equalCount ? 'Gleich viele Spieler auf beiden Seiten. ' : ''}${tr.rosterRules ? 'Jede Rolle muss danach besetzt bleiben. ' : ''}${tr.teamLimit ? `Max. ${L().roster.maxPerTeam} pro LEC-Team.` : ''}</span></div>` : ''}
    </div>` + (tx.partner ? tradeCompare(tx.give, tx.get) : ''));
  }

  // free agents
  if (tr.freeAgents && done) {
    const wk = S.weekKey(new Date().toISOString());
    const used = (lg.swaps || []).filter(x => x.manager === me() && (x.by === 'self' || x.by === 'waiver') && x.at && S.weekKey(x.at) === wk).length;
    const waiver = tr.faMode === 'waiver';
    const left = tr.perWeek > 0 ? Math.max(0, tr.perWeek - used) : null;
    const q = tx.faQ.toLowerCase();
    const free = D.players.players.filter(p => !own.has(p.id) && (!q || [p.name, p.realName, p.team, p.role].join(' ').toLowerCase().includes(q)))
      .sort((a, b) => season(b.id).pts - season(a.id).pts).slice(0, 25);
    h += card('Free Agents', `<div class="card-b">
      <label>Abgeben</label><select id="faOut" style="width:100%"><option value="">— eigenen Spieler wählen —</option>${mine.map(id => `<option value="${esc(id)}" ${tx.faOut === id ? 'selected' : ''}>${esc((D.P.get(id) || {}).name || id)} · ${esc((D.P.get(id) || {}).team || '')} ${esc((D.P.get(id) || {}).role || '')}</option>`).join('')}</select>
      <label>Holen</label><input id="faQ" placeholder="Freie Spieler suchen …" value="${esc(tx.faQ)}" style="width:100%"></div>
      <table class="pool"><tbody>${free.map(p => `<tr><td class="fill">${pcell(p.id, { photo: true, real: true })}</td><td class="num pts">${fmt(season(p.id).pts)}</td>
        <td class="num" style="width:1%"><button class="btn gold sm" data-tx="${waiver ? 'claim' : 'fa'}" data-id="${esc(p.id)}" ${open && tx.faOut && (waiver || left !== 0) ? '' : 'disabled'}>${waiver ? 'Anspruch' : 'Holen'}</button></td></tr>`).join('') || '<tr><td class="empty">kein freier Spieler gefunden</td></tr>'}</tbody></table>`,
      (waiver ? 'Waiver · ' : '') + (left === null ? 'unbegrenzt' : `noch ${left} diese Woche`));
    if (waiver) {
      const claims = (LIVE && LIVE.claims) || [];
      const next = LIVE && LIVE.nextWaiver;
      const order = S.waiverOrder(lg, D.stats, D.P, D.schedule);
      const wr = S.waiverRules(lg);
      h += card('Meine Waiver-Ansprüche', (claims.length ? '<div class="best">' + claims.map((c, i) => `<div class="r"><span class="rl" style="width:22px;color:var(--dim)">${i + 1}</span>
          <span style="flex:1;min-width:0">${pcell(c.in, { photo: true })} <span class="dim" style="font-size:12px">für ${esc(U.playerName(D, c.out))}${c.bid !== undefined ? ' · Gebot ' + c.bid : ''}</span></span>
          <button class="btn sm" data-tx="cmove" data-i="${i}" data-dir="-1" ${i ? '' : 'disabled'}>↑</button><button class="btn sm" data-tx="cmove" data-i="${i}" data-dir="1" ${i < claims.length - 1 ? '' : 'disabled'}>↓</button><button class="btn sm" data-tx="unclaim" data-i="${i}">✕</button></div>`).join('') + '</div>'
          : '<div class="empty">Keine Ansprüche. Wähl oben „Abgeben", dann bei einem freien Spieler „Anspruch".</div>')
        + `<div class="card-b muted" style="font-size:12px;border-top:1px solid var(--line);line-height:1.6">Nächster Waiver-Lauf: <b style="color:var(--text)">${next ? esc(dt(new Date(next).toISOString())) : '—'}</b>. Deine Liste wird von oben abgearbeitet; niemand sieht deine Ansprüche.<br>
          ${wr.order === 'faab' ? `FAAB: höchstes Gebot gewinnt. Dein Budget: <b style="color:var(--gold-hi)">${S.faabLeft(lg, me(), D.season)}</b> von ${(lg.faab || {}).budget || 100}.`
            : `Priorität (${wr.order === 'rolling' ? 'rotierend' : 'Tabellenletzter zuerst'}): ${order.map((id, i) => `<span style="color:${id === me() ? 'var(--gold-hi)' : 'inherit'}">${i + 1}. ${esc(mgrName(id))}</span>`).join(' · ')}`}</div>`,
        `${claims.length} offen`);
    }
  }

  // history (league-wide, newest first)
  const hist = [];
  for (const t of lg.trades || []) if (t.status === 'accepted') hist.push({ at: t.decidedAt || t.at, html: `<b>${esc(mgrName(t.from))}</b> ⇄ <b>${esc(mgrName(t.to))}</b>: ${t.give.map(id => esc(U.playerName(D, id))).join(', ')} ⇄ ${t.get.map(id => esc(U.playerName(D, id))).join(', ')}` });
  for (const x of lg.swaps || []) hist.push({ at: x.at || '', html: `<b>${esc(mgrName(x.manager))}</b>: ${esc(U.playerName(D, x.out))} → ${esc(U.playerName(D, x.in))} ${x.by === 'self' ? '<span class="pill">Free Agent</span>' : x.by === 'waiver' ? '<span class="pill">Waiver</span>' : '<span class="pill">Admin</span>'}` });
  hist.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  h += card('Alle Transfers der Liga', hist.length ? '<div class="log">' + hist.slice(0, 40).map(x => `<div><span class="n" style="width:70px">${x.at ? esc(day(x.at)) : '—'}</span><span>${x.html}</span></div>`).join('') + '</div>' : '<div class="empty">noch keine</div>');
  return h;
}
async function txAction(body, okText) {
  if (tx.busy) return;
  tx.busy = true;
  try {
    await api('/api/trade', { method: 'POST', body });
    toast(okText);
    if (body.action === 'propose') { tx.give = []; tx.get = []; }
    if (body.action === 'freeAgent') { tx.faOut = ''; }
  } catch (e) { toast(`<span style="color:#ffb1b3">${esc(e.message)}</span>`); }
  finally { tx.busy = false; await pollLive(true); }
}

// ── players & teams (public data; ownership only when logged in) ──────────
function viewPlayers() {
  const showOwner = loggedIn();
  let list = D.players.players.map(p => ({ p, s: season(p.id) }));
  if (ui.prole) list = list.filter(x => x.p.role === ui.prole);
  const key = { pts: x => x.s.pts, avg: x => x.s.avg, kda: x => (x.s.k + x.s.a) / Math.max(1, x.s.d), games: x => x.s.games }[ui.psort];
  list.sort((a, b) => key(b) - key(a) || a.p.name.localeCompare(b.p.name));
  const th = (k, l, cls) => `<th class="num ${cls || ''}"><a href="#" data-psort="${k}" style="color:${ui.psort === k ? 'var(--text)' : 'inherit'}">${l}</a></th>`;
  const rows = list.map((x, i) => {
    const s = x.s, o = showOwner && owner(x.p.id);
    return `<tr class="click" data-href="#/spieler/${esc(x.p.id)}"><td class="rank" style="width:36px;font-size:15px">${i + 1}</td>
      <td class="fill">${pcell(x.p.id, { photo: true, real: true })}</td>
      ${showOwner ? `<td class="hide-s">${o ? `<span class="pill gold">${esc(mgrName(o))}</span>` : '<span class="pill">frei</span>'}</td>` : ''}
      <td class="hide-s">${spark(x.p.id)}</td><td class="num hide-s">${s.games}</td><td class="num hide-s">${f1((s.k + s.a) / Math.max(1, s.d))}</td>
      <td class="num hide-s">${fmt(s.avg)}</td><td class="num pts">${fmt(s.pts)}</td></tr>`;
  }).join('');
  const chips = `<div class="chips">${['', 'TOP', 'JNG', 'MID', 'BOT', 'SUP'].map(r => `<button class="chip ${ui.prole === r ? 'on' : ''}" data-prole="${r}">${r || 'Alle'}</button>`).join('')}</div>`;
  return pageHead(esc(tourLabel()), 'Spieler', chips) + card('Alle Spieler', `<table><thead><tr><th>#</th><th>Spieler</th>${showOwner ? '<th class="hide-s">Manager</th>' : ''}<th class="hide-s">Form</th>
    ${th('games', 'Sp.', 'hide-s')}${th('kda', 'KDA', 'hide-s')}${th('avg', 'Ø', 'hide-s')}${th('pts', 'Punkte')}</tr></thead><tbody>${rows}</tbody></table>`, `${list.length} Spieler`);
}

function viewPlayer(id) {
  const p = D.P.get(id);
  if (!p) return card('Spieler', '<div class="empty">Spieler nicht gefunden.</div>');
  const s = season(id), g = Math.max(1, s.games), t = D.T.get(p.team), o = loggedIn() && owner(id), sc = scoring();
  const nm = nextMatch(p.team);
  const champs = {};
  for (const r of s.rows) { const c = champs[r.champ] || (champs[r.champ] = { n: 0, w: 0, pts: 0 }); c.n++; if (r.win) c.w++; c.pts += S.gamePoints(r, sc); }
  const cp = Object.entries(champs).sort((a, b) => b[1].n - a[1].n).slice(0, 8);
  const oppOf = {};
  for (const r of D.stats.games) if (r.team !== p.team) oppOf[r.game] = r.team;
  const recent = s.rows.slice(-15), max = Math.max(10, ...recent.map(r => S.gamePoints(r, sc)));
  const chart = recent.length ? `<div class="bars">${recent.map(r => { const v = S.gamePoints(r, sc);
    return `<div class="b"><b>${Math.round(v)}</b><i style="height:${Math.max(2, v / max * 92)}px;${r.win ? '' : 'background:linear-gradient(180deg,#ff8a8d,#c2464a)'}"></i><span>${esc((oppOf[r.game] || '').slice(0, 4))}</span></div>`; }).join('')}</div>` : '<div class="empty">keine Spiele</div>';
  let h = `<section class="card" style="margin-bottom:18px"><div class="phero">${t && t.logo ? `<img class="teamlogo" src="${esc(t.logo)}" alt="">` : ''}
      ${p.photo ? `<img class="photo" src="${esc(p.photo)}" alt="">` : ''}
      <div class="info"><div class="eyebrow">${esc(p.role)} · <a href="#/team/${esc(p.team)}" style="color:inherit">${esc(t ? t.name : p.team)}</a></div>
        <h1>${esc(p.name)}</h1><div class="muted" style="margin-top:4px">${esc(p.realName || '')}</div>
        <div class="row" style="margin-top:12px;flex-wrap:wrap">
          ${loggedIn() ? (o ? `<a class="pill gold" href="#/manager/${esc(o)}">Kader von ${esc(mgrName(o))}</a>` : '<span class="pill teal">frei</span>') : ''}
          ${nm ? `<span class="pill">Nächstes Spiel: ${esc(dt(nm.start))} vs ${esc(opp(nm, p.team))}</span>` : ''}
        </div></div></div>
    <div class="kpis">
      <div><div class="k">Punkte</div><div class="v" style="color:var(--gold-hi)">${fmt(s.pts)}</div></div>
      <div><div class="k">Ø / Spiel</div><div class="v">${fmt(s.avg)}</div></div>
      <div><div class="k">Spiele</div><div class="v">${s.games}</div></div>
      <div><div class="k">Bilanz</div><div class="v">${s.wins}–${s.games - s.wins}</div></div>
      <div><div class="k">Ø K/D/A</div><div class="v">${f1(s.k / g)}/${f1(s.d / g)}/${f1(s.a / g)}</div></div>
      <div><div class="k">Ø CS</div><div class="v">${Math.round(s.cs / g)}</div></div></div></section>`;
  const cpH = cp.length ? '<table><tbody>' + cp.map(([c, v]) => `<tr><td class="fill">${U.champIcon(D, c, 28)} <b>${esc((D.champs.names || {})[c] || c)}</b></td>
    <td class="num dim">${v.n}×</td><td class="num">${Math.round(v.w / v.n * 100)}%</td><td class="num pts">${fmt(v.pts / v.n)}</td></tr>`).join('') + '</tbody></table>' : '<div class="empty">—</div>';
  const log = s.rows.slice().reverse().map(r => `<tr><td class="dim" style="white-space:nowrap">${esc(day(r.ts))}</td>
    <td>${logo(oppOf[r.game], 20)} <span class="hide-s">${esc(oppOf[r.game] || '')}</span></td>
    <td>${U.champIcon(D, r.champ, 24)} <span class="hide-s">${esc((D.champs.names || {})[r.champ] || r.champ)}</span></td>
    <td class="num" style="white-space:nowrap">${r.k}/${r.d}/${r.a}</td><td class="num hide-s">${r.cs}</td>
    <td><span class="wl ${r.win ? 'w' : 'l'}">${r.win ? 'W' : 'L'}</span>${r.corrected ? ' <span class="pill" title="vom Admin korrigiert">korr.</span>' : ''}</td>
    <td class="num pts">${fmt(S.gamePoints(r, sc))}</td></tr>`).join('');
  h += `<div class="grid g-2" style="margin-bottom:18px">${card('Form', `<div class="card-b">${chart}</div>`, 'letzte 15 Spiele')}${card('Champions', cpH, 'Spiele · Winrate · Ø Pkt')}</div>`;
  return h + card('Alle Spiele', s.rows.length ? `<table class="tight"><thead><tr><th>Datum</th><th>Gegner</th><th>Champ</th><th class="num">K/D/A</th><th class="num hide-s">CS</th><th></th><th class="num">Pkt</th></tr></thead><tbody>${log}</tbody></table>` : '<div class="empty">keine Spiele</div>');
}

// ── LEC: schedule, table, playoffs, teams ─────────────────────────────────
const lecUi = { tab: 'plan', split: null, team: '', mine: false, tTeam: '', tKind: 'all',
  league: 'lec', oteam: '', sRole: '', sSort: 'kda' };

// ── Transfer ticker (data/transfers.json, from Leaguepedia) ──
const TICKER_DAYS = 21;
function myPlayerNames() {
  if (!loggedIn()) return new Set();
  return new Set((S.rosters(L())[me()] || []).map(id => ((D.P.get(id) || {}).name || '').toLowerCase()).filter(Boolean));
}
function transferText(i) {
  const who = `<b>${esc(i.player)}</b>${i.role ? ` <span class="dim">(${esc(i.role)})</span>` : ''}`;
  const lec = i.team ? `${logo(i.team, 16)} ${esc(i.team)}` : esc(i.teamName);
  if (i.kind === 'move') return `${who} wechselt ${i.fromTeam ? `${logo(i.fromTeam, 16)} ${esc(i.fromTeam)}` : esc(i.from)} → ${lec}`;
  if (i.kind === 'join') return `${who} kommt zu ${lec}${i.from ? ` <span class="dim">(von ${esc(i.from)})</span>` : ''}`;
  return `${who} verlässt ${lec}${i.to ? ` <span class="dim">→ ${esc(i.to)}</span>` : ''}`;
}
const tDate = d => { const [, m, dd] = d.split('-'); return `${dd}.${m}.`; };
const KIND_ICON = { join: '🟢', leave: '🔴', move: '🔁' };
function transferItem(i, mine) {
  const src = (i.src || [])[0];
  const sheep = (i.src || []).some(x => x.sheep);
  const hl = mine.has(i.player.toLowerCase());
  const inner = `<span class="tk-d">${tDate(i.date)}</span> ${KIND_ICON[i.kind] || ''} ${transferText(i)}${sheep ? ' <span class="tk-sheep" title="zuerst berichtet von Sheep Esports">🐑 Sheep Esports</span>' : ''}`;
  return src ? `<a class="tk-i${hl ? ' mine' : ''}" href="${esc(src.url)}" target="_blank" rel="noopener" title="Quelle: ${esc(src.label || src.domain)}">${inner}</a>`
    : `<span class="tk-i${hl ? ' mine' : ''}">${inner}</span>`;
}
function rumorText(r) {
  const who = `<b>${esc(r.player)}</b>${r.role ? ` <span class="dim">(${esc(r.role)})</span>` : ''}`;
  const team = (code, name) => code ? `${logo(code, 16)} ${esc(code)}` : esc(name || '?');
  if (r.stay) return `${who} bleibt bei ${team(r.toTeam, r.to)}`;
  return `${who} ${team(r.fromTeam, r.from)} → ${team(r.toTeam, r.to)}`;
}
const RUMOR_PILL = { rumor: ['Gerücht', 'rum'], confirmed: ['Bestätigt', 'conf'], disproven: ['Dementiert', 'dis'] };
function rumorTickerItem(r, mine) {
  const [lab, cls] = RUMOR_PILL[r.status] || RUMOR_PILL.rumor;
  const hl = mine.has(r.player.toLowerCase());
  const inner = `<span class="tk-d">${tDate(r.date)}</span> <span class="tk-pill ${cls}">${lab}</span> ${rumorText(r)}${r.sheep ? ' <span class="tk-sheep">🐑 Sheep Esports</span>' : r.site ? ` <span class="dim">· ${esc(r.site)}</span>` : ''}`;
  return r.url ? `<a class="tk-i${hl ? ' mine' : ''}" href="${esc(r.url)}" target="_blank" rel="noopener">${inner}</a>` : `<span class="tk-i${hl ? ' mine' : ''}">${inner}</span>`;
}
function transferTicker() {
  const all = (D.transfers && D.transfers.items) || [];
  const rums = ((D.transfers && D.transfers.rumors) || []).filter(r => r.status !== 'disproven');
  if (!all.length && !rums.length) return '';
  const mine = myPlayerNames();
  const cut = new Date(Date.now() - TICKER_DAYS * 864e5).toISOString().slice(0, 10);
  const mixed = [...all.map(i => ({ d: i.date, h: transferItem(i, mine) })), ...rums.map(r => ({ d: r.date, h: rumorTickerItem(r, mine) }))]
    .sort((a, b) => b.d.localeCompare(a.d));
  const recent = mixed.filter(x => x.d >= cut).slice(0, 30);
  const list = recent.length ? recent : mixed.slice(0, 10);
  const items = list.map(x => x.h).join('<span class="tk-sep">·</span>');
  // ~6 s per item; the delay keeps the position steady when the page re-renders
  const dur = Math.max(30, list.length * 6);
  const delay = -((Date.now() / 1000) % dur).toFixed(1);
  const ticker = `<div class="ticker" role="region" aria-label="Transfer-News">
    <button class="tk-lbl" id="tkAll">Transfers ›</button>
    <div class="tk-vp"><div class="tk-track" style="animation-duration:${dur}s;animation-delay:${delay}s">
      <div class="tk-run">${items}<span class="tk-sep">·</span></div><div class="tk-run" aria-hidden="true">${items}<span class="tk-sep">·</span></div>
    </div></div></div>`;
  return ticker;
}
const TZ = 'Europe/Berlin';
const dayHead = iso => new Date(iso).toLocaleDateString('de-DE', { timeZone: TZ, weekday: 'long', day: '2-digit', month: 'long' });
const hm = iso => new Date(iso).toLocaleTimeString('de-DE', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
function splitsOfSeason() { return (D.season.tournaments || []).map(t => t.slug).filter(sl => (D.schedule.events || []).some(e => e.tournament === sl) || D.standings.tournaments[sl]); }
function defaultSplit() {
  const up = upcomingEvents()[0];
  if (up && up.tournament) return up.tournament;
  const sp = splitsOfSeason();
  return sp[sp.length - 1] || null;
}
function myTeams() {
  if (!loggedIn()) return new Set();
  return new Set((S.rosters(L())[me()] || []).map(id => (D.P.get(id) || {}).team).filter(Boolean));
}
// The real-world transfer window: between seasons only. Before the season's
// first match (pre-season) or once every split is done. During the season the
// board of 2027 rumours is noise, so the tab and the ticker go away.
function offSeason() {
  const ts = D.season.tournaments || [];
  if (!ts.length) return true;
  const now = new Date().toISOString();
  const started = ts.some(t => (t.firstMatch || t.start || '9') <= now);
  return !started || ts.every(t => t.done);
}
function viewLec() {
  const other = lecUi.league !== 'lec';
  if (other) return leagueSwitch() + viewOtherLeague();
  const offs = offSeason();
  if (lecUi.tab === 'transfers' && !offs) lecUi.tab = 'plan';
  if (lecUi.tab === 'stats') lecUi.tab = 'plan';
  const split = lecUi.split || defaultSplit();
  const tabs = [['plan', 'Spielplan'], ['table', 'Tabelle'], ['bracket', 'Playoffs'], ['teams', 'Teams']]
    .concat(offs ? [['transfers', 'Transferfenster']] : []);
  const splits = splitsOfSeason();
  const head = leagueSwitch() + pageHead(esc(D.stats.season ? 'Saison ' + D.stats.season : 'LEC'), 'LEC',
    `<div class="chips">${tabs.map(([k, l]) => `<button class="chip ${lecUi.tab === k ? 'on' : ''}" data-lectab="${k}">${l}</button>`).join('')}</div>`);
  const splitChips = lecUi.tab === 'teams' || lecUi.tab === 'transfers' ? '' : `<div class="chips" style="margin-bottom:14px">${splits.map(sl => `<button class="chip ${sl === split ? 'on' : ''}" data-lecsplit="${esc(sl)}">${esc(splitLabel(sl))}</button>`).join('')}</div>`;
  let body = '';
  if (lecUi.tab === 'plan') body = lecPlan(split);
  else if (lecUi.tab === 'table') body = lecTable(split);
  else if (lecUi.tab === 'bracket') body = lecBracket(split);
  else if (lecUi.tab === 'transfers') body = lecTransfers();
  else body = teamsGrid();
  return head + (offs ? transferTicker() : '') + splitChips + body;
}

// ── Other leagues (LCK, LPL, LCS, past LEC seasons): to look at, not to play ──
// data/leagues/index.json lists them; each league's files are loaded the first
// time it is opened. They are drawn by the SAME views as the LEC (schedule,
// table, playoffs, teams), with D swapped for the league's data while drawing.
const LG = { index: null, loading: false, data: {}, stats: {} };
async function loadLeagueIndex() {
  if (LG.index || LG.loading) return;
  LG.loading = true;
  LG.index = (await U.getJson('data/leagues/index.json', true)) || { leagues: [] };
  LG.loading = false;
  if (path() === '/lec') render();
}
async function loadLeague(key) {
  if (LG.data[key] !== undefined) return;
  LG.data[key] = null;   // loading
  const e = (LG.index.leagues || []).find(x => x.league + '-' + x.season === key);
  const [d, st] = await Promise.all([U.getJson('data/leagues/' + e.file, true), U.getJson('data/leagues/' + e.stats, true)]);
  LG.data[key] = d || false;
  LG.stats[key] = (st && st.games) || [];
  if (path() === '/lec') render();
}
function leagueSwitch() {
  if (!LG.index) { loadLeagueIndex(); return ''; }
  // Only leagues whose NEW season is listed; the others wait for Riot's
  // schedule and are named once, so they read as coming, not missing.
  const all = LG.index.leagues || [];
  const entries = all.filter(e => !e.waiting && e.file);
  const waiting = all.filter(e => e.waiting).map(e => esc(e.name));
  const chip = (key, label) => `<button class="chip ${lecUi.league === key ? 'on' : ''}" data-league="${esc(key)}">${label}</button>`;
  const chips = entries.length ? `<div class="chips league-switch">${chip('lec', 'LEC')}${entries.map(e => chip(e.league + '-' + e.season, esc(e.name))).join('')}</div>` : '';
  const note = waiting.length && lecUi.league === 'lec'
    ? `<div class="note league-wait">${waiting.join(', ')}: Spielplan der neuen Saison noch nicht veröffentlicht — erscheint hier automatisch, sobald Riot ihn einträgt.</div>` : '';
  return chips + note;
}
// D-shaped object for one league, so the LEC views can draw it.
function leagueData(key) {
  const d = LG.data[key];
  const T = new Map((d.teams || []).map(t => [t.code, t])), P = new Map((d.players || []).map(x => [x.id, x]));
  return Object.assign({}, D, {
    schedule: { events: d.schedule || [] }, standings: { tournaments: d.standings || {} },
    teams: { teams: d.teams || [], league: d.league }, players: { players: d.players || [] },
    season: { tournaments: d.tournaments || [] }, stats: { games: LG.stats[key] || [], season: d.season },
    T, P,
  });
}
function withLeague(key, fn) {
  const saved = D;
  D = leagueData(key);
  try { return fn(); } finally { D = saved; }
}
function viewOtherLeague() {
  const key = lecUi.league;
  if (!LG.index) return card('Ligen', '<div class="empty">Lade …</div>');
  if (LG.data[key] === undefined) loadLeague(key);
  const d = LG.data[key];
  if (d === undefined || d === null) return card('Ligen', '<div class="empty">Lade …</div>');
  if (d === false) return card('Ligen', '<div class="empty">Diese Liga konnte nicht geladen werden.</div>');
  if (lecUi.tab === 'transfers') lecUi.tab = 'plan';
  return withLeague(key, () => {
    const name = (d.league && d.league.name) || key;
    const tabs = [['plan', 'Spielplan'], ['table', 'Tabelle'], ['bracket', 'Playoffs'], ['teams', 'Teams'], ['stats', 'Statistiken']];
    const idx = (LG.index.leagues || []).find(x => x.league + '-' + x.season === key) || {};
    const partial = idx.gamesTotal && idx.games < idx.gamesTotal
      ? `<div class="note">Statistiken: ${idx.games} von ${idx.gamesTotal} Spielen geladen, der Rest kommt mit den nächsten Updates.</div>` : '';
    const head = pageHead('Saison ' + esc(d.season) + ' · nur zum Anschauen', esc(name),
      `<div class="chips">${tabs.map(([k, l]) => `<button class="chip ${lecUi.tab === k ? 'on' : ''}" data-lectab="${k}">${l}</button>`).join('')}</div>`);
    if (lecUi.oteam) return head + otherTeam(lecUi.oteam);
    const split = lecUi.split && splitsOfSeason().includes(lecUi.split) ? lecUi.split : defaultSplit();
    const splitChips = lecUi.tab === 'teams' ? '' : `<div class="chips" style="margin-bottom:14px">${(lecUi.tab === 'stats' ? [['', 'Ganze Saison']] : [])
      .concat(splitsOfSeason().map(sl => [sl, splitLabel(sl)])).map(([sl, l]) => `<button class="chip ${(lecUi.tab === 'stats' ? (lecUi.split || '') === sl : sl === split) ? 'on' : ''}" data-lecsplit="${esc(sl)}">${esc(l)}</button>`).join('')}</div>`;
    let body;
    if (lecUi.tab === 'plan') body = lecPlan(split);
    else if (lecUi.tab === 'table') body = lecTable(split);
    else if (lecUi.tab === 'bracket') body = lecBracket(split);
    else if (lecUi.tab === 'stats') body = (partial || '') + leagueStats(lecUi.split || '');
    else body = teamsGrid();
    // Team links of the shared views point at the LEC team page; here they
    // open the league's own team view instead.
    return head + splitChips + body.replace(/href="#\/team\/([^"]+)"/g, 'href="#/lec" data-oteam="$1"')
      .replace(/data-href="#\/team\/([^"]+)"/g, 'data-oteam="$1"');
  });
}
// Per-player numbers for a league: games, wins, K/D/A, KDA, CS per minute,
// most played champions. From the same per-game rows the LEC uses.
function playerTotals(rows) {
  const by = new Map();
  for (const g of rows) {
    const k = g.player || g.ign;
    let r = by.get(k);
    if (!r) by.set(k, r = { id: g.player, ign: g.ign, team: g.team, role: g.role, games: 0, wins: 0, k: 0, d: 0, a: 0, cs: 0, sec: 0, champs: {} });
    r.games++; if (g.win) r.wins++;
    r.k += g.k; r.d += g.d; r.a += g.a; r.cs += g.cs; r.sec += g.dur || 0;
    r.champs[g.champ] = (r.champs[g.champ] || 0) + 1;
    r.team = g.team;   // latest team wins
  }
  for (const r of by.values()) {
    r.kda = (r.k + r.a) / Math.max(1, r.d);
    r.csm = r.sec ? r.cs / (r.sec / 60) : 0;
    r.wr = r.games ? r.wins / r.games : 0;
  }
  return [...by.values()];
}
function leagueStats(split) {
  const rows = (D.stats.games || []).filter(g => !split || g.tournament === split);
  if (!rows.length) return card('Statistiken', '<div class="empty">Noch keine Spiele.</div>');
  let list = playerTotals(rows).filter(r => !lecUi.sRole || r.role === lecUi.sRole).filter(r => r.games >= 3 || !split);
  const keyOf = { kda: r => r.kda, k: r => r.k / r.games, d: r => -r.d / r.games, a: r => r.a / r.games, csm: r => r.csm, wr: r => r.wr, games: r => r.games };
  list.sort((x, y) => (keyOf[lecUi.sSort] || keyOf.kda)(y) - (keyOf[lecUi.sSort] || keyOf.kda)(x));
  const name = r => { const pl = D.P.get(r.id); return pl ? pl.name : String(r.ign || '').replace(/^\S+\s/, ''); };
  const one = v => (Math.round(v * 10) / 10).toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const th = (k, l, cls = 'num') => `<th class="${cls} sortable ${lecUi.sSort === k ? 'on' : ''}" data-ssort="${k}">${l}</th>`;
  const roles = ['', 'TOP', 'JNG', 'MID', 'BOT', 'SUP'];
  const tools = `<div class="chips" style="margin-bottom:12px">${roles.map(r => `<button class="chip ${lecUi.sRole === r ? 'on' : ''}" data-srole="${r}">${r || 'Alle Rollen'}</button>`).join('')}</div>`;
  const body = list.slice(0, 120).map(r => {
    const top = Object.entries(r.champs).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c]) => U.champIcon(D, c, 20)).join('');
    return `<tr><td class="fill"><span class="row" style="gap:8px">${logo(r.team, 20)}<b>${esc(name(r))}</b><span class="dim small">${esc(r.role || '')}</span></span></td>
      <td class="num">${r.games}</td><td class="num hide-s">${Math.round(r.wr * 100)} %</td>
      <td class="num">${one(r.k / r.games)} / ${one(r.d / r.games)} / ${one(r.a / r.games)}</td>
      <td class="num pts">${one(r.kda)}</td><td class="num hide-s">${one(r.csm)}</td><td class="hide-s">${top}</td></tr>`;
  }).join('');
  return tools + card(split ? 'Statistiken · ' + esc(splitLabel(split)) : 'Statistiken · ganze Saison',
    `<div class="tscroll"><table><thead><tr><th>Spieler</th>${th('games', 'Spiele')}${th('wr', 'Siege', 'num hide-s')}<th class="num">K / D / A</th>${th('kda', 'KDA')}${th('csm', 'CS/Min', 'num hide-s')}<th class="hide-s">Champions</th></tr></thead><tbody>${body}</tbody></table></div>`,
    'Spalte antippen zum Sortieren · im Split ab 3 Spielen');
}
function otherTeam(code) {
  const t = D.T.get(code);
  if (!t) { lecUi.oteam = ''; return card('Team', '<div class="empty">Team nicht gefunden.</div>'); }
  const tot = new Map(playerTotals(D.stats.games || []).map(r => [r.id, r]));
  const one = v => (Math.round(v * 10) / 10).toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const ros = '<table><thead><tr><th>Spieler</th><th class="num">Spiele</th><th class="num">KDA</th></tr></thead><tbody>'
    + (D.players.players || []).filter(x => x.team === code).map(x => {
      const r = tot.get(x.id);
      return `<tr><td class="fill"><span class="row" style="gap:8px">${x.photo ? `<img class="ph" src="${esc(x.photo)}" alt="" width="28" height="28" loading="lazy">` : ''}<b>${esc(x.name)}</b><span class="dim small">${esc(x.role)}${x.realName ? ' · ' + esc(x.realName) : ''}</span></span></td>
        <td class="num">${r ? r.games : 0}</td><td class="num pts">${r ? one(r.kda) : '—'}</td></tr>`;
    }).join('') + '</tbody></table>';
  const ev = (D.schedule.events || []).filter(e => e.teams.some(x => x.code === code)).reverse();
  const res = ev.map(e => `<div class="row" style="padding:11px 16px;border-bottom:1px solid var(--line);justify-content:space-between;flex-wrap:wrap">
    ${matchLine(e, code)}<span class="dim" style="font-size:12px">${esc(splitLabel(e.tournament))} · ${esc(day(e.start))}</span></div>`).join('');
  const rec = teamRecord(code);
  return `<button class="btn sm" data-oteam="" style="margin-bottom:12px">‹ zurück</button>
    <section class="hero" style="display:flex;align-items:center;gap:24px"><img src="${esc(t.logo)}" alt="" style="width:96px;height:96px;object-fit:contain;position:relative;z-index:1">
      <div style="position:relative;z-index:1"><div class="eyebrow">${esc(t.code)} · ${esc((D.teams.league || {}).name || '')} ${esc(D.stats.season || '')}</div><h1>${esc(t.name)}</h1><div class="sub">Bilanz <b>${rec.w}–${rec.l}</b> in Serien</div></div></section>
    <div class="grid g-2">${card('Kader', ros)}${card('Spiele', res.replace(/href="#\/team\/([^"]+)"/g, 'href="#/lec" data-oteam="$1"') || '<div class="empty">—</div>')}</div>`;
}
// ── Transferfenster: roster board 2027 + feed of moves, rumours and posts ──
const ROLE_OF = { Top: 'TOP', Jungle: 'JNG', Mid: 'MID', Bot: 'BOT', Support: 'SUP' };
const lc = x => String(x || '').toLowerCase();
// Sheep's article URL carries its headline; put the names' capitals back.
function sheepHeadline(r) {
  const m = /\/articles\/([^/?#]+)/.exec(r.url || '');
  if (!m) return '';
  let t = decodeURIComponent(m[1]).replace(/-/g, ' ').trim();
  const names = [r.player, r.from, r.to, ...D.teams.teams.map(x => x.name), 'LEC', 'LCK', 'LPL', 'LTA', 'CBLOL', 'EMEA', 'ERL']
    .filter(Boolean).sort((a, b) => b.length - a.length);
  for (const n of names) t = t.replace(new RegExp('\\b' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'gi'), n);
  t = t.charAt(0).toUpperCase() + t.slice(1);
  return t.replace(/^Sources /, 'Sources: ');
}
function postBlock(url) {
  const p = ((D.transfers && D.transfers.posts) || {})[url];
  if (!p) return '';
  const text = esc(p.text).replace(/(@\w+|#\w+)/g, '<span class="tw-tag">$1</span>').replace(/\n/g, '<br>');
  return `<blockquote class="tw-post"><div class="tw-ph"><b>${esc(p.author)}</b> <span class="dim">@${esc(p.handle)}</span>${p.when ? `<span class="dim"> · ${esc(p.when)}</span>` : ''}</div>
    <div class="tw-pt">${text}</div>${p.media ? '<div class="dim tw-media">🖼 Bild/Video im Original</div>' : ''}
    <a class="tw-pl" href="${esc(url)}" target="_blank" rel="noopener">Auf X ansehen ↗</a></blockquote>`;
}
function teamBoard(code, T) {
  const t = D.T.get(code);
  const roster = (D.players.players || []).filter(p => p.team === code);
  const gone = new Set((T.items || []).filter(i => (i.kind === 'leave' && i.team === code) || (i.kind === 'move' && i.fromTeam === code)).map(i => lc(i.player)));
  const comeOff = (T.items || []).filter(i => (i.kind === 'join' || i.kind === 'move') && i.team === code && !i.staff);
  const rums = (T.rumors || []).filter(r => r.status !== 'disproven');
  const rumOut = new Map(rums.filter(r => r.fromTeam === code && !r.stay).map(r => [lc(r.player), r]));
  const rumStay = new Set(rums.filter(r => r.stay && r.toTeam === code).map(r => lc(r.player)));
  // One chip per player: several outlets report the same move; the
  // confirmed one wins, else the Sheep one, else the newest.
  const rank = r => (r.status === 'confirmed' ? 2 : 0) + (r.sheep ? 1 : 0);
  const inBy = new Map();
  for (const r of rums) {
    if (r.toTeam !== code || r.stay || comeOff.some(i => lc(i.player) === lc(r.player))) continue;
    const had = inBy.get(lc(r.player));
    if (!had || rank(r) > rank(had)) inBy.set(lc(r.player), r);
  }
  const rumIn = [...inBy.values()];
  // a contract only counts for the team it is with
  const k = Object.fromEntries(Object.entries(T.contracts || {}).filter(([, c]) => c.team === code));
  const rows = ['TOP', 'JNG', 'MID', 'BOT', 'SUP'].map(role => {
    const cur = roster.filter(p => p.role === role).map(p => {
      const n = lc(p.name);
      const st = gone.has(n) ? 'gone' : rumOut.has(n) ? 'out' : (rumStay.has(n) || k[p.name]) ? 'stay' : '';
      const tip = gone.has(n) ? 'offiziell weg' : rumOut.has(n) ? `Gerücht: geht zu ${rumOut.get(n).to}`
        : rumStay.has(n) ? 'bleibt (Bericht)' : k[p.name] ? `Vertrag bis ${k[p.name].end.slice(0, 7)}` : '';
      return `<span class="tb-p ${st}" title="${esc(tip)}">${esc(p.name)}</span>`;
    }).join('');
    const inc = [
      ...comeOff.filter(i => ROLE_OF[i.role] === role).map(i => `<span class="tb-p in" title="offiziell">＋ ${esc(i.player)}</span>`),
      ...rumIn.filter(r => ROLE_OF[r.role] === role).map(r => `<span class="tb-p rum${r.status === 'confirmed' ? ' conf' : ''}" title="${esc((r.status === 'confirmed' ? 'bestätigt' : 'Gerücht') + (r.site ? ' · ' + r.site : ''))}">${r.sheep ? '🐑 ' : '? '}${esc(r.player)}</span>`),
    ].join('');
    return `<div class="tb-row"><span class="tb-role">${role}</span><span class="tb-cur">${cur || '<span class="dim">—</span>'}</span>${inc ? `<span class="tb-arrow">→</span><span class="tb-in">${inc}</span>` : ''}</div>`;
  }).join('');
  const staff = [...rumIn, ...(T.items || []).filter(i => i.team === code && i.staff)].filter(x => !ROLE_OF[x.role]).length;
  return `<div class="tb-card"><button class="tb-h" data-trteam="${esc(code)}">${logo(code, 26)} <b>${esc(t ? t.name : code)}</b></button>${rows}
    ${staff ? `<div class="dim small tb-staff">+ ${staff} Trainer-/Staff-Meldung${staff > 1 ? 'en' : ''}</div>` : ''}</div>`;
}
function feedCard(x, mine) {
  const hl = mine.has(lc(x.player)) ? ' mine' : '';
  if (x.t === 'move') {
    const i = x.i, src = (i.src || [])[0];
    const pill = { join: ['Neu', 'in'], leave: ['Abgang', 'out'], move: ['Wechsel', 'mv'] }[i.kind] || ['', ''];
    return `<article class="tw-card${hl}"><div class="tw-h"><span class="tk-d">${tDate(i.date)}</span> <span class="tk-pill ${pill[1]}">${pill[0]} · offiziell</span></div>
      <div class="tw-m">${KIND_ICON[i.kind] || ''} ${transferText(i)}</div>
      ${src ? (postBlock(src.url) || `<a class="tw-pl" href="${esc(src.url)}" target="_blank" rel="noopener">Quelle: ${esc(src.label || src.domain)} ↗</a>`) : ''}</article>`;
  }
  const r = x.r;
  const [lab, cls] = RUMOR_PILL[r.status] || RUMOR_PILL.rumor;
  const head = r.sheep ? sheepHeadline(r) : '';
  return `<article class="tw-card rumor ${cls}${hl}"><div class="tw-h"><span class="tk-d">${tDate(r.date)}</span> <span class="tk-pill ${cls}">${lab}</span>
      ${r.sheep ? '<span class="tk-sheep">🐑 Sheep Esports</span>' : r.site ? `<span class="dim small">${esc(r.site)}</span>` : ''}</div>
    <div class="tw-m">${rumorText(r)}</div>
    ${head ? `<a class="tw-sheep" href="${esc(r.url)}" target="_blank" rel="noopener"><span class="tw-sq">„${esc(head)}“</span>${r.authors ? `<span class="dim small">von ${esc(r.authors)}</span>` : ''}<span class="tw-pl">Artikel bei Sheep Esports ↗</span></a>`
      : r.url ? (postBlock(r.url) || `<a class="tw-pl" href="${esc(r.url)}" target="_blank" rel="noopener">Quelle${r.authors ? ': ' + esc(r.authors) : ''} ↗</a>`) : ''}</article>`;
}
function lecTransfers() {
  const T = D.transfers || {};
  const items = (T.items || []).map(i => ({ t: 'move', date: i.date, player: i.player, teams: [i.team, i.fromTeam].filter(Boolean), i }));
  const rums = (T.rumors || []).map(r => ({ t: 'rumor', date: r.date, player: r.player, teams: [r.fromTeam, r.toTeam].filter(Boolean), r }));
  if (!items.length && !rums.length) return card('Transferfenster', '<div class="empty">Noch keine Transfer-Daten. Sie kommen mit dem nächsten Stats-Update.</div>');
  const mine = myPlayerNames();
  const team = lecUi.tTeam, kind = lecUi.tKind;
  let feed = [...items, ...rums];
  if (team) feed = feed.filter(x => x.teams.includes(team));
  if (kind === 'official') feed = feed.filter(x => x.t === 'move');
  if (kind === 'rumor') feed = feed.filter(x => x.t === 'rumor');
  if (kind === 'sheep') feed = feed.filter(x => x.t === 'rumor' && x.r.sheep);
  if (kind === 'mine') feed = feed.filter(x => mine.has(lc(x.player)));
  feed.sort((a, b) => b.date.localeCompare(a.date) || (a.t === 'rumor') - (b.t === 'rumor'));
  const nRum = (T.rumors || []).filter(r => r.status !== 'disproven').length, nSheep = (T.rumors || []).filter(r => r.sheep).length;
  const when = T.updated ? new Date(T.updated).toLocaleString('de-DE', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  const stats = `<div class="tw-stats"><div><b>${(T.items || []).length}</b><span>offizielle Wechsel</span></div><div><b>${nRum}</b><span>Gerüchte</span></div><div><b>${nSheep}</b><span>von 🐑 Sheep Esports</span></div></div>`;
  const kinds = [['all', 'Alles'], ['official', 'Offiziell'], ['rumor', 'Gerüchte'], ['sheep', '🐑 Sheep']].concat(loggedIn() ? [['mine', 'Meine Spieler']] : []);
  const tools = `<div class="row" style="flex-wrap:wrap;gap:10px;margin:14px 0">
    <select id="trTeam"><option value="">Alle Teams</option>${D.teams.teams.map(t => `<option value="${esc(t.code)}" ${team === t.code ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
    <div class="chips">${kinds.map(([k, l]) => `<button class="chip ${kind === k ? 'on' : ''}" data-trkind="${k}">${l}</button>`).join('')}</div></div>`;
  const codes = team ? [team] : D.teams.teams.map(t => t.code);
  const legend = `<div class="tb-legend dim small"><span class="tb-p gone">weg</span> offiziell weg · <span class="tb-p out">geht</span> Gerücht: geht · <span class="tb-p in">＋ neu</span> offiziell da · <span class="tb-p rum">🐑 Gerücht</span> soll kommen · <span class="tb-p stay">bleibt</span> Vertrag/Bericht</div>`;
  const board = card('Kaderbrett 2027', legend + `<div class="tb-grid${team ? ' one' : ''}">${codes.map(c => teamBoard(c, T)).join('')}</div>`,
    team ? '<a href="#" data-trteam="">alle Teams</a>' : 'Team antippen zum Filtern');
  const list = feed.length ? feed.slice(0, 80).map(x => feedCard(x, mine)).join('') : '<div class="empty">Nichts zu diesem Filter.</div>';
  return stats + tools + board + '<div style="height:14px"></div>'
    + card('Meldungen', `<div class="tw-feed">${list}</div>`, `<a href="${esc(T.sourceUrl || 'https://lol.fandom.com/wiki/Portal:Transfers')}" target="_blank" rel="noopener">Leaguepedia</a>${when ? ' · ' + esc(when) : ''}`);
}

function lecPlan(split) {
  const mine = myTeams();
  const evs = (D.schedule.events || []).filter(e => e.tournament === split
    && (!lecUi.team || e.teams.some(t => t.code === lecUi.team))
    && (!lecUi.mine || e.teams.some(t => mine.has(t.code))));
  const next = upcomingEvents().find(e => evs.includes(e));
  const tools = `<div class="row" style="flex-wrap:wrap;gap:10px;margin-bottom:14px">
    <select id="lecTeam"><option value="">Alle Teams</option>${D.teams.teams.map(t => `<option value="${esc(t.code)}" ${lecUi.team === t.code ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
    ${loggedIn() && lecUi.league === 'lec' ? `<button class="chip ${lecUi.mine ? 'on' : ''}" id="lecMine">Nur Spiele meiner Spieler</button>` : ''}
    ${next ? '<a class="btn sm" href="#lec-next" id="lecJump">Zum nächsten Spiel</a>' : ''}
    ${lecUi.league === 'lec' ? '<button class="btn sm" id="lecIcs">📅 In Kalender exportieren</button>' : ''}</div>`;
  if (!evs.length) return tools + card('Spielplan', '<div class="empty">Keine Spiele — der Spielplan erscheint, sobald Riot ihn veröffentlicht.</div>');
  // group: block -> day
  const blocks = [];
  for (const e of evs) {
    const k = e.block || '—';
    let b = blocks.find(x => x.k === k); if (!b) blocks.push(b = { k, days: [] });
    const dk = new Date(e.start).toLocaleDateString('de-DE', { timeZone: TZ });
    let d = b.days.find(x => x.dk === dk); if (!d) b.days.push(d = { dk, iso: e.start, evs: [] });
    d.evs.push(e);
  }
  const line = e => {
    const [a, b] = e.teams, done = e.state === 'completed';
    const hl = mine.has(a.code) || mine.has(b.code);
    const win = c => done && (e.teams.find(t => t.code === c) || {}).outcome === 'win';
    return `<div class="row" ${e === next ? 'id="lec-next"' : ''} style="padding:10px 16px;border-bottom:1px solid var(--line);gap:10px;${e === next ? 'background:var(--teal-soft);' : hl ? 'background:var(--gold-soft);' : ''}">
      <span class="dim" style="width:46px;font-variant-numeric:tabular-nums">${hm(e.start)}</span>
      <a href="#/team/${esc(a.code)}" class="row" style="flex:1;justify-content:flex-end;gap:8px;min-width:0;color:inherit;${done && !win(a.code) ? 'opacity:.55' : ''}"><b style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.code)}</b>${logo(a.code, 24)}</a>
      <span style="min-width:56px;text-align:center" class="num">${done ? `<b>${a.wins ?? 0}:${b.wins ?? 0}</b>` : e.state === 'inProgress' ? '<span class="pill live">LIVE</span>' : `<span class="dim">Bo${e.bestOf}</span>`}</span>
      <a href="#/team/${esc(b.code)}" class="row" style="flex:1;gap:8px;min-width:0;color:inherit;${done && !win(b.code) ? 'opacity:.55' : ''}">${logo(b.code, 24)}<b style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(b.code)}</b></a></div>`;
  };
  return tools + blocks.map(b => card(esc(weekName(b.k)), b.days.map(d => `<div class="eyebrow" style="padding:10px 16px 4px;color:var(--muted)">${esc(dayHead(d.iso))}</div>${d.evs.map(line).join('')}`).join(''),
    `${b.days.reduce((n, d) => n + d.evs.length, 0)} Spiele`)).join('<div style="height:14px"></div>');
}
function lecTable(split) {
  const sd = D.standings.tournaments[split];
  const sec = sd && sd.stages[0] && sd.stages[0].sections[0];
  if (!sec || !sec.rankings.length) return card('Tabelle', '<div class="empty">Noch keine Tabelle für diesen Split.</div>');
  const mine = myTeams();
  // game record from our stats (series W-L comes from the official table)
  const games = {};
  for (const g of D.stats.games) {
    if (g.tournament !== split) continue;
    const r = games[g.team] || (games[g.team] = { ids: new Set(), w: new Set() });
    r.ids.add(g.game); if (g.win) r.w.add(g.game);
  }
  const rows = sec.rankings.flatMap(r => r.teams.map(t => ({ ord: r.ordinal, ...t }))).map(t => {
    const team = D.T.get(t.code) || {}, gr = games[t.code];
    return `<tr class="click ${mine.has(t.code) ? 'me' : ''}" data-href="#/team/${esc(t.code)}">
      <td class="rank r${t.ord}">${t.ord}</td><td class="fill">${logo(t.code, 24)} <b>${esc(team.name || t.code)}</b></td>
      <td class="num pts">${t.w}–${t.l}</td><td class="num hide-s dim">${gr ? `${gr.w.size}–${gr.ids.size - gr.w.size}` : '—'}</td></tr>`;
  }).join('');
  return card(`Tabelle · ${esc(splitLabel(split))}`, `<table><thead><tr><th>#</th><th>Team</th><th class="num">Serien</th><th class="num hide-s">Spiele</th></tr></thead><tbody>${rows}</tbody></table>`,
    mine.size ? 'gold = Teams deiner Spieler' : 'offizielle Reihenfolge inkl. Tiebreaks');
}
function lecBracket(split) {
  const sd = D.standings.tournaments[split];
  const stage = sd && sd.stages.find(st => /playoff/i.test(st.name)) || (sd && sd.stages[1]);
  const ms = stage && stage.sections[0] && stage.sections[0].matches;
  if (!ms || !ms.length) return card('Playoffs', '<div class="empty">Noch keine Playoffs für diesen Split.</div>');
  // lolesports gives no links between LEC playoff matches, so the bracket is
  // rebuilt from the teams: whoever already lost a playoff match (or came from
  // a lower-bracket match, e.g. a team seeded straight into it) plays in the
  // lower bracket, a match's round is 1 + the round of its teams' previous
  // match in the same bracket, and the last match is the final.
  const when = new Map((D.schedule.events || []).map(e => [e.match, e]));
  const at = m => (when.get(m.id) || {}).start || '';
  const ordered = ms.map((m, i) => [m, i]).sort((x, y) => at(x[0]).localeCompare(at(y[0])) || x[1] - y[1]).map(x => x[0]);
  const known = m => m.teams.length === 2 && m.teams.every(t => t.code && t.code !== 'TBD');
  const final = ordered.length > 1 ? ordered[ordered.length - 1] : null;
  const last = new Map(), lost = new Set(), secs = { upper: [], lower: [], final: [], open: [] };
  for (const m of ordered) {
    const sec = m === final ? 'final' : !known(m) ? 'open' : m.teams.some(t => lost.has(t.code) || (last.get(t.code) || {}).sec === 'lower') ? 'lower' : 'upper';
    let dep = 0;
    if (sec === 'upper' || sec === 'lower') for (const t of m.teams) { const l = last.get(t.code); if (l && l.sec === sec) dep = Math.max(dep, l.dep + 1); }
    (secs[sec][dep] = secs[sec][dep] || []).push(m);
    for (const t of m.teams) { last.set(t.code, { sec, dep }); if (t.outcome === 'loss') lost.add(t.code); }
  }
  const mine = myTeams();
  const box = m => {
    const ev = when.get(m.id);
    return `<div class="card" style="margin-bottom:10px;min-width:180px">${m.teams.map(t => `<div class="row" style="padding:7px 10px;gap:8px;border-bottom:1px solid var(--line);${t.outcome === 'loss' ? 'opacity:.5;' : ''}${mine.has(t.code) ? 'background:var(--gold-soft);' : ''}">
        ${t.code && t.code !== 'TBD' ? logo(t.code, 20) : ''}<b style="flex:1">${esc(t.code || 'TBD')}</b><b class="num">${t.wins ?? ''}</b></div>`).join('')}
      <div class="dim" style="font-size:11px;padding:5px 10px">${ev ? esc(weekName(ev.block)) + ' · ' + esc(new Date(ev.start).toLocaleDateString('de-DE', { timeZone: TZ, day: '2-digit', month: '2-digit' })) : ''}</div></div>`;
  };
  const champ = final && final.teams.find(t => t.outcome === 'win');
  const lane = (cols, name, lastName) => {
    cols = cols.filter(Boolean);
    if (!cols.length) return '';
    const label = i => lastName && cols.length > 1 && i === cols.length - 1 ? lastName : name + (cols.length > 1 ? ' · Runde ' + (i + 1) : '');
    return `<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;margin-bottom:8px"><div class="row" style="align-items:flex-start;gap:16px;min-width:max-content;padding-bottom:6px">
      ${cols.map((c, i) => `<div><div class="eyebrow" style="margin-bottom:8px">${esc(label(i))}</div>${c.map(box).join('')}</div>`).join('')}</div></div>`;
  };
  const double = secs.lower.length > 0;
  return (champ ? `<div class="note" style="display:flex;align-items:center;gap:12px">🏆 ${logo(champ.code, 28)} <b>${esc((D.T.get(champ.code) || {}).name || champ.code)}</b> gewinnt ${esc(splitLabel(split))}</div>` : '')
    + lane(secs.upper, double ? 'Upper Bracket' : 'Playoffs', double && 'Upper-Finale') + lane(secs.lower, 'Lower Bracket', 'Lower-Finale')
    + lane(secs.open, 'Noch offen') + lane(secs.final, 'Finale');
}
// .ics with every upcoming match (optionally only my teams), German time
function exportIcs() {
  const mine = myTeams();
  const evs = upcomingEvents().filter(e => !lecUi.team || e.teams.some(t => t.code === lecUi.team)).filter(e => !lecUi.mine || e.teams.some(t => mine.has(t.code)));
  if (!evs.length) return toast('Keine anstehenden Spiele zum Exportieren.');
  const f = iso => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//LEC Fantasy//DE', 'CALSCALE:GREGORIAN'];
  for (const e of evs) {
    const [a, b] = e.teams, end = new Date(Date.parse(e.start) + (e.bestOf > 1 ? e.bestOf * 45 : 60) * 60000).toISOString();
    lines.push('BEGIN:VEVENT', `UID:${e.match}@lecfantasy`, `DTSTAMP:${f(new Date().toISOString())}`, `DTSTART:${f(e.start)}`, `DTEND:${f(end)}`,
      `SUMMARY:LEC: ${a.code} vs ${b.code} (Bo${e.bestOf})`, `DESCRIPTION:${weekName(e.block)} · ${splitLabel(e.tournament)}`, 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  const url = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/calendar' }));
  const a = document.createElement('a'); a.href = url; a.download = 'lec-spielplan.ics'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(`${evs.length} Spiele exportiert.`);
}

function teamsGrid() {
  return '<div class="grid g-teams">' + D.teams.teams.map(t => {
    const rec = teamRecord(t.code), nm = nextMatch(t.code);
    return `<a class="card tcard" href="#/team/${esc(t.code)}"><div class="top"><img src="${esc(t.logo)}" alt=""><div style="min-width:0"><div class="eyebrow" style="font-size:12px">${esc(t.code)}</div><h3>${esc(t.name)}</h3></div></div>
      <div class="foot">${avatars(D.players.players.filter(p => p.team === t.code).map(p => p.id), 7)}<span class="num"><b>${rec.w}–${rec.l}</b></span></div>
      ${nm ? `<div class="foot" style="font-size:12px;color:var(--muted)">Nächstes: ${esc(dt(nm.start))} vs ${esc(opp(nm, t.code))}</div>` : ''}</a>`;
  }).join('') + '</div>';
}

function viewTeams() {
  return pageHead(esc(tourLabel()), 'Teams') + '<div class="grid g-teams">' + D.teams.teams.map(t => {
    const rec = teamRecord(t.code), nm = nextMatch(t.code);
    return `<a class="card tcard" href="#/team/${esc(t.code)}"><div class="top"><img src="${esc(t.logo)}" alt=""><div style="min-width:0"><div class="eyebrow" style="font-size:12px">${esc(t.code)}</div><h3>${esc(t.name)}</h3></div></div>
      <div class="foot">${avatars(D.players.players.filter(p => p.team === t.code).map(p => p.id), 7)}<span class="num"><b>${rec.w}–${rec.l}</b></span></div>
      ${nm ? `<div class="foot" style="font-size:12px;color:var(--muted)">Nächstes: ${esc(dt(nm.start))} vs ${esc(opp(nm, t.code))}</div>` : ''}</a>`;
  }).join('') + '</div>';
}
function viewTeam(code) {
  const t = D.T.get(code);
  if (!t) return card('Team', '<div class="empty">Team nicht gefunden.</div>');
  const rec = teamRecord(code), showOwner = loggedIn();
  const ros = '<table><tbody>' + D.players.players.filter(p => p.team === code).map(p => {
    const o = showOwner && owner(p.id);
    return `<tr class="click" data-href="#/spieler/${esc(p.id)}"><td class="fill">${pcell(p.id, { photo: true, real: true })}</td>
      ${showOwner ? `<td class="hide-s">${o ? `<span class="pill gold">${esc(mgrName(o))}</span>` : '<span class="pill">frei</span>'}</td>` : ''}<td class="num pts">${fmt(season(p.id).pts)}</td></tr>`;
  }).join('') + '</tbody></table>';
  const ev = (D.schedule.events || []).filter(e => e.teams.some(x => x.code === code)).reverse();
  const res = ev.map(e => `<div class="row" style="padding:11px 16px;border-bottom:1px solid var(--line);justify-content:space-between;flex-wrap:wrap">
    ${matchLine(e, code)}<span class="dim" style="font-size:12px">${esc(blockLabel(S.blockKey(e)))} · ${esc(day(e.start))}</span></div>`).join('');
  return `<section class="hero" style="display:flex;align-items:center;gap:24px"><img src="${esc(t.logo)}" alt="" style="width:96px;height:96px;object-fit:contain;position:relative;z-index:1">
      <div style="position:relative;z-index:1"><div class="eyebrow">${esc(t.code)} · ${esc(tourLabel())}</div><h1>${esc(t.name)}</h1><div class="sub">Bilanz <b>${rec.w}–${rec.l}</b> in Serien</div></div></section>
    <div class="grid g-2">${card('Kader', ros)}${card('Spiele', res || '<div class="empty">—</div>')}</div>`;
}

function viewRules() {
  const lg = L(), s = lg.scoring;
  const rows = [['Kill', s.kill], ['Tod', s.death], ['Assist', s.assist], ['CS', `${String(s.cs10).replace('.', ',')} (= ${Math.round(s.cs10 * 100)} pro 100)`], ['Sieg', s.win]]
    .concat(s.bonus && s.bonus.enabled ? [[`Bonus: ${s.bonus.threshold}+ Kills oder Assists`, s.bonus.points]] : [])
    .map(([k, v]) => `<tr><td>${k}</td><td class="num pts">${typeof v === 'number' ? (v > 0 ? '+' : '') + String(v).replace('.', ',') : v}</td></tr>`).join('');
  const t = lg.draft.timer || {};
  return pageHead('So funktioniert\'s', 'Regeln') + `<div class="grid g-2">
    ${card('Punkte pro Spiel', `<table><tbody>${rows}</tbody></table>`)}
    ${card('Kader', `<div class="card-b muted" style="line-height:1.7"><b style="color:var(--text)">${S.rosterSize(lg)} Spieler</b> pro Manager: je einer auf ${esc((lg.roster.slots || []).join(', '))} plus ${lg.roster.bench || 0} Bank.<br>
      Höchstens <b style="color:var(--text)">${lg.roster.maxPerTeam} Spieler</b> vom selben LEC-Team. Alle gedrafteten Spieler zählen — auch die Bank.<br>
      Gibt es für dich keinen regelkonformen Pick mehr, lockert sich für diesen einen Pick das Team-Limit — der Draft bleibt nie hängen.</div>`)}
    ${card('Draft', `<div class="card-b muted" style="line-height:1.7"><b style="color:var(--text)">Snake Draft:</b> Runde 1 in fester Reihenfolge, Runde 2 rückwärts, und so weiter.<br>
      ${t.mode === 'auto' ? `Pick-Timer: <b style="color:var(--text)">${t.seconds} s</b>, danach Auto-Pick — erst aus deiner ★ Watchlist, sonst der beste Verfügbare.<br>` : t.mode === 'soft' ? `Pick-Timer: ${t.seconds} s (nur Anzeige).<br>` : ''}
      Nach dem letzten Pick sperrt der Draft automatisch.</div>`)}
    ${card('Tabelle', `<div class="card-b muted" style="line-height:1.7"><b style="color:var(--text)">Punkte:</b> Summe aller Punkte deiner Spieler.<br>
      <b style="color:var(--text)">Head-to-Head:</b> jede LEC-Woche spielst du gegen einen anderen Manager — mehr Punkte in der Woche gewinnt.<br>
      Wechsel und Trades zählen ab ihrem Datum; vorherige Punkte bleiben beim alten Manager.</div>`)}
    ${card('Transfers', (() => { const tr = S.transferRules(lg), w = S.transferWindow(lg, undefined, D.season);
      return `<div class="card-b muted" style="line-height:1.7">${tr.enabled ? '<b style="color:var(--text)">Trades:</b> zwei Manager einigen sich, fertig' + (tr.adminApproval ? ' (plus Freigabe durch den Admin)' : '') + '.<br>' : 'Keine Trades.<br>'}
        ${tr.freeAgents ? `<b style="color:var(--text)">Free Agents:</b> ungedraftete Spieler gegen eigene tauschen${tr.perWeek ? `, ${tr.perWeek}× pro Woche` : ''}${tr.faMode === 'waiver' ? ` — über <b style="color:var(--text)">Waiver</b>: Ansprüche werden ${S.waiverRules(lg).days.map(d => ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'][d - 1]).join('/')} um ${esc(S.waiverRules(lg).time)} Uhr entschieden, ${S.waiverRules(lg).order === 'rolling' ? 'rotierende Priorität' : 'Tabellenletzter zuerst'}` : ', wer zuerst kommt'}.<br>` : ''}
        ${tr.mode === 'always' ? 'Jederzeit möglich.' : `Nur in Transferfenstern${w.open ? ' — gerade offen.' : w.next ? ' — nächstes ab ' + new Date(w.next.from).toLocaleDateString('de-DE') + '.' : '.'}`}
        ${tr.rosterRules ? '<br>Nach jedem Transfer muss jede Rolle besetzt bleiben.' : ''}${tr.teamLimit ? ` Max. ${lg.roster.maxPerTeam} Spieler pro LEC-Team.` : ''} Punkte zählen ab dem Transfer.</div>`; })())}
    ${card('Daten', `<div class="card-b muted" style="line-height:1.7">Stats kommen von der offiziellen lolesports-API, automatisch <b style="color:var(--text)">2× täglich</b>.
      Sieger pro Spiel werden aus den offiziellen Serienergebnissen abgeleitet. Passwort vergessen? Dem Admin Bescheid geben.</div>`)}
  </div>`;
}

// ── live ──────────────────────────────────────────────────────────────────
const live = { data: null, at: 0, err: null, busy: false };
async function gw(op, params) {
  const r = await fetch(GW + op + '?' + new URLSearchParams(Object.assign({ hl: 'de-DE' }, params)), { headers: { 'x-api-key': GW_KEY } });
  if (!r.ok) throw new Error('lolesports ' + r.status);
  return (await r.json()).data;
}
function stamp(ms) {
  const d = new Date(ms); d.setMilliseconds(0); d.setSeconds(d.getSeconds() - d.getSeconds() % 10);
  return d.toISOString().replace('.000Z', 'Z');
}
async function feedJson(url) {
  const r = await fetch(url).catch(() => null);
  if (!r || !r.ok) return null;          // 400 = "that time is not available yet"
  const t = await r.text();
  try { return t ? JSON.parse(t) : null; } catch (e) { return null; }
}
// The live feed lags behind the broadcast by a few minutes - measured
// 2026-10-02 on a running match: startingTime 30-180 s back answered HTTP 400,
// 300 s back worked and returned every frame up to the newest one. And a
// request WITHOUT startingTime returns the first frames of the game (0 gold,
// 0 kills) - useless for live. So: walk back until the feed answers, take the
// last frame, and remember the lag that worked for the next refresh.
const feedLag = {};
async function gameFrame(gameId, atIso) {
  if (atIso) {
    const w = await feedJson(`${FEED}window/${gameId}?startingTime=${atIso}`);
    return w && w.frames && w.frames.length ? { meta: w.gameMetadata, frame: w.frames[w.frames.length - 1] } : null;
  }
  const ladder = [60, 120, 180, 240, 300, 420, 600, 900];
  const start = Math.max(0, ladder.indexOf(feedLag[gameId] || 60) - 1);
  for (const back of ladder.slice(start)) {
    const w = await feedJson(`${FEED}window/${gameId}?startingTime=${stamp(Date.now() - back * 1000)}`);
    if (w && w.frames && w.frames.length) {
      feedLag[gameId] = back;
      const frame = w.frames[w.frames.length - 1];
      return { meta: w.gameMetadata, frame, lagMin: Math.max(0, Math.round((Date.now() - new Date(frame.rfc460Timestamp).getTime()) / 60000)) };
    }
  }
  return null;
}
// all games in progress (LEC only unless ?all=1); ?game=<id>&at=<iso> replays one
// LEC, plus the league of a running special event (worlds, msi, first_stand)
function liveLeagues() {
  const slug = loggedIn() && EV() ? EV().currentEventSlug() : null;
  const info = slug ? EV().evInfo(slug) : null;
  // The LEC scores; the others are on the Live page to watch along (no
  // points - their players belong to nobody). The Live badge stays LEC-only.
  return ['lec', 'lck', 'lpl', 'lcs', 'lcp', 'cblol-brazil'].concat(info ? [info.league] : []);
}
async function loadLive(params) {
  const out = [];
  if (params.game) {
    const g = await gameFrame(params.game, params.at);
    if (g) out.push({ league: 'Replay', block: '', game: g, number: 1, teams: D.teams.teams });
    return out;
  }
  const evs = ((await gw('getLive')).schedule.events || []).filter(e => e.state === 'inProgress' && e.type === 'match' && (params.all || (e.league && liveLeagues().includes(e.league.slug))));
  // LEC first, then the rest in the order above
  const order = liveLeagues();
  evs.sort((a, b) => order.indexOf((a.league || {}).slug) - order.indexOf((b.league || {}).slug));
  for (const e of evs) {
    const det = (await gw('getEventDetails', { id: e.match ? e.match.id : e.id })).event;
    const games = ((det.match || {}).games || []).filter(x => x.state === 'inProgress');
    for (const gm of games) {
      const g = await gameFrame(gm.id);
      if (g) out.push({ league: e.league ? e.league.name : '', block: e.blockName || '', game: g, number: gm.number, teams: (det.match || {}).teams || [] });
    }
  }
  return out;
}
function refreshLive(force) {
  if (live.busy || (!force && Date.now() - live.at < 15000)) return;
  live.busy = true;
  const params = Object.fromEntries(new URLSearchParams((location.hash.split('?')[1]) || ''));
  loadLive(params).then(d => { live.data = d; live.err = null; }).catch(e => { live.err = e.message; live.data = live.data || []; })
    .finally(() => { live.busy = false; live.at = Date.now(); if (path() === '/live') render(); });
}
function viewLive() {
  if (!live.data && !live.err) { refreshLive(true); return pageHead('Live', 'Live') + card('Live', '<div class="empty">lade Live-Daten …</div>'); }
  const own = loggedIn() ? S.ownership(L()) : new Map();
  const sc = scoring();
  const lag = Math.max(0, ...(live.data || []).map(x => x.game.lagMin || 0));
  let h = pageHead('<span class="live-dot"></span>&nbsp; Live-Punkte', 'Live', `<span class="dim" style="font-size:12px">alle 20 s · Stand vor ${lag || '<1'} min (die Live-Daten hängen dem Stream etwas hinterher)</span>`);
  if (live.err) h += `<div class="msg err">Live-Daten nicht ladbar: ${esc(live.err)}</div>`;
  if (!live.data || !live.data.length) return h + card('Gerade läuft nichts', `<div class="empty">Gerade kein Spiel live (LEC, LCK, LPL, LCS, LCP, CBLOL).${upcomingEvents()[0] ? ' Nächstes: ' + esc(dt(upcomingEvents()[0].start)) : ''}</div>`) + seasonFeed();
  const byMgr = {};
  let games = '';
  for (const lg of live.data) {
    const { meta, frame } = lg.game;
    const teamSide = side => {
      const md = meta[side + 'TeamMetadata'], fr = frame[side + 'Team'];
      const team = (lg.teams || []).find(t => t.id === md.esportsTeamId);
      const pm = Object.fromEntries(md.participantMetadata.map(x => [x.participantId, x]));
      const rows = fr.participants.map(p => {
        const m = pm[p.participantId] || {}, pid = m.esportsPlayerId;
        const pts = S.gamePoints({ k: p.kills, d: p.deaths, a: p.assists, cs: p.creepScore, win: false }, sc);
        const o = own.get(pid);
        if (o) byMgr[o] = (byMgr[o] || 0) + pts;
        return `<tr class="${o && o === me() ? 'me' : ''}"><td class="fill">${D.P.has(pid) ? pcell(pid, { photo: true }) : `<b>${esc(m.summonerName || '?')}</b>`}</td>
          <td>${U.champIcon(D, m.championId, 24)}</td><td class="num" style="white-space:nowrap">${p.kills}/${p.deaths}/${p.assists}</td>
          <td class="num hide-s">${p.creepScore}</td>${loggedIn() ? `<td class="hide-s">${o ? `<span class="pill gold">${esc(mgrName(o))}</span>` : ''}</td>` : ''}<td class="num pts">${fmt(pts)}</td></tr>`;
      }).join('');
      // teams of other leagues are not in the LEC data: the feed's own logo
      const tlogo = team && (team.code && D.T.has(team.code) ? logo(team.code, 24) + ' '
        : team.image ? `<img class="tlogo" src="${esc(team.image)}" alt="" width="24" height="24" loading="lazy"> ` : '');
      const name = team ? `${tlogo}${esc(team.name || team.code)}` : (side === 'blue' ? 'Blaue Seite' : 'Rote Seite');
      return card(name, `<table class="tight"><tbody>${rows}</tbody></table>`, `${fr.totalKills} K · ${(fr.totalGold / 1000).toFixed(1).replace('.', ',')}k · ${fr.towers} T · ${fr.barons} B`);
    };
    games += `<div class="eyebrow" style="margin:6px 0 10px">${esc(lg.league)} ${esc(lg.block)} · Spiel ${lg.number} · ${frame.gameState === 'finished' ? 'beendet' : 'läuft'}</div>
      <div class="grid g-2" style="margin-bottom:18px">${teamSide('blue')}${teamSide('red')}</div>`;
  }
  if (loggedIn() && Object.keys(byMgr).length) {
    const rows = Object.entries(byMgr).sort((a, b) => b[1] - a[1]).map(([m, p]) => `<tr class="${m === me() ? 'me' : ''}"><td class="fill"><b>${esc(mgrName(m))}</b></td><td class="num pts">+${fmt(p)}</td></tr>`).join('');
    h += `<div style="margin-bottom:18px">${card('Live-Punkte der Manager', `<table><tbody>${rows}</tbody></table>`, 'ohne Siegpunkte — die kommen nach Spielende')}</div>`;
  }
  return h + games;
}
async function checkLiveBadge() {
  try {
    liveNow = ((await gw('getLive')).schedule.events || []).filter(e => e.state === 'inProgress' && e.league && e.league.slug === 'lec');
    chrome();
  } catch (e) {}
}

// ── push ──────────────────────────────────────────────────────────────────
function pushCard() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return /iPhone|iPad/.test(navigator.userAgent)
      ? '<div class="note">📲 Für Benachrichtigungen auf dem iPhone: <b>Teilen → Zum Home-Bildschirm</b>, dann die App von dort öffnen.</div>' : '';
  }
  const on = store.get('lf.push', false);
  return `<div class="note" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap"><span>🔔</span>
    <div style="flex:1;min-width:200px">${on ? 'Benachrichtigungen sind an.' : 'Benachrichtigungen aufs Handy — auch wenn die Seite zu ist.'} <span class="dim">Draft (du bist dran, Start), Trade-Angebote, Waiver-Ergebnisse, Pick'em (offen, 24 h vor Schluss), Ansagen vom Admin.</span></div>
    ${on ? '<button class="btn sm" id="pushTest">Test senden</button><button class="btn sm" id="pushOff">Aus</button>' : '<button class="btn gold sm" id="pushOn">Aktivieren</button>'}</div>`;
}
async function enablePush() {
  const reg = await navigator.serviceWorker.register('sw.js');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Benachrichtigungen wurden nicht erlaubt.');
  const { key } = await api('/api/push/key');
  if (!key) throw new Error('Push ist auf dem Server noch nicht eingerichtet.');
  const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((key.length + 3) % 4)), c => c.charCodeAt(0));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
  await api('/api/push', { method: 'POST', body: { subscription: sub.toJSON() } });
  store.set('lf.push', true);
}
async function disablePush() {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && await reg.pushManager.getSubscription();
  if (sub) { await api('/api/push', { method: 'DELETE', body: { endpoint: sub.endpoint } }).catch(() => {}); await sub.unsubscribe(); }
  store.set('lf.push', false);
}

// ── routing & chrome ──────────────────────────────────────────────────────
const PRIVATE = /^\/(mein-team|draft|manager\/.+|regeln|transfers|pickem|chat|rueckblick|ruhmeshalle|event\/.+)$/;
const ICONS = {
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
  draft: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  players: '<circle cx="9" cy="8" r="3.5"/><path d="M2 20c0-3.5 3-5.5 7-5.5s7 2 7 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M22 20c0-3-2-5-5-5.5"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
  book: '<path d="M4 4h7a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H4zM20 4h-5"/><path d="M14 7a3 3 0 0 1 3-3h3v14h-4a2 2 0 0 0-2 2"/>',
  trophy: '<path d="M7 4h10v4a5 5 0 0 1-10 0z"/><path d="M7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4M12 13v4M8 20h8M9 17h6"/>',
  live: '<circle cx="12" cy="12" r="3"/><path d="M6.3 6.3a8 8 0 0 0 0 11.4M17.7 6.3a8 8 0 0 1 0 11.4"/>',
};
const icon = n => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">${ICONS[n]}</svg>`;
function path() { return ((location.hash || '#/').replace(/^#/, '').split('?')[0]) || '/'; }
function nav() {
  const liveDot = liveNow.length ? '<span class="live-dot"></span>' : '';
  if (!loggedIn()) return [['#/', 'Saison', 'home', /^\/?$/], ['#/live', 'Live' + liveDot, 'live', /^\/live/], ['#/lec', 'Ligen', 'shield', /^\/(lec|team)/], ['#/spieler', 'Spieler', 'players', /^\/spieler/]];
  const draftDone = status() === 'done';
  if (adminOnly()) return [['#/', 'Übersicht', 'home', /^\/(|chat|rueckblick|ruhmeshalle|draft)$/],
    ...evNav(), ['#/pickem', 'Pick\'em', evNav().length ? '' : 'book', /^\/pickem/],
    ['#/live', 'Live' + liveDot, draftDone ? 'live' : '', /^\/live/], ['#/spieler', 'Spieler', 'players', /^\/spieler/], ['#/lec', 'Ligen', 'shield', /^\/(lec|team)/]];
  // Pick'em is always there (tips happen before the split, often before the
  // draft). The phone tab bar holds 6: until the draft is done, Live is only in
  // the desktop nav (no team yet, so nothing personal to watch live).
  const dot = '<span class="live-dot" style="background:var(--gold);animation:none"></span>';
  return [['#/', 'Übersicht' + (chatUnread() ? dot : ''), 'home', /^\/(|chat|rueckblick|ruhmeshalle|draft)$/], ['#/mein-team', 'Mein Team' + (pendingForMe() ? dot : ''), 'user', /^\/(mein-team|manager\/.+|transfers)$/],
    ...evNav(), ['#/pickem', 'Pick\'em' + (pickemOpenNow() ? dot : ''), evNav().length ? '' : 'book', /^\/pickem/],
    ['#/live', 'Live' + liveDot, draftDone ? 'live' : '', /^\/live/], ['#/spieler', 'Spieler', 'players', /^\/spieler/], ['#/lec', 'Ligen', 'shield', /^\/(lec|team)/]];
}
function evNav() {
  const slug = EV() && L() ? EV().currentEventSlug() : null;
  return slug ? [['#/event/' + slug, esc(EV().evShort(slug)), 'trophy', new RegExp('^/event/')]] : [];
}
// a pick'em is open for tips right now
function pickemOpenNow() {
  const now = new Date().toISOString();
  return Object.entries(L().pickems || {}).some(([split, pe]) => pe && !pe.revealed && (S.pickemLock(L(), D.schedule, split) || '9') > now);
}
function chrome() {
  if (!D) return;
  const p = path(), items = nav();
  $('nav').innerHTML = items.map(([h, l, , re]) => `<a href="${h}" class="${re.test(p) ? 'on' : ''}">${l}</a>`).join('');
  $('tabbar').innerHTML = items.filter(n => n[2]).slice(0, 6).map(([h, l, ic, re]) => `<a href="${h}" class="${re.test(p) ? 'on' : ''}">${icon(ic)}${l}</a>`).join('');
  $('user').innerHTML = adminOnly()
    ? `<a class="userchip" href="#/admin" title="Als Admin angemeldet"><span class="av" style="background:var(--gold);color:#111">A</span><span class="hide-s">Admin</span></a>`
    : loggedIn()
    ? `<a class="userchip" href="#/mein-team"><span class="av">${esc(initials(LIVE.me.name))}</span><span class="hide-s">${esc(LIVE.me.name)}</span></a>`
    : (p === '/' ? '' : `<a class="btn sm" href="#/">Einloggen</a>`);
  if (D.teams.league && D.teams.league.logo) { $('brandlogo').src = D.teams.league.logo; $('brandlogo').hidden = false; }
  $('footmeta').innerHTML = D.stats.updated ? `Daten: lolesports · Stand ${esc(new Date(D.stats.updated * 1000).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }))}${loggedIn() ? ' · <a href="#/chat">Chat</a> · <a href="#/rueckblick">Rückblick</a> · <a href="#/ruhmeshalle">Ruhmeshalle</a> · <a href="#/regeln">Regeln</a>' : ''} · <a href="#/admin">Admin</a>` : '';
  const mine = loggedIn() && status() === 'live' && S.currentPicker(L()) === me();
  const draftLive = loggedIn() && L() && status() === 'live' && p !== '/draft';
  $('turnbar').className = 'turnbar' + (mine || draftLive ? ' on' : '');
  $('turnbar').innerHTML = mine ? (p === '/draft' ? 'Du bist dran — wähle deinen Spieler' : 'Du bist dran! <a href="#/draft">Jetzt picken →</a>')
    : draftLive ? '<span class="live-dot"></span> Der Draft läuft. <a href="#/draft">Zum Draft →</a>' : '';
  const title = { '/event': 'Event', '/chat': 'Chat', '/rueckblick': 'Rückblick', '/ruhmeshalle': 'Ruhmeshalle', '/': loggedIn() ? 'Übersicht' : 'Saison', '/draft': 'Draft', '/spieler': 'Spieler', '/teams': 'Teams', '/regeln': 'Regeln', '/mein-team': 'Mein Team', '/live': 'Live', '/admin': 'Admin', '/transfers': 'Transfers', '/pickem': 'Pick\'em', '/lec': 'Ligen' }[p] || '';
  document.title = (mine ? '▶ Du bist dran · ' : '') + 'LEC Fantasy' + (title ? ' — ' + title : '');
  if (mine && !wasMyTurn) yourTurn();
  wasMyTurn = !!mine;
}

let adminLoading = false;
function viewAdminNote() {
  return pageHead('Admin', 'Kein eigenes Team') + card('Als Admin angemeldet', `<div class="card-b">
    <p style="margin-top:0">Der Admin-Account hat kein Team — du siehst die Liga hier nur zum Zuschauen.
    Für dein eigenes Team, deine Pick'em-Tipps und Transfers meldest du dich mit deinem <b>Spieler-Account</b> an.</p>
    <div class="row" style="gap:10px;flex-wrap:wrap"><a class="btn gold" href="#/admin">Zum Admin-Bereich</a>
    <button class="btn" id="adminToPlayer">Admin abmelden &amp; als Spieler einloggen</button></div></div>`);
}

// ── preview wiring (admin only) ───────────────────────────────────────────
window.__pvSwitch = id => {
  if (!window.LECPreview) return;
  window.LECPreview.on(id, REAL_L(), window.__pvPlayers || null);
  render();
};
window.__pvStop = () => {
  if (!window.LECPreview) return;
  window.LECPreview.off();
  render();
};
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && window.LECPreview && window.LECPreview.isOn()) window.__pvStop();
});

function render() {
  if (!D) return;
  const p = path();
  const typing = document.activeElement && document.activeElement.id;
  const caret = typing && document.activeElement.selectionStart;
  if (p === '/admin') { chrome(); if (window.LECAdmin) window.LECAdmin.render($('view'), { D, WORKER, U, S }); return; }
  if (window.LECAdmin) window.LECAdmin.leave();
  if (EV()) EV().eventRouteHook(p);
  let m, html;
  if ((m = p.match(/^\/join\/([\w-]+)$/))) html = viewJoin(m[1]);
  else if (session && !LIVE) html = liveErr
    ? card('Verbindung', `<div class="empty">Server gerade nicht erreichbar (${esc(liveErr)}). Du bist weiter eingeloggt. <a href="#" onclick="location.reload();return false">Neu laden</a></div>`)
    : '<div class="empty">lädt …</div>';
  else if (asAdmin() && !loggedIn() && !liveErr) { html = '<div class="empty">lädt …</div>'; if (!adminLoading) { adminLoading = true; pollAdmin().finally(() => { adminLoading = false; }); } }
  else if (adminOnly() && /^\/(mein-team|transfers)$/.test(p)) html = viewAdminNote();
  else if (PRIVATE.test(p) && !loggedIn()) html = viewLanding();
  else if (p === '/' || p === '/login') html = loggedIn() ? viewHome() : viewLanding();
  else if (p === '/draft') html = viewDraft();
  else if (p === '/mein-team') html = viewMine();
  else if (p === '/transfers') html = viewTransfers();
  else if (p === '/pickem') html = viewPickem();
  else if ((m = p.match(/^\/event\/([\w-]+)$/)) && EV()) html = EV().viewEvent(m[1]);
  else if (p === '/chat') html = viewChat();
  else if (p === '/rueckblick') html = viewRecap();
  else if (p === '/ruhmeshalle') html = viewHall();
  else if (p === '/spieler') html = viewPlayers();
  else if (p === '/teams') { lecUi.tab = 'teams'; html = viewLec(); }
  else if (p === '/lec') html = viewLec();
  else if (p === '/regeln') html = viewRules();
  else if (p === '/live') html = viewLive();
  else if ((m = p.match(/^\/spieler\/([\w-]+)$/))) html = viewPlayer(m[1]);
  else if ((m = p.match(/^\/team\/([\w-]+)$/))) html = viewTeam(m[1]);
  else if ((m = p.match(/^\/manager\/([\w-]+)$/))) html = viewManager(m[1], m[1] === me());
  else html = card('Nicht gefunden', '<div class="empty"><a href="#/">Zur Startseite</a></div>');
  if (loggedIn() && L().testMode && L().testMode.on) html = `<div class="note" style="border-color:var(--gold);display:flex;gap:10px;align-items:center"><span style="font-size:18px">🧪</span><div><b>Testmodus</b> — ${(L().testMode.bots || []).length} Bots spielen mit. Am Ende setzt der Admin alles zurück.</div></div>` + html;
  $('view').innerHTML = html;
  chrome();
  bind();
  if ((m = p.match(/^\/join\/([\w-]+)$/))) bindJoin(m[1]);
  if (routeKey !== p) { routeKey = p; window.scrollTo(0, 0); }
  if (typing && $(typing)) { const el = $(typing); el.focus(); try { el.setSelectionRange(caret, caret); } catch (e) {} }
  tick();
}

function bind() {
  document.querySelectorAll('[data-href]').forEach(el => el.onclick = e => { if (!e.target.closest('a,button')) location.hash = el.dataset.href; });
  document.querySelectorAll('a.plink').forEach(a => a.onclick = e => { e.preventDefault(); location.hash = '#/spieler/' + a.dataset.pid; });
  bindLogin();
  if (EV()) EV().bindEvent();
  const on = (id, ev, fn) => { const el = $(id); if (el) el[ev] = fn; };
  on('q', 'oninput', e => { ui.q = e.target.value; render(); });
  on('teamf', 'onchange', e => { ui.team = e.target.value; render(); });
  on('tAvail', 'onclick', () => { ui.avail = !ui.avail; render(); });
  on('tWatch', 'onclick', () => { ui.watch = !ui.watch; render(); });
  on('logout', 'onclick', () => logout());
  on('recapWeek', 'onchange', e => { recapKey = e.target.value; render(); });
  on('chatText', 'oninput', e => { chatDraft = e.target.value; });
  on('chatText', 'onkeydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); chatDraft = e.target.value; sendChat(); } });
  on('chatSend', 'onclick', () => { const t = $('chatText'); if (t) chatDraft = t.value; sendChat(); });
  on('chatMute', 'onclick', async () => { try { const r = await api('/api/chat/mute', { method: 'POST', body: { mute: !CHAT.muted } }); CHAT.muted = r.muted; render(); } catch (e) { toast(esc(e.message)); } });
  document.querySelectorAll('[data-chatdel]').forEach(a => a.onclick = async e => { e.preventDefault(); if (!confirm('Nachricht löschen?')) return; try { await chatCall('DELETE', { id: a.dataset.chatdel }); await loadChat(); } catch (er) { toast(esc(er.message)); } });
  const box = $('chatBox'); if (box) box.scrollTop = box.scrollHeight;
  on('adminToPlayer', 'onclick', () => { try { localStorage.removeItem('lf.admin'); } catch (e) {} LIVE = null; CHAT = null; PK = null; if (D) D.league = null; liveSig = ''; location.hash = '#/'; render(); });
  on('pushOn', 'onclick', async () => { unlockAudio(); try { await enablePush(); toast('Benachrichtigungen an ✓'); } catch (e) { toast(`<span style="color:#ffb1b3">${esc(e.message)}</span>`); } render(); });
  on('pushOff', 'onclick', async () => { await disablePush(); render(); });
  on('pushTest', 'onclick', async () => { try { const r = await api('/api/push/test', { method: 'POST' }); toast(r.sent ? 'Test gesendet ✓' : 'Kein Gerät erreicht — bitte neu aktivieren.'); } catch (e) { toast(esc(e.message)); } });
  document.querySelectorAll('[data-role]').forEach(b => b.onclick = () => { ui.role = b.dataset.role; render(); });
  document.querySelectorAll('[data-prole]').forEach(b => b.onclick = () => { ui.prole = b.dataset.prole; render(); });
  document.querySelectorAll('[data-table]').forEach(b => b.onclick = () => { ui.table = b.dataset.table; render(); });
  document.querySelectorAll('[data-sort]').forEach(b => b.onclick = e => { e.preventDefault(); ui.sort = b.dataset.sort; render(); });
  document.querySelectorAll('[data-psort]').forEach(b => b.onclick = e => { e.preventDefault(); e.stopPropagation(); ui.psort = b.dataset.psort; render(); });
  document.querySelectorAll('[data-star]').forEach(b => b.onclick = () => {
    const id = b.dataset.star;
    watch = watch.includes(id) ? watch.filter(x => x !== id) : watch.concat(id);
    store.set('lf.watch', watch);
    syncQueue();
    render();
  });
  document.querySelectorAll('[data-pick]').forEach(b => b.onclick = () => doPick(b.dataset.pick));
  on('txPartner', 'onchange', e => { tx.partner = e.target.value; tx.get = []; render(); });
  document.querySelectorAll('[data-lu]').forEach(r => r.onchange = () => { lu.starters[r.dataset.lu] = r.value;
    const chosen = Object.values(lu.starters); if (!chosen.includes(lu.captain)) lu.captain = chosen[0]; if (!chosen.includes(lu.vice) || lu.vice === lu.captain) lu.vice = chosen.find(x => x !== lu.captain); render(); });
  on('luCap', 'onchange', e => { lu.captain = e.target.value; });
  on('luVice', 'onchange', e => { lu.vice = e.target.value; });
  on('luSave', 'onclick', () => saveLineup());
  document.querySelectorAll('[data-pk]').forEach(el => el.onchange = () => { (pkForm[el.dataset.pk] = pkForm[el.dataset.pk] || {})[el.dataset.q] = el.value; });
  document.querySelectorAll('[data-pksave]').forEach(b => b.onclick = () => savePickem(b.dataset.pksave));
  document.querySelectorAll('[data-lectab]').forEach(b => b.onclick = () => { lecUi.tab = b.dataset.lectab; lecUi.oteam = ''; if (path() !== '/lec') location.hash = '#/lec'; else render(); });
  document.querySelectorAll('[data-lecsplit]').forEach(b => b.onclick = () => { lecUi.split = b.dataset.lecsplit; render(); });
  document.querySelectorAll('[data-league]').forEach(b => b.onclick = () => {
    lecUi.league = b.dataset.league; lecUi.split = null; lecUi.team = ''; lecUi.mine = false; lecUi.oteam = '';
    if (lecUi.tab === 'transfers' || (lecUi.league === 'lec' && lecUi.tab === 'stats')) lecUi.tab = 'plan';
    render(); scrollTo(0, 0);
  });
  document.querySelectorAll('[data-oteam]').forEach(b => b.onclick = ev => { ev.preventDefault(); lecUi.oteam = b.dataset.oteam; render(); scrollTo(0, 0); });
  document.querySelectorAll('[data-srole]').forEach(b => b.onclick = () => { lecUi.sRole = b.dataset.srole; render(); });
  document.querySelectorAll('[data-ssort]').forEach(b => b.onclick = () => { lecUi.sSort = b.dataset.ssort; render(); });
  on('lecTeam', 'onchange', e => { lecUi.team = e.target.value; render(); });
  on('lecMine', 'onclick', () => { lecUi.mine = !lecUi.mine; render(); });
  on('lecIcs', 'onclick', () => exportIcs());
  on('tkAll', 'onclick', () => { lecUi.tab = 'transfers'; if (path() !== '/lec') location.hash = '#/lec'; else render(); scrollTo(0, 0); });
  on('trTeam', 'onchange', e => { lecUi.tTeam = e.target.value; render(); });
  document.querySelectorAll('[data-trkind]').forEach(b => b.onclick = () => { lecUi.tKind = b.dataset.trkind; render(); });
  document.querySelectorAll('[data-trteam]').forEach(b => b.onclick = e => { e.preventDefault(); lecUi.tTeam = b.dataset.trteam; render(); scrollTo(0, 0); });
  on('lecJump', 'onclick', e => { e.preventDefault(); const el = $('lec-next'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
  on('faOut', 'onchange', e => { tx.faOut = e.target.value; render(); });
  on('faQ', 'oninput', e => { tx.faQ = e.target.value; render(); });
  document.querySelectorAll('[data-txpick]').forEach(c => c.onchange = () => {
    const k = c.dataset.txpick;
    tx[k] = c.checked ? tx[k].concat(c.value) : tx[k].filter(x => x !== c.value);
    render();
  });
  document.querySelectorAll('[data-tx]').forEach(b => b.onclick = () => {
    const a = b.dataset.tx, id = b.dataset.id;
    if (a === 'propose') return txAction({ action: 'propose', to: tx.partner, give: tx.give, get: tx.get }, 'Angebot verschickt.');
    if (a === 'accept' && confirm('Trade annehmen?')) return txAction({ action: 'respond', id, accept: true }, 'Trade angenommen.');
    if (a === 'decline') return txAction({ action: 'respond', id, accept: false }, 'Abgelehnt.');
    if (a === 'cancel') return txAction({ action: 'cancel', id }, 'Zurückgezogen.');
    if (a === 'claim') {
      const faab = S.waiverRules(L()).order === 'faab';
      let bid;
      if (faab) { bid = prompt(`Gebot für ${U.playerName(D, id)} (noch ${S.faabLeft(L(), me(), D.season)} übrig):`, '1'); if (bid === null) return; bid = parseInt(bid, 10); }
      return txAction(Object.assign({ action: 'claim', out: tx.faOut, in: id }, faab ? { bid } : {}), `Anspruch auf ${esc(U.playerName(D, id))} gestellt.`);
    }
    if (a === 'unclaim') return txAction({ action: 'unclaim', index: +b.dataset.i }, 'Anspruch entfernt.');
    if (a === 'cmove') return txAction({ action: 'claimMove', index: +b.dataset.i, dir: +b.dataset.dir }, 'Reihenfolge geändert.');
    if (a === 'fa' && confirm(`${U.playerName(D, tx.faOut)} abgeben und ${U.playerName(D, id)} holen?`)) return txAction({ action: 'freeAgent', out: tx.faOut, in: id }, `${esc(U.playerName(D, id))} ist jetzt in deinem Kader.`);
  });
}


// ── trade helper ──────────────────────────────────────────────────────────
// Both sides of a trade with season points, average per game and form (last
// 5 games), plus the balance from my point of view.
function tradeNumbers(id) {
  const s = season(id), last = s.rows.slice(-5);
  return { pts: s.pts, avg: s.avg, form: last.length ? last.reduce((t, g) => t + S.gamePoints(g, scoring()), 0) / last.length : 0, games: s.games };
}
function tradeCompare(give, get) {
  if (!give.length && !get.length) return '';
  const sum = ids => ids.map(tradeNumbers).reduce((t, x) => ({ pts: t.pts + x.pts, avg: t.avg + x.avg, form: t.form + x.form }), { pts: 0, avg: 0, form: 0 });
  const side = (ids, title) => `<div><div class="eyebrow" style="margin-bottom:6px">${title}</div><table class="tight"><thead><tr><th>Spieler</th><th class="num">Pkt</th><th class="num">Ø</th><th class="num">Form</th></tr></thead><tbody>`
    + (ids.map(id => { const x = tradeNumbers(id); return `<tr><td class="fill">${pcell(id, { photo: true })}</td><td class="num">${fmt(x.pts)}</td><td class="num">${fmt(x.avg)}</td><td class="num">${fmt(x.form)}</td></tr>`; }).join('') || '<tr><td class="dim" colspan="4">—</td></tr>')
    + '</tbody></table></div>';
  const a = sum(give), b = sum(get), d = b.avg - a.avg, f = b.form - a.form;
  const sign = v => (v > 0 ? '+' : v < 0 ? '−' : '±') + fmt(Math.abs(v));
  const tone = v => v > 0.5 ? 'var(--win)' : v < -0.5 ? 'var(--loss)' : 'var(--muted)';
  return `<div class="card-b" style="border-top:1px solid var(--line)"><div class="grid g-2" style="gap:14px">${side(give, 'Du gibst')}${side(get, 'Du bekommst')}</div>
    <div class="note" style="margin:12px 0 0">Für dich: <b style="color:${tone(d)}">${sign(d)} Pkt pro Spiel</b> im Saisonschnitt · Form (letzte 5): <b style="color:${tone(f)}">${sign(f)}</b>
    <span class="dim" style="font-size:12px">· Ø = Punkte pro Spiel, Form = Schnitt der letzten 5 Spiele</span></div></div>`;
}
const tradeLine = (give, get) => {
  const ag = give.map(tradeNumbers).reduce((t, x) => t + x.avg, 0), bg = get.map(tradeNumbers).reduce((t, x) => t + x.avg, 0), d = bg - ag;
  return `<div class="dim" style="font-size:12px;margin-top:10px">Ø pro Spiel: du gibst ${fmt(ag)} · bekommst ${fmt(bg)} <b style="color:${d > 0.5 ? 'var(--win)' : d < -0.5 ? 'var(--loss)' : 'inherit'}">(${d >= 0 ? '+' : '−'}${fmt(Math.abs(d))})</b></div>`;
};

// ── weekly recap ──────────────────────────────────────────────────────────
let BOOKC = null, recapKey = null;
function bookNow() {
  if (!BOOKC || BOOKC.l !== L() || BOOKC.s !== D.stats) BOOKC = { l: L(), s: D.stats, b: S.scoreBook(L(), D.stats, D.P, D.schedule) };
  return BOOKC.b;
}
function recapOf(k) { return S.weekRecap(L(), D.stats, D.P, D.schedule, k, bookNow()); }
function award(icon, title, body) {
  return `<div class="row" style="gap:12px;padding:12px 16px;border-bottom:1px solid var(--line);align-items:center"><span style="font-size:22px;width:28px;text-align:center">${icon}</span>
    <div style="flex:1;min-width:0"><div class="eyebrow" style="margin-bottom:3px">${title}</div>${body}</div></div>`;
}
function playerAward(x, withOwner) {
  if (!x) return '<span class="dim">—</span>';
  return `<div class="row" style="gap:10px;justify-content:space-between"><span style="min-width:0">${pcell(x.player, { photo: true })}</span><b class="pts">${fmt(x.pts)}</b></div>`
    + (withOwner && x.manager ? `<div class="dim" style="font-size:12px;margin-top:3px">bei ${esc(mgrName(x.manager))}${x.captain ? ' · als Kapitän (Punkte ×' + fmt(S.lineupConfig(L()).captain) + ')' : ''}</div>` : '');
}
function viewRecap() {
  const keys = playedKeys();
  let h = pageHead('Liga', 'Rückblick');
  if (status() !== 'done' || !keys.length) return h + card('Rückblick', '<div class="empty">Nach der ersten gespielten Woche steht hier, wer gewonnen hat — mit Spieler und Flop der Woche.</div>');
  const k = keys.includes(recapKey) ? recapKey : keys[keys.length - 1];
  const r = recapOf(k);
  const sel = `<select id="recapWeek">${keys.slice().reverse().map(x => `<option value="${esc(x)}" ${x === k ? 'selected' : ''}>${esc(blockLabel(x))}</option>`).join('')}</select>`;
  h = pageHead(esc(splitLabel(CAL.split(k))), 'Rückblick', sel);
  if (!r) return h + card(blockLabel(k), '<div class="empty">Für diese Woche gibt es noch keine Stats.</div>');
  const w = r.ranking[0];
  h += `<div class="note" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><span style="font-size:22px">🏆</span><div style="flex:1;min-width:200px"><b>${esc(w.name)}</b> gewinnt ${esc(blockLabel(k))} mit <b class="pts">${fmt(w.pts)}</b> Punkten${r.record ? ' <span class="pill gold">Saisonrekord</span>' : ''}</div></div>`;
  const rank = `<table><tbody>${r.ranking.map((x, i) => `<tr class="click ${x.manager === me() ? 'me' : ''}" data-href="#/manager/${esc(x.manager)}"><td class="rank r${i + 1}">${i + 1}</td><td class="fill"><b>${esc(x.name)}</b>${x.manager === me() ? ' <span class="pill gold">Du</span>' : ''}</td><td class="num pts">${fmt(x.pts)}</td></tr>`).join('')}</tbody></table>`;
  const wk = (L().managers || []).length > 1 ? h2h().weeks.find(x => x.block === k) : null;
  const duels = wk && wk.played ? wk.games.map(g => {
    const side = (id, pts, other, right) => id ? `<div style="flex:1;min-width:0;text-align:${right ? 'right' : 'left'}"><b style="${pts > other ? 'color:var(--gold-hi)' : 'opacity:.75'}">${esc(mgrName(id))}</b><div class="pts">${fmt(pts)}</div></div>` : `<div style="flex:1;text-align:${right ? 'right' : 'left'}" class="dim">spielfrei</div>`;
    return `<div class="row" style="padding:12px 16px;border-bottom:1px solid var(--line);gap:12px">${side(g.a, g.pa, g.pb)}<span class="dim" style="font-family:var(--display)">VS</span>${side(g.b, g.pb, g.pa, true)}</div>`;
  }).join('') : '';
  const awards = award('⭐', 'Spieler der Woche', playerAward(r.best, true))
    + award('🥴', 'Flop der Woche', playerAward(r.flop, true))
    + (r.benchPain ? award('🪑', 'Bank-Pech', `<b>${esc(r.benchPain.name)}</b> ließ <b class="pts">${fmt(r.benchPain.pts)}</b> Punkte auf der Bank liegen`) : '')
    + (r.freeBest ? award('👀', 'Hatte keiner', playerAward(r.freeBest, false)) : '');
  return h + `<div class="grid g-main"><div class="stack">${card('Wochenwertung', rank)}${duels ? card('Duelle', duels) : ''}</div><div class="stack">${card('Auszeichnungen', awards)}</div></div>`;
}
function recapCard() {
  if (status() !== 'done') return '';
  const keys = playedKeys();
  const r = keys.length ? recapOf(keys[keys.length - 1]) : null;
  if (!r) return '';
  return card('Rückblick', award('🏆', esc(blockLabel(r.key)), `<b>${esc(r.ranking[0].name)}</b> · <span class="pts">${fmt(r.ranking[0].pts)}</span>`)
    + award('⭐', 'Spieler der Woche', playerAward(r.best, true)), '<a href="#/rueckblick">alles</a>');
}

// ── hall of fame ──────────────────────────────────────────────────────────
function viewHall() {
  const hall = L().hall || {};
  const ents = Object.entries(hall).sort((a, b) => (b[1].at || '').localeCompare(a[1].at || '') || (b[0].startsWith('season_') ? 1 : -1));
  let h = pageHead('Liga', 'Ruhmeshalle');
  if (!ents.length) return h + card('Ruhmeshalle', '<div class="empty">Noch leer. Nach jedem Split wird hier der Sieger verewigt — mit Pick\'em-König, bester Woche, Schnäppchen und Fehlgriff des Drafts.</div>');
  const medal = ['🏆', '🥈', '🥉'];
  for (const [key, e] of ents) {
    if (key.startsWith('event_')) {
      h += card(esc(e.name || key), (e.logo ? `<div class="card-b" style="text-align:center"><img src="${esc(e.logo)}" alt="" style="height:56px;max-width:160px;object-fit:contain"></div>` : '')
        + e.table.slice(0, 3).map((r, i) => award(medal[i], i ? `Platz ${i + 1}` : 'Event-Sieger', `<div class="row" style="justify-content:space-between"><b>${esc(r.name)}</b><span class="pts">${fmt(r.pts)}</span></div>`)).join(''), 'Special Event');
      continue;
    }
    if (key.startsWith('season_')) {
      h += card('Saison ' + esc(e.season), `<div class="card-b" style="text-align:center;padding:22px"><div style="font-size:40px">👑</div><div class="eyebrow">Saisonsieger</div>
        <div style="font-family:var(--display);font-size:30px;margin-top:4px">${esc((e.table[0] || {}).name || '—')}</div><div class="pts">${fmt((e.table[0] || {}).pts || 0)} Punkte</div></div>`
        + `<table><tbody>${e.table.slice(1).map((r, i) => `<tr><td class="rank">${i + 2}</td><td class="fill"><b>${esc(r.name)}</b></td><td class="num pts">${fmt(r.pts)}</td></tr>`).join('')}</tbody></table>`, 'Gesamtwertung');
      continue;
    }
    const pod = e.table.slice(0, 3).map((r, i) => award(medal[i], i ? `Platz ${i + 1}` : 'Sieger', `<div class="row" style="justify-content:space-between"><b>${esc(r.name)}</b><span class="pts">${fmt(r.pts)}</span></div>`)).join('');
    const draftAward = (x, good) => x ? `<div class="row" style="gap:10px;justify-content:space-between"><span style="min-width:0">${D.P.has(x.player) ? pcell(x.player, { photo: true }) : esc(x.playerName)}</span><span class="pts">${fmt(x.pts)}</span></div>
      <div class="dim" style="font-size:12px;margin-top:3px">bei ${esc(x.name)} · Pick ${x.pick}, am Ende Platz <b style="color:${good ? 'var(--win)' : 'var(--loss)'}">${x.rank}</b> nach Punkten</div>` : '<span class="dim">—</span>';
    h += card(esc(splitLabel(key)), pod
      + (e.pickemKing ? award('🔮', 'Pick\'em-König', `<div class="row" style="justify-content:space-between"><b>${esc(e.pickemKing.name)}</b><span class="pts">${fmt(e.pickemKing.pickem)}</span></div>`) : '')
      + (e.bestWeek ? award('🔥', 'Beste Woche', `<div class="row" style="justify-content:space-between"><span><b>${esc(e.bestWeek.name)}</b> <span class="dim" style="font-size:12px">${esc(weekName(e.bestWeek.week))}</span></span><span class="pts">${fmt(e.bestWeek.pts)}</span></div>`) : '')
      + award('💎', 'Schnäppchen im Draft', draftAward(e.steal, true))
      + award('🧱', 'Fehlgriff im Draft', draftAward(e.bust, false)), esc(new Date(e.at).toLocaleDateString('de-DE')));
  }
  return h;
}
function hallCard() {
  const ents = Object.entries(L().hall || {}).filter(([k]) => !k.startsWith('season_') && !k.startsWith('event_')).sort((a, b) => (b[1].at || '').localeCompare(a[1].at || ''));
  if (!ents.length) return '';
  const [key, e] = ents[0];
  return card('Ruhmeshalle', award('🏆', esc(splitLabel(key)), `<b>${esc((e.table[0] || {}).name || '—')}</b>`), '<a href="#/ruhmeshalle">alle</a>');
}

// ── league chat ───────────────────────────────────────────────────────────
let CHAT = null, chatDraft = '', chatBusy = false;
async function adminApi(method, p, body) {
  const r = await fetch(WORKER + p, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + adminTok() }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Fehler ' + r.status);
  return data;
}
const chatCall = (method, body, sub) => adminOnly() ? adminApi(method, '/api/admin/chat', body) : api('/api/chat' + (sub || ''), { method, body });
async function loadChat() {
  try { CHAT = await chatCall('GET'); } catch (e) { CHAT = CHAT || { messages: [], err: e.message }; }
  if (path() === '/chat') markChatRead();
  if (path() === '/chat' || path() === '/') render();
}
function markChatRead() {
  const last = CHAT && CHAT.messages.length ? CHAT.messages[CHAT.messages.length - 1].at : (LIVE && LIVE.chatLast ? LIVE.chatLast.at : '');
  if (last && last > store.get('lf.chatReadAt', '')) store.set('lf.chatReadAt', last);
}
function chatUnread() {
  const c = LIVE && LIVE.chatLast;
  return !!(c && c.m !== me() && c.at > store.get('lf.chatReadAt', '') && path() !== '/chat');
}
function chatLines(msgs, canDelete) {
  return msgs.map(m => {
    const mine = m.m === me() && !adminOnly(), adm = m.m === 'admin';
    return `<div style="display:flex;gap:10px;padding:8px 16px;${mine ? 'flex-direction:row-reverse;text-align:right' : ''}">
      <span class="userchip" style="padding:0;border:0;background:none"><span class="av" style="${adm ? 'background:var(--gold);color:#111' : ''}">${esc(adm ? 'A' : initials(mgrName(m.m)))}</span></span>
      <div style="min-width:0;max-width:80%"><div class="dim" style="font-size:11px">${adm ? '<b style="color:var(--gold-hi)">Admin</b>' : esc(mgrName(m.m))} · ${esc(dt(m.at))}
        ${canDelete(m) ? ` <a href="#" data-chatdel="${esc(m.id)}" title="löschen" style="color:var(--dim)">✕</a>` : ''}</div>
        <div style="display:inline-block;margin-top:3px;padding:8px 12px;border-radius:12px;background:${mine ? 'var(--gold-soft)' : 'var(--bg-2, rgba(255,255,255,.05))'};white-space:pre-wrap;word-break:break-word;text-align:left">${esc(m.t)}</div></div></div>`;
  }).join('');
}
function viewChat() {
  if (CHAT === null) { loadChat(); return pageHead('Liga', 'Chat') + card('Chat', '<div class="empty">lädt …</div>'); }
  const canDelete = m => adminOnly() || m.m === me();
  const mute = adminOnly() ? '' : `<button class="btn sm" id="chatMute">${CHAT.muted ? '🔕 Push aus' : '🔔 Push an'}</button>`;
  const msgs = CHAT.messages || [];
  return pageHead('Liga', 'Chat', mute) + card('Liga-Chat', `<div id="chatBox" style="max-height:60vh;overflow-y:auto;padding:8px 0">${msgs.length ? chatLines(msgs, canDelete) : '<div class="empty">Noch still hier. Sag was 🙂</div>'}</div>
    <div class="card-b row" style="gap:10px;border-top:1px solid var(--line);align-items:flex-end">
      <textarea id="chatText" maxlength="500" rows="2" placeholder="${adminOnly() ? 'Als Admin schreiben …' : 'Nachricht …'}" style="flex:1;resize:vertical;min-height:44px">${esc(chatDraft)}</textarea>
      <button class="btn gold" id="chatSend" ${chatBusy ? 'disabled' : ''}>Senden</button></div>`, CHAT.err ? `<span style="color:var(--loss)">${esc(CHAT.err)}</span>` : `${msgs.length} Nachrichten`);
}
function chatCard() {
  if (!loggedIn()) return '';
  if (CHAT === null) { loadChat(); return ''; }
  const msgs = (CHAT.messages || []).slice(-3);
  return card('Liga-Chat', (msgs.length ? `<div style="padding:6px 0">${chatLines(msgs, () => false)}</div>` : '<div class="empty">Noch still hier.</div>'), '<a href="#/chat">öffnen</a>');
}
async function sendChat() {
  const text = chatDraft.trim();
  if (!text || chatBusy) return;
  chatBusy = true; render();
  try { await chatCall('POST', { text }); chatDraft = ''; await loadChat(); }
  catch (e) { toast(`<span style="color:#ffb1b3">${esc(e.message)}</span>`); }
  finally { chatBusy = false; render(); const t = $('chatText'); if (t) t.focus(); }
}

// ── worker ────────────────────────────────────────────────────────────────
async function api(p, opt) {
  opt = opt || {};
  const headers = {};
  if (opt.body) headers['Content-Type'] = 'application/json';
  if (session) headers.Authorization = 'Bearer ' + session;
  let r;
  try { r = await fetch(WORKER + p, { method: opt.method || 'GET', headers, body: opt.body ? JSON.stringify(opt.body) : undefined }); }
  catch (e) { throw new Error('Server nicht erreichbar — Internet ok?'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401 && session && !/^\/api\/(login|join|invite)/.test(p)) logout(true);
    throw new Error(data.error || 'Fehler ' + r.status);
  }
  return data;
}
async function startSession(token) {
  session = token; store.set('lf.session', token); PK = null; CHAT = null;
  unlockAudio();
  await pollLive(true);
  syncQueue();
}
function logout(silent) {
  if (session && !silent) api('/api/logout', { method: 'POST' }).catch(() => {});
  session = ''; LIVE = null; CHAT = null; PK = null; if (D) D.league = null; store.del('lf.session');
  SEASON = new Map(); lastPickCount = null;
  if (!silent) location.hash = '#/';
  render();
}
let queueTimer = null;
function syncQueue() {
  if (!session) return;
  clearTimeout(queueTimer);
  queueTimer = setTimeout(() => api('/api/queue', { method: 'PUT', body: { queue: watch } }).catch(() => {}), 600);
}

async function doPick(id) {
  if (ui.busy) return;
  ui.busy = true; render();
  try {
    await api('/api/pick', { method: 'POST', body: { player: id } });
    toast(`<b>${esc(U.playerName(D, id))}</b> gehört dir.`, id);
  } catch (e) { toast(`<span style="color:#ffb1b3">${esc(e.message)}</span>`); }
  finally { ui.busy = false; await pollLive(true); }
}

let liveSig = '';
let lastPollAt = 0;
async function pollAdmin() {
  lastPollAt = Date.now();
  const tok = adminTok();
  try {
    const r = await fetch(WORKER + '/api/admin/state', { headers: { Authorization: 'Bearer ' + tok } });
    if (r.status === 401) { try { localStorage.removeItem('lf.admin'); } catch (e) {} LIVE = null; render(); return; }
    if (!r.ok) throw new Error('Fehler ' + r.status);
    const s = await r.json();
    const sig = JSON.stringify(s.league);
    LIVE = { admin: true, me: null, league: s.league, nextWaiver: s.nextWaiver, claims: [] }; liveErr = null;
    if (sig !== liveSig) { D.league = s.league; SEASON = new Map(); liveSig = sig; }
    render();
  } catch (e) { liveErr = e.message; render(); }
}
async function pollLive(force) {
  if (!session) { if (asAdmin()) await pollAdmin(); return; }
  lastPollAt = Date.now();
  try {
    const s = await api('/api/state');
    const picks = s.league.draft.picks || [];
    if (lastPickCount !== null && picks.length > lastPickCount) {
      for (const p of picks.slice(lastPickCount)) {
        if (p.manager !== s.me.id) toast(`<b>${esc((s.league.managers.find(m => m.id === p.manager) || {}).name || '?')}</b> pickt <b>${esc(U.playerName(D, p.player))}</b>${p.by === 'auto' ? ' (Auto)' : ''}`, p.player);
      }
    }
    lastPickCount = picks.length;
    const sig = JSON.stringify([s.league, s.me]);
    LIVE = s;
    liveErr = null;
    if (D.league === null || sig !== liveSig || force) { D.league = s.league; SEASON = new Map(); liveSig = sig; render(); }
  } catch (e) { if (session) liveErr = e.message; render(); }
}
function schedulePoll() {
  const st = loggedIn() ? status() : null;
  const delay = !session ? (asAdmin() ? 30000 : 60000) : st === 'live' ? (path() === '/draft' ? 4000 : 12000) : st === 'lobby' ? 30000 : 300000;
  setTimeout(async () => { if (!document.hidden) await pollLive(); schedulePoll(); }, delay);
}

// ── feedback ──────────────────────────────────────────────────────────────
function toast(html, pid) {
  const p = pid && D.P.get(pid), el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = (p && p.photo ? `<img class="ph" src="${esc(p.photo)}" alt="">` : '') + `<div>${html}</div>`;
  $('toasts').appendChild(el);
  setTimeout(() => { el.style.transition = 'opacity .4s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 400); }, 5000);
}
let actx = null;
function unlockAudio() { try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); actx.resume(); } catch (e) {} }
function yourTurn() {
  try {
    if (actx) [0, .14].forEach((t, i) => {
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = i ? 1046 : 784;
      g.gain.setValueAtTime(.0001, actx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(.18, actx.currentTime + t + .02);
      g.gain.exponentialRampToValueAtTime(.0001, actx.currentTime + t + .35);
      o.connect(g).connect(actx.destination); o.start(actx.currentTime + t); o.stop(actx.currentTime + t + .4);
    });
    if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) navigator.vibrate([120, 60, 120]);
  } catch (e) {}
}
function tick() {
  const fmtS = s => s >= 86400 ? Math.floor(s / 86400) + ' T ' + Math.floor(s % 86400 / 3600) + ' Std'
    : s >= 3600 ? Math.floor(s / 3600) + 'h ' + String(Math.floor(s / 60) % 60).padStart(2, '0') + 'm' : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  const el = $('elapsed');
  if (el) el.textContent = fmtS(Math.max(0, Math.floor((Date.now() - new Date(el.dataset.since).getTime()) / 1000)));
  const cd = $('countdown');
  if (cd) {
    const left = Math.floor((new Date(cd.dataset.deadline).getTime() - Date.now()) / 1000);
    cd.textContent = left > 0 ? fmtS(left) : '0:00';
    cd.style.color = left <= 15 ? 'var(--loss)' : '';
  }
}

// ── boot ──────────────────────────────────────────────────────────────────
(async function boot() {
  try { D = await U.load(); }
  catch (e) { $('view').innerHTML = card('Fehler', '<div class="empty">Daten konnten nicht geladen werden.</div>'); return; }
  rebuild();
  render();
  window.addEventListener('hashchange', () => {
    // fresh league data when moving between pages (e.g. back from the admin area)
    if ((session || asAdmin()) && path() !== '/admin' && Date.now() - lastPollAt > 5000) pollLive();
    joinInfo = null; if (path() === '/chat' && CHAT) { loadChat(); markChatRead(); } render(); if (path() === '/live') refreshLive(true); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollLive(); });
  setInterval(tick, 1000);
  setInterval(() => { if (path() === '/live' && !document.hidden) refreshLive(); }, 20000);
  setInterval(() => { if (path() === '/chat' && !document.hidden && loggedIn() && !chatBusy && !(document.activeElement && document.activeElement.id === 'chatText' && chatDraft)) loadChat(); }, 6000);
  setInterval(async () => { try { const league = D.league; D = await U.load(); D.league = league; rebuild(); render(); } catch (e) {} }, 180000);
  checkLiveBadge(); setInterval(checkLiveBadge, 120000);
  if (session || asAdmin()) await pollLive(true);
  schedulePoll();
})();
})();
