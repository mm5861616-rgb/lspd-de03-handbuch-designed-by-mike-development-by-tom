/*
  Datenanbindung des Dienstportals.
  Stellt der Seite eine Datenbank-Schnittstelle (collection/doc/onSnapshot) bereit und spricht dafür mit /api (Vercel + Neon).
  Findet die Seite keinen Server (z. B. beim Öffnen als Datei oder in einer Vorschau), läuft sie im lokalen Vorschau-Modus
  mit Testdaten im Arbeitsspeicher. Dort wird nichts gespeichert.
*/
(function () {
  const POLL = 4000;
  let mode = null, token = '', busy = null, revs = {};
  const ls = [];

  /* ---------- lokaler Vorschau-Modus ---------- */
  const L = {docs: {config: {}, members: {}, entries: {}, msgs: {}, logs: {}}, sec: {}, rev: {config: 1, members: 1, entries: 1, msgs: 1, logs: 1}};
  const seed = (id, name, nr, pw) => { L.docs.members[id] = {name, rank: 'Berater', number: nr, roleId: 'admin', status: 'active', joined: Date.now(), online: false, lastSeen: 0}; L.sec[id] = pw; };
  seed('m13', 'Mike Knax', '13', 'neDX-Ahkm-Bm3L');
  seed('m44', 'Tom Nexus', '44', 'J2mF-qZse-wztA');
  const lme = () => { const id = token.startsWith('local.') ? token.slice(6) : ''; const d = L.docs.members[id]; return d && ['active', 'pab'].includes(d.status) ? {id, ...d} : null; };
  const lpw = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789', r = crypto.getRandomValues(new Uint8Array(12)); return [0, 1, 2].map(i => [...r.slice(i * 4, i * 4 + 4)].map(x => A[x % A.length]).join('')).join('-'); };
  const lmerge = (a, b) => { const o = {...a}; for (const k in b) { const v = b[k]; o[k] = v && typeof v == 'object' && !Array.isArray(v) && a && a[k] && typeof a[k] == 'object' && !Array.isArray(a[k]) ? lmerge(a[k], v) : v; } return o; };
  const lread = (col, me) => {
    if (col == 'config') { const d = L.docs.config.main; return {exists: !!d, data: d || null}; }
    const rows = Object.entries(L.docs[col]).map(([id, d]) => ({id, ...d}));
    if (col == 'members') return me ? rows : rows.map(r => ({id: r.id, status: r.status, online: !!r.online, lastSeen: r.lastSeen || 0}));
    if (!me) return [];
    const ts = r => r.ts || 0;
    if (col == 'msgs') return rows.sort((a, b) => ts(a) - ts(b));
    return rows.sort((a, b) => ts(b) - ts(a));
  };
  const nn = v => String(v ?? '').trim().replace(/^#/, '').replace(/[^A-Za-z0-9_-]/g, '');
  function local(a, p) {
    if (a == 'ping') return {ok: 1};
    if (a == 'login') {
      const id = 'm' + nn(p.nr), m = L.docs.members[id];
      if (!m) throw 'Für diese Dienstnummer gibt es noch kein Konto. Wechsle auf „Registrieren“ und lege es an.';
      if (m.status == 'declined') throw 'Deine Anfrage wurde abgelehnt. Wende dich an die Leitung.';
      if (m.status == 'pending') throw 'Deine Anfrage wurde noch nicht angenommen. Bitte warte, bis die Leitung sie bearbeitet hat.';
      if (m.status == 'removed' || m.rank == 'Suspendiert') throw 'Dein Zugang ist gesperrt. Wende dich an die Leitung.';
      if (m.name.toLowerCase() != String(p.name || '').trim().toLowerCase()) throw 'Name und Dienstnummer passen nicht zusammen.';
      if (!L.sec[id]) throw 'Für dein Konto wurde noch kein Passwort vergeben. Bitte wende dich an die Leitung.';
      if (L.sec[id] != p.pw) throw 'Das Passwort ist falsch.';
      return {token: 'local.' + id, member: {id, ...m}};
    }
    if (a == 'register') {
      const nr = nn(p.nr), name = String(p.name || '').trim().replace(/\s+/g, ' ');
      if (!name || !nr) throw 'Bitte Name und Dienstnummer eintragen.';
      if (!/^\d{1,3}$/.test(nr) || +nr < 1 || +nr > 300) throw 'Die Dienstnummer geht von 1 bis 300.';
      const cfg = L.docs.config.main, id = 'm' + nr, old = L.docs.members[id];
      if (cfg && cfg.settings && cfg.settings.requestsOpen === false) throw 'Zugangsanträge sind zurzeit geschlossen.';
      if (old && old.status != 'declined') throw 'Diese Dienstnummer ist schon vergeben oder beantragt.';
      const rank = ((cfg && cfg.ranks || []).map(r => r.name).find(n => n != 'Suspendiert')) || 'Interne Trainee';
      delete L.sec[id]; L.docs.members[id] = {name, rank, number: nr, roleId: '', status: 'pending', joined: Date.now(), online: false, lastSeen: 0}; L.rev.members++;
      return {};
    }
    if (a == 'sync') {
      const me = lme(), out = {data: {}, revs: {}, me: me ? 1 : 0}, K = {cfg: 'config', members: 'members', entries: 'entries', msgs: 'msgs', logs: 'logs'};
      for (const [k, col] of Object.entries(K)) { const r = L.rev[col] + (me ? 'a' : 'p'); out.revs[k] = r; if (p.revs[k] !== r) out.data[k] = lread(col, me); }
      return out;
    }
    const me = lme(); if (!me) throw 'Nicht angemeldet';
    if (a == 'write') {
      const [col, id] = p.path.split('/'), d = p.data && {...p.data}; if (d) delete d.pin;
      if (p.op == 'delete') { delete L.docs[col][id]; if (col == 'members') delete L.sec[id]; }
      else if (p.op == 'set') L.docs[col][id] = JSON.parse(JSON.stringify(d));
      else { if (!L.docs[col][id]) throw 'Eintrag nicht gefunden'; L.docs[col][id] = lmerge(L.docs[col][id], JSON.parse(JSON.stringify(d))); }
      L.rev[col]++; return {ok: 1};
    }
    if (a == 'issuepw' || a == 'setpw') {
      if (!L.docs.members[p.id]) throw 'Mitglied nicht gefunden';
      const pw = a == 'issuepw' ? lpw() : p.pw;
      if (!pw || pw.length < 4) throw 'Das Passwort braucht mindestens 4 Zeichen.';
      L.sec[p.id] = pw; return a == 'issuepw' ? {pw} : {ok: 1};
    }
    throw 'Unbekannte Aktion';
  }

  /* ---------- Aufruf (Server oder lokal) ---------- */
  const fail = m => { const e = new Error(m); e.api = true; return e; };
  async function call(a, p = {}) {
    if (mode != 'local') {
      let r, j;
      try { r = await fetch('/api', {method: 'POST', headers: {'content-type': 'application/json', authorization: token}, body: JSON.stringify({a, ...p})}); j = await r.json(); }
      catch (e) {
        if (r && r.status == 413) throw fail('Die Daten sind zu groß.');
        if (mode == 'local' || (!mode && (!r || r.status == 404 || r.status == 405))) mode = 'local';
        else throw fail(r ? 'Der Server hat eine unerwartete Antwort geschickt.' : 'Server nicht erreichbar.');
      }
      if (mode != 'local') { mode = 'server'; if (!r.ok) throw fail(j.e || 'Fehler'); return j; }
    }
    try { return JSON.parse(JSON.stringify(local(a, p))); } catch (e) { throw fail(String(e.message || e)); }
  }

  /* ---------- Live-Abgleich ---------- */
  const snap = (id, d) => ({id, exists: true, data: () => d});
  const deliver = (key, data) => {
    for (const l of ls.filter(x => x.key == key)) {
      l.got = true;
      if (key == 'cfg') l.cb({id: 'main', exists: !!data.exists, data: () => data.data});
      else { const docs = data.map(({id, ...d}) => snap(id, d)); l.cb({docs, empty: !docs.length, size: docs.length}); }
    }
  };
  function pull() {
    if (busy) return busy;
    busy = (async () => {
      try {
        const r = await call('sync', {revs});
        for (const k of Object.keys(r.data)) { revs[k] = r.revs[k]; deliver(k, r.data[k]); }
        for (const k of Object.keys(r.revs)) if (!(k in r.data)) revs[k] = r.revs[k];
      } catch (e) {
        for (const l of ls) if (!l.got && !l.errd) { l.errd = true; l.err && l.err(e); }
      } finally { busy = null; }
    })();
    return busy;
  }
  const refresh = async () => { await pull(); };
  setInterval(() => { if (!document.hidden && ls.length) pull(); }, POLL);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && ls.length) pull(); });

  const listen = (key, ok, err) => {
    const l = {key, cb: ok, err, got: false};
    ls.push(l);
    if (revs[key] != null) revs[key] = null;   // neuer Zuhörer bekommt sofort die aktuellen Daten
    setTimeout(pull, 0);
    return () => { const i = ls.indexOf(l); if (i >= 0) ls.splice(i, 1); };
  };
  const rid = () => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', r = crypto.getRandomValues(new Uint8Array(20)); return [...r].map(x => A[x % A.length]).join(''); };
  const KEY = {config: 'cfg', members: 'members', entries: 'entries', msgs: 'msgs', logs: 'logs'};
  const docRef = path => {
    const [col, id] = path.split('/');
    const w = async (op, data) => { await call('write', {op, path, data}); await pull(); };
    return {
      id,
      set: d => w('set', d), update: d => w('update', d), delete: () => w('delete'),
      get: async () => { await pull(); return {id, exists: false, data: () => ({})}; },
      onSnapshot: (ok, err) => listen(KEY[col], s => { const f = s.docs ? s.docs.find(x => x.id == id) : s; ok(f ? f : {id, exists: false, data: () => ({})}); }, err)
    };
  };
  const query = col => {
    const q = {
      limit: () => q, orderBy: () => q, where: () => q,
      doc: id => docRef(col + '/' + (id || rid())),
      get: () => new Promise((ok, no) => { const un = listen(KEY[col], s => { un(); ok(s); }, e => { un(); no(e); }); }),
      onSnapshot: (ok, err) => listen(KEY[col], ok, err)
    };
    return q;
  };
  const db = {collection: query, doc: p => docRef(p)};
  const user = {isOwner: async () => false, canEdit: async () => true, can: async () => true, id: async () => 'web', me: async () => ({id: 'web'})};

  const auth = {
    async login(v) { const r = await call('login', v); token = r.token; revs = {}; await pull(); return r.member; },
    register: v => call('register', v),
    issuePw: id => call('issuepw', {id}),
    setPw: (id, pw) => call('setpw', {id, pw}),
    async logout() { token = ''; revs = {}; await pull(); }
  };
  window.claude = {use: async n => n === 'db' ? db : n === 'user' ? user : null, auth, refresh, get mode() { return mode; }};
  // früh herausfinden, ob ein Server da ist (für den Hinweis auf der Anmeldeseite)
  call('ping').catch(() => {});
})();
