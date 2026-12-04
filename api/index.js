import {neon} from '@neondatabase/serverless';
import crypto from 'crypto';

/*
  LSPD Interne – Dienstportal, Server (Vercel Function unter /api)
  Datenbank: Neon Postgres über die Umgebungsvariable DATABASE_URL.
  Optional: SECRET (für die Anmelde-Tokens). Ohne SECRET wird DATABASE_URL verwendet.
*/
const sql = neon(process.env.DATABASE_URL);
const KEY = process.env.SECRET || process.env.DATABASE_URL;
const COLS = ['config', 'members', 'entries', 'msgs', 'logs'];
const KEYS = {cfg: 'config', members: 'members', entries: 'entries', msgs: 'msgs', logs: 'logs'};
const FALLBACK_RANK = 'Interne Trainee';

// Vorgegebene Zugänge. Die Passwörter stehen nur als Hash im Code.
const SEED = [
  {id: 'm13', name: 'Mike Knax', number: '13', rank: 'Berater', roleId: 'admin', pw: 'dda9ca33d1e88b92:3d70618c90db2f5bfd6ecdd57b980ed2fd5810ed4ea18719f014d59dab9d8813'},
  {id: 'm44', name: 'Tom Nexus', number: '44', rank: 'Berater', roleId: 'admin', pw: 'b1951ef58cbdf2a2:a768f9016e18670fb175c154f6e87c6aaaef7e2b75c17c64877fb2ce72b59cf7'}
];

/* ---------- Passwörter und Tokens ---------- */
const hash = (p, s = crypto.randomBytes(8).toString('hex')) => s + ':' + crypto.scryptSync(p, s, 32).toString('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);
const checkPw = (p, h) => {
  if (!h) return false;
  const [s, x] = h.split(':');
  return same(crypto.scryptSync(p, s, 32), Buffer.from(x, 'hex'));
};
const mac = s => crypto.createHmac('sha256', KEY).update(s).digest('hex');
const sign = id => { const b = id + '.' + (Date.now() + 14 * 864e5); return b + '.' + mac(b); };
const verify = t => {
  const [id, e, m] = String(t).split('.');
  if (!id || !m || !same(Buffer.from(mac(id + '.' + e)), Buffer.from(m)) || +e < Date.now()) return null;
  return id;
};
const newPw = () => {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return [0, 1, 2].map(() => [...Array(4)].map(() => A[crypto.randomInt(A.length)]).join('')).join('-');
};
const pwOk = p => typeof p === 'string' && p.length >= 4 && p.length <= 64;
const normNr = v => String(v ?? '').trim().replace(/^#/, '').replace(/[^A-Za-z0-9_-]/g, '');
const txt = (v, n = 60) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, n);

// einfache Bremse gegen Passwort-Raten (pro Dienstnummer)
const tries = new Map();
const blocked = k => (tries.get(k) || []).filter(t => t > Date.now() - 6e5).length >= 8;
const fail = k => tries.set(k, [...(tries.get(k) || []).filter(t => t > Date.now() - 6e5), Date.now()]);

/* ---------- Datenbank ---------- */
const bump = col => sql`insert into revs(col, rev) values(${col}, 1) on conflict(col) do update set rev = revs.rev + 1`;
const getDoc = async (col, id) => { const [r] = await sql`select data from docs where col=${col} and id=${id}`; return r ? r.data : null; };
const putDoc = async (col, id, data) => {
  await sql`insert into docs(col, id, data) values(${col}, ${id}, ${JSON.stringify(data)}::jsonb) on conflict(col, id) do update set data = excluded.data`;
  await bump(col);
};
const merge = (a, b) => {
  const o = {...a};
  for (const k in b) {
    const v = b[k];
    o[k] = v && typeof v == 'object' && !Array.isArray(v) && a && a[k] && typeof a[k] == 'object' && !Array.isArray(a[k]) ? merge(a[k], v) : v;
  }
  return o;
};

let ready;
const init = () => ready ??= (async () => {
  await sql`create table if not exists docs(col text not null, id text not null, data jsonb not null, primary key(col, id))`;
  await sql`create table if not exists secrets(id text primary key, pw text)`;
  await sql`create table if not exists revs(col text primary key, rev bigint not null default 0)`;
  const [done] = await sql`select 1 from revs where col='_seed'`;
  if (!done) {
    for (const s of SEED) {
      const doc = {name: s.name, rank: s.rank, number: s.number, roleId: s.roleId, status: 'active', joined: Date.now(), online: false, lastSeen: 0};
      await sql`insert into docs(col, id, data) values('members', ${s.id}, ${JSON.stringify(doc)}::jsonb)
                on conflict(col, id) do update set data = excluded.data`;
      await sql`insert into secrets(id, pw) values(${s.id}, ${s.pw}) on conflict(id) do update set pw = excluded.pw`;
    }
    await bump('members');
    await sql`insert into revs(col, rev) values('_seed', 1) on conflict(col) do nothing`;
  }
})().catch(e => { ready = undefined; throw e; });

/* ---------- Rechte (spiegeln die Rollenlogik der Seite) ---------- */
const isAdmin = me => me.roleId === 'admin';
function can(me, cfg, ...names) {
  if (isAdmin(me)) return true;
  const role = (cfg && cfg.roles || []).find(r => r.id === me.roleId);
  const rp = (cfg && cfg.rankPerms && cfg.rankPerms[me.rank]) || [];
  // Standardrollen, solange die Leitung noch keine eigene Konfiguration gespeichert hat
  if (!role && ['lead', 'berater'].includes(me.roleId)) return names.some(n => n != 'manage_roles') || rp.some(p => names.includes(p));
  const list = role ? role.perms || [] : [];
  return names.some(n => list.includes(n) || rp.includes(n));
}
function privileged(me, cfg) {
  if (isAdmin(me)) return true;
  if (me.leads && Object.values(me.leads).some(Boolean)) return true;
  const role = (cfg && cfg.roles || []).find(r => r.id === me.roleId);
  const rp = (cfg && cfg.rankPerms && cfg.rankPerms[me.rank]) || [];
  if (!role && ['lead', 'berater'].includes(me.roleId)) return true;
  return [...(role ? role.perms || [] : []), ...rp].some(p => /^(manage|edit|delete)_/.test(p));
}

async function authed(req) {
  const id = verify(req.headers.authorization || '');
  if (!id) return null;
  const d = await getDoc('members', id);
  if (!d || !['active', 'pab'].includes(d.status) || d.rank === 'Suspendiert') return null;
  return {id, ...d};
}

/* ---------- Lesen ---------- */
async function readCol(col, me) {
  if (col == 'config') { const d = await getDoc('config', 'main'); return {exists: !!d, data: d || null}; }
  if (col == 'members') {
    const rows = await sql`select id, data from docs where col='members' limit 1000`;
    // ohne Anmeldung nur das Nötigste (Status und Online-Zähler), keine Namen
    return rows.map(r => me ? {id: r.id, ...r.data} : {id: r.id, status: r.data.status, online: !!r.data.online, lastSeen: r.data.lastSeen || 0});
  }
  if (!me) return [];
  if (col == 'entries') return (await sql`select id, data from docs where col='entries' order by coalesce((data->>'ts')::numeric, 0) desc limit 800`).map(r => ({id: r.id, ...r.data}));
  if (col == 'msgs') return (await sql`select id, data from docs where col='msgs' order by coalesce((data->>'ts')::numeric, 0) desc limit 800`).map(r => ({id: r.id, ...r.data})).reverse();
  if (col == 'logs') return (await sql`select id, data from docs where col='logs' order by coalesce((data->>'ts')::numeric, 0) desc limit 400`).map(r => ({id: r.id, ...r.data}));
  return [];
}

/* ---------- Schreiben ---------- */
async function write(me, b) {
  const [col, id] = String(b.path || '').split('/');
  if (!COLS.includes(col) || !/^[\w.@-]{1,60}$/.test(id || '')) throw 'Ungültiger Pfad';
  const op = b.op;
  if (!['set', 'update', 'delete'].includes(op)) throw 'Ungültige Aktion';
  const data = op == 'delete' ? null : b.data;
  if (op != 'delete') {
    if (!data || typeof data != 'object' || Array.isArray(data)) throw 'Ungültige Daten';
    if (JSON.stringify(data).length > 600000) throw 'Daten zu groß';
    delete data.pin;
  }
  const cfg = col == 'config' || col == 'members' || col == 'entries' ? await getDoc('config', 'main') : null;
  const old = await getDoc(col, id);

  if (col == 'config') {
    if (id != 'main' || op != 'set') throw 'Ungültiger Pfad';
    if (!can(me, cfg, 'edit_dress', 'edit_laws', 'edit_catalog', 'manage_roles')) throw 'Keine Berechtigung';
  } else if (col == 'members') {
    const self = id == me.id;
    if (op == 'update' && self) {
      if (Object.keys(data).some(k => !['online', 'lastSeen', 'pstatus'].includes(k))) throw 'Keine Berechtigung';
    } else if (op == 'update') {
      if (!can(me, cfg, 'manage_members', 'manage_pab', 'manage_roles')) throw 'Keine Berechtigung';
    } else if (!can(me, cfg, 'manage_members')) throw 'Keine Berechtigung';
    if (op != 'delete' && data.roleId === 'admin' && !isAdmin(me) && (old || {}).roleId !== 'admin') throw 'Nur Administratoren dürfen diese Rolle vergeben';
    if (op == 'delete' && self) throw 'Du kannst dich nicht selbst entfernen';
  } else if (col == 'logs') {
    if (old) { if (!isAdmin(me)) throw 'Keine Berechtigung'; }
    else if (op == 'set') { data.actorId = me.id; data.actor = me.name; data.actorRank = me.rank; }
  } else {
    // entries, msgs: neu anlegen darf jeder Angemeldete, ändern und löschen nur Autor oder Leitung
    if (old && old.authorId != me.id && !privileged(me, cfg)) throw 'Keine Berechtigung';
    if (!old && op == 'set') {
      if (col == 'msgs' || !privileged(me, cfg)) { data.authorId = me.id; data.authorName = me.name; data.authorRank = me.rank; }
    }
    if (!old && op != 'set') throw 'Eintrag nicht gefunden';
  }

  if (op == 'delete') {
    await sql`delete from docs where col=${col} and id=${id}`;
    if (col == 'members') await sql`delete from secrets where id=${id}`;
    await bump(col);
  } else if (op == 'set') await putDoc(col, id, data);
  else {
    if (!old) throw 'Eintrag nicht gefunden';
    await putDoc(col, id, merge(old, data));
  }
}

/* ---------- Handler ---------- */
export default async function handler(req, res) {
  try {
    await init();
    const b = req.body && typeof req.body == 'object' ? req.body : {}, a = b.a;

    if (a == 'ping') return res.json({ok: 1});

    if (a == 'login') {
      const nr = normNr(b.nr), id = 'm' + nr, pw = String(b.pw ?? '');
      if (!nr || !pw) throw 'Bitte Name, Dienstnummer und Passwort eintragen.';
      if (blocked(id)) throw 'Zu viele Versuche. Bitte in ein paar Minuten erneut versuchen.';
      const m = await getDoc('members', id);
      if (!m) throw 'Für diese Dienstnummer gibt es noch kein Konto. Wechsle auf „Registrieren“ und lege es an.';
      if (m.status == 'declined') throw 'Deine Anfrage wurde abgelehnt. Wende dich an die Leitung.';
      if (m.status == 'pending') throw 'Deine Anfrage wurde noch nicht angenommen. Bitte warte, bis die Leitung sie bearbeitet hat.';
      if (m.status == 'removed' || m.rank == 'Suspendiert') throw 'Dein Zugang ist gesperrt.' + (m.blockReason ? ' Grund: ' + m.blockReason : '') + ' Wende dich an die Leitung.';
      if (String(m.name).toLowerCase() != txt(b.name, 80).toLowerCase()) { fail(id); throw 'Name und Dienstnummer passen nicht zusammen.'; }
      const [s] = await sql`select pw from secrets where id=${id}`;
      if (!s) throw 'Für dein Konto wurde noch kein Passwort vergeben. Bitte wende dich an die Leitung.';
      if (!checkPw(pw, s.pw)) { fail(id); throw 'Das Passwort ist falsch.'; }
      return res.json({token: sign(id), member: {id, ...m}});
    }

    if (a == 'register') {
      const nr = normNr(b.nr), name = txt(b.name, 60);
      if (!name || !nr) throw 'Bitte Name und Dienstnummer eintragen.';
      if (!/^\d{1,3}$/.test(nr) || +nr < 1 || +nr > 300) throw 'Die Dienstnummer geht von 1 bis 300.';
      const cfg = await getDoc('config', 'main');
      if (cfg && cfg.settings && cfg.settings.requestsOpen === false) throw 'Zugangsanträge sind zurzeit geschlossen.';
      const id = 'm' + nr, old = await getDoc('members', id);
      if (old && old.status != 'declined') throw 'Diese Dienstnummer ist schon vergeben oder beantragt.';
      const rank = ((cfg && cfg.ranks || []).map(r => r.name).find(n => n != 'Suspendiert')) || FALLBACK_RANK;
      await sql`delete from secrets where id=${id}`;
      await putDoc('members', id, {name, rank, number: nr, roleId: '', status: 'pending', joined: Date.now(), online: false, lastSeen: 0});
      return res.json({});
    }

    if (a == 'sync') {
      const me = await authed(req);
      const cur = {};
      for (const r of await sql`select col, rev from revs`) cur[r.col] = String(r.rev);
      const known = b.revs && typeof b.revs == 'object' ? b.revs : {}, out = {data: {}, revs: {}};
      for (const [k, col] of Object.entries(KEYS)) {
        const rev = (cur[col] || '0') + (me ? 'a' : 'p');
        out.revs[k] = rev;
        if (known[k] !== rev) out.data[k] = await readCol(col, me);
      }
      out.me = me ? 1 : 0;
      return res.json(out);
    }

    const me = await authed(req);
    if (!me) throw 'Nicht angemeldet';
    const cfg = await getDoc('config', 'main');

    if (a == 'write') { await write(me, b); return res.json({ok: 1}); }

    if (a == 'issuepw' || a == 'setpw') {
      if (!can(me, cfg, 'manage_members')) throw 'Keine Berechtigung';
      const id = String(b.id || '');
      if (!/^[\w.@-]{1,60}$/.test(id) || !(await getDoc('members', id))) throw 'Mitglied nicht gefunden';
      const pw = a == 'issuepw' ? newPw() : b.pw;
      if (!pwOk(pw)) throw 'Das Passwort braucht mindestens 4 Zeichen.';
      await sql`insert into secrets(id, pw) values(${id}, ${hash(pw)}) on conflict(id) do update set pw = excluded.pw`;
      return res.json(a == 'issuepw' ? {pw} : {ok: 1});
    }

    throw 'Unbekannte Aktion';
  } catch (e) {
    res.status(400).json({e: String(e.message || e)});
  }
}
