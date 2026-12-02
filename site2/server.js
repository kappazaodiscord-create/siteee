'use strict';
/* Kappa — servidor (Node 18+). Serve o index.html e a API em /api.
   Variáveis de ambiente:
     ADMIN_USER, ADMIN_PASS   (obrigatórias; ADMIN_PASS com 8+ caracteres)
     DISCORD_CLIENT_ID        (opcional) ID da app Discord; ativa o login de utilizadores (ver tickets sem ID/código)
     DISCORD_WEBHOOK          (opcional) avisos de ticket novo / mensagem nova
     DATABASE_URL             (opcional) Postgres (Neon, Supabase…) para os dados não se perderem
     DATA_DIR                 (opcional) pasta do db.json quando não há DATABASE_URL
     SESSION_SECRET           (opcional) segredo dos tokens do admin
     PORT                     (o Render define sozinho)                                        */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');
const { notifyDiscord } = require('./discord-webhook');

const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || '', ADMIN_PASS = process.env.ADMIN_PASS || '';
if (!ADMIN_USER || ADMIN_PASS.length < 8) {
  console.error('Define ADMIN_USER e ADMIN_PASS (mínimo 8 caracteres) nas variáveis de ambiente.');
  process.exit(1);
}

/* ---------- dados ---------- */
const COLS = ['tickets', 'works', 'thumbs', 'partners'];
const DB = { tickets: [], works: [], thumbs: [], partners: [] };
const DATA_FILE = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'db.json');
let pg = null;

async function loadDB() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pg = new Pool({ connectionString: process.env.DATABASE_URL });
    await pg.query('create table if not exists kv(k text primary key, v jsonb not null)');
    (await pg.query('select k, v from kv')).rows.forEach(r => { if (COLS.includes(r.k) && Array.isArray(r.v)) DB[r.k] = r.v; });
  } else {
    try { const j = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); COLS.forEach(c => { if (Array.isArray(j[c])) DB[c] = j[c]; }); } catch (e) {}
  }
}
const dirty = new Set(); let timer = null;
function save(c) { dirty.add(c); clearTimeout(timer); timer = setTimeout(flush, 250); }
async function flush() {
  const cols = [...dirty]; dirty.clear();
  if (!cols.length) return;
  try {
    if (pg) {
      for (const c of cols) await pg.query('insert into kv(k, v) values($1, $2) on conflict(k) do update set v = excluded.v', [c, JSON.stringify(DB[c])]);
    } else {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(DB)); fs.renameSync(tmp, DATA_FILE);
    }
  } catch (e) { console.error('Erro a guardar:', e.message); cols.forEach(c => dirty.add(c)); }
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { await flush(); process.exit(0); });

/* ---------- utilitários ---------- */
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(obj)); };
const clientIp = req => String(req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '?').trim();
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const newId = () => { let id; do id = crypto.randomBytes(4).toString('hex'); while (COLS.some(c => DB[c].some(x => x.id === id))); return id; };

const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < ms);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(now); hits.set(key, a); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > 3600e3) hits.delete(k); }, 600e3).unref();

function body(req, max = 8e6) {
  return new Promise((ok, no) => {
    let n = 0, over = false; const c = [];
    req.on('data', d => { if (over) return; n += d.length; if (n > max) { over = true; no(httpErr(413, 'Pedido demasiado grande')); return; } c.push(d); });
    req.on('end', () => { if (over) return; try { const s = Buffer.concat(c).toString('utf8'), j = s ? JSON.parse(s) : {}; ok(j && typeof j === 'object' && !Array.isArray(j) ? j : {}); } catch (e) { no(httpErr(400, 'JSON inválido')); } });
    req.on('error', no);
  });
}

/* ---------- sessão do admin ---------- */
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('kappa|' + ADMIN_USER + '|' + ADMIN_PASS).digest('hex');
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const mkToken = () => { const e = String(Date.now() + 12 * 3600e3); return e + '.' + sign(e); };
function isAdmin(req) {
  const m = (req.headers.authorization || '').match(/^Bearer (\d+)\.([\w-]+)$/);
  return !!m && +m[1] > Date.now() && safeEq(sign(m[1]), m[2]);
}

/* ---------- validação ---------- */
const STATUS = ['aberto', 'aceite', 'em curso', 'fechado'];
const str = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
const noTags = s => s.replace(/[<>]/g, '');
const cleanLinks = a => Array.isArray(a) ? a.filter(l => typeof l === 'string' && /^https?:\/\/\S+$/i.test(l)).slice(0, 8).map(l => l.slice(0, 300)) : [];
const cleanImgs = a => Array.isArray(a) ? a.filter(i => typeof i === 'string' && i.length <= 900000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(i)).slice(0, 4) : [];
const YT = /^https:\/\/www\.youtube\.com\/embed\/[\w-]{11}$/, YTT = /^https:\/\/img\.youtube\.com\/vi\/[\w-]{11}\/hqdefault\.jpg$/;
const ST = /^https:\/\/streamable\.com\/e\/\w+$/, STT = /^https:\/\/cdn-cf-east\.streamable\.com\/image\/\w+\.jpg$/;
const pub = t => ({ id: t.id, tipo: t.tipo, texto: t.texto, status: t.status, date: t.date, fila: t.fila, links: t.links || [], imgs: t.imgs || [], replies: t.replies || [] });

/* ---------- login Discord (utilizadores) ---------- */
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '1558857721250455683';
const dCache = new Map();
setInterval(() => { const n = Date.now(); for (const [k, v] of dCache) if (v.exp < n) dCache.delete(k); }, 600e3).unref();
// Devolve o ID Discord do dono do token (header X-Discord-Token) ou null se não houver header.
// Confirma no Discord que o token foi emitido PARA ESTA app (evita reutilizar tokens de outras apps).
async function discordUser(req, ip) {
  const tk = String(req.headers['x-discord-token'] || '').trim();
  if (!tk) return null;
  if (!/^[\w.-]{20,200}$/.test(tk)) throw httpErr(401, 'Sessão Discord inválida. Entra de novo.');
  const hit = dCache.get(tk);
  if (hit && hit.exp > Date.now()) return hit.id;
  if (!DISCORD_CLIENT_ID) throw httpErr(503, 'Login Discord não configurado no servidor.');
  if (limited('d:' + ip, 40, 10 * 60e3)) throw httpErr(429, 'Demasiadas tentativas. Espera uns minutos.');
  let j;
  try {
    const r = await fetch('https://discord.com/api/oauth2/@me', { headers: { Authorization: 'Bearer ' + tk }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error('x');
    j = await r.json();
  } catch (e) { throw httpErr(401, 'Sessão Discord expirada. Entra de novo.'); }
  if (!j || !j.user || !/^\d{5,25}$/.test(String(j.user.id)) || !j.application || j.application.id !== DISCORD_CLIENT_ID) throw httpErr(401, 'Sessão Discord inválida. Entra de novo.');
  dCache.set(tk, { id: j.user.id, exp: Math.min(Date.now() + 300e3, Date.parse(j.expires) || Infinity) });
  return j.user.id;
}

/* ---------- API ---------- */
async function api(req, res, m, p) {
  const ip = clientIp(req), seg = p.split('/').filter(Boolean);
  const admin = () => { if (!isAdmin(req)) throw httpErr(401, 'Sessão expirada'); };
  const findT = id => DB.tickets.find(t => t.id === id);

  // público
  if (m === 'GET' && seg.length === 1 && ['works', 'thumbs', 'partners'].includes(seg[0])) return json(res, 200, DB[seg[0]]);
  if (m === 'GET' && p === '/queue')
    return json(res, 200, DB.tickets.filter(t => t.status === 'aceite').map(t => ({ id: t.id, nome: t.nome, tipo: t.tipo, fila: t.fila, status: t.status, acceptedAt: t.acceptedAt, date: t.date })));

  if (m === 'POST' && p === '/login') {
    if (limited('l:' + ip, 8, 15 * 60e3)) throw httpErr(429, 'Demasiadas tentativas. Espera uns minutos.');
    const b = await body(req, 1e4);
    const ok = safeEq(str(b.user, 100), ADMIN_USER) & safeEq(String(b.pass || '').slice(0, 200), ADMIN_PASS);
    if (!ok) throw httpErr(401, 'Credenciais inválidas');
    return json(res, 200, { token: mkToken() });
  }

  if (m === 'POST' && p === '/tickets') {
    if (limited('t:' + ip, 5, 3600e3)) throw httpErr(429, 'Demasiados tickets seguidos. Tenta mais tarde.');
    const b = await body(req);
    const t = { id: newId(), code: crypto.randomBytes(4).toString('hex'), status: 'aberto', date: new Date().toISOString(), replies: [],
      nome: str(b.nome, 60), discord: str(b.discord, 60), tipo: str(b.tipo, 40) || 'Edit', texto: str(b.texto, 1500), links: cleanLinks(b.links), imgs: cleanImgs(b.imgs) };
    if (!t.nome || !t.discord || t.texto.length < 10) throw httpErr(400, 'Preenche o nome, o Discord e descreve o pedido (mínimo 10 caracteres).');
    const uid = await discordUser(req, ip); if (uid) t.uid = uid; // ticket ligado à conta Discord verificada
    DB.tickets.unshift(t); save('tickets');
    try { notifyDiscord('ticket', t, t.texto, t); } catch (e) {}
    return json(res, 200, { id: t.id, code: t.code });
  }

  if (m === 'POST' && p === '/ticket/check') {
    if (limited('c:' + ip, 30, 10 * 60e3)) throw httpErr(429, 'Demasiadas tentativas. Espera uns minutos.');
    const b = await body(req, 1e4), t = findT(str(b.id, 20));
    if (!t || !safeEq(t.code, str(b.code, 20))) throw httpErr(404, 'ID ou código inválido');
    return json(res, 200, pub(t));
  }

  if (m === 'POST' && p === '/ticket/reply') {
    if (limited('r:' + ip, 20, 3600e3)) throw httpErr(429, 'Demasiadas mensagens seguidas. Tenta mais tarde.');
    const b = await body(req), t = findT(str(b.id, 20));
    if (!t || !safeEq(t.code, str(b.code, 20))) throw httpErr(404, 'ID ou código inválido');
    if (t.status === 'fechado') throw httpErr(400, 'Este ticket está fechado.');
    const text = str(b.text, 1500);
    if (!text) throw httpErr(400, 'Escreve uma resposta.');
    if ((t.replies || []).length >= 100) throw httpErr(400, 'Este ticket atingiu o limite de mensagens.');
    const r = { text, from: 'user', date: new Date().toISOString(), links: cleanLinks(b.links), imgs: cleanImgs(b.imgs) };
    (t.replies = t.replies || []).push(r); save('tickets');
    try { notifyDiscord('reply', t, text, r); } catch (e) {}
    return json(res, 200, { ok: true });
  }

  // tickets do utilizador com login Discord (devolve o code: só o dono verificado o recebe)
  if (m === 'GET' && p === '/my/tickets') {
    const uid = await discordUser(req, ip);
    if (!uid) throw httpErr(401, 'Entra com o Discord para ver os teus tickets.');
    return json(res, 200, DB.tickets.filter(t => t.uid === uid).map(t => ({ ...pub(t), code: t.code })));
  }

  // admin
  if (m === 'GET' && p === '/tickets') { admin(); return json(res, 200, DB.tickets.map(({ code, ...t }) => t)); }

  if (m === 'PATCH' && seg[0] === 'tickets' && seg.length === 2) {
    admin(); const t = findT(seg[1]); if (!t) throw httpErr(404, 'Ticket não encontrado');
    const b = await body(req, 1e4);
    if ('status' in b) { if (!STATUS.includes(b.status)) throw httpErr(400, 'Estado inválido'); t.status = b.status; }
    if ('acceptedAt' in b) { if (!Number.isFinite(b.acceptedAt)) throw httpErr(400, 'Valor inválido'); t.acceptedAt = b.acceptedAt; }
    if ('fila' in b) { if (!['edits', 'thumbs'].includes(b.fila)) throw httpErr(400, 'Fila inválida'); t.fila = b.fila; }
    save('tickets'); return json(res, 200, { ok: true });
  }

  if (m === 'POST' && seg[0] === 'tickets' && seg[2] === 'reply' && seg.length === 3) {
    admin(); const t = findT(seg[1]); if (!t) throw httpErr(404, 'Ticket não encontrado');
    const text = str((await body(req, 1e5)).text, 1500); if (!text) throw httpErr(400, 'Escreve uma resposta.');
    (t.replies = t.replies || []).push({ text, date: new Date().toISOString() }); save('tickets'); return json(res, 200, { ok: true });
  }

  if (m === 'DELETE' && seg.length === 2 && COLS.includes(seg[0])) {
    admin(); const a = DB[seg[0]], i = a.findIndex(x => x.id === seg[1]);
    if (i < 0) throw httpErr(404, 'Não encontrado');
    a.splice(i, 1); save(seg[0]); return json(res, 200, { ok: true });
  }

  if (m === 'POST' && p === '/works') {
    admin(); const b = await body(req, 1e5);
    const w = { id: newId(), date: new Date().toISOString(), title: noTags(str(b.title, 80)), author: noTags(str(b.author, 60)) || 'Cliente',
      cat: ['edits', 'previews'].includes(b.cat) ? b.cat : 'edits', views: Number.isFinite(b.views) && b.views >= 0 ? Math.floor(b.views) : 0, url: str(b.url, 200), thumb: str(b.thumb, 200) };
    if (!w.title) throw httpErr(400, 'Põe um título.');
    if (!((YT.test(w.url) && YTT.test(w.thumb)) || (ST.test(w.url) && STT.test(w.thumb)))) throw httpErr(400, 'Link inválido. Usa um link do YouTube ou Streamable.');
    DB.works.unshift(w); save('works'); return json(res, 200, { id: w.id });
  }

  if (m === 'POST' && p === '/thumbs') {
    admin(); const b = await body(req);
    const img = typeof b.image === 'string' ? b.image : '', title = noTags(str(b.title, 80));
    if (!title) throw httpErr(400, 'Põe um título.');
    if (img.length > 2.5e6 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img)) throw httpErr(400, 'Imagem inválida ou demasiado grande.');
    const h = { id: newId(), date: new Date().toISOString(), title, year: Number.isFinite(b.year) ? Math.floor(b.year) : new Date().getFullYear(), thumb: img };
    DB.thumbs.unshift(h); save('thumbs'); return json(res, 200, { id: h.id });
  }

  if (m === 'POST' && p === '/partners') {
    admin(); const b = await body(req, 1e5), code = str(b.code, 32);
    if (!/^[\w-]{2,32}$/.test(code)) throw httpErr(400, 'Link de convite inválido.');
    if (DB.partners.some(x => x.code === code)) throw httpErr(409, 'Esta parceria já foi adicionada.');
    const cdn = v => (typeof v === 'string' && v.startsWith('https://cdn.discordapp.com/') && v.length < 300) ? v : '';
    const n = v => Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
    const w = { id: newId(), date: new Date().toISOString(), code, link: 'https://discord.gg/' + code, name: str(b.name, 100) || 'Servidor', icon: cdn(b.icon), banner: cdn(b.banner), desc: str(b.desc, 300), online: n(b.online), members: n(b.members) };
    DB.partners.unshift(w); save('partners'); return json(res, 200, { id: w.id });
  }

  throw httpErr(404, 'Não encontrado');
}

/* ---------- página ---------- */
const INDEX = path.join(__dirname, 'index.html'); let cache = { mt: 0, raw: null, gz: null };
function sendIndex(req, res) {
  const st = fs.statSync(INDEX);
  if (st.mtimeMs !== cache.mt) { const raw = fs.readFileSync(INDEX); cache = { mt: st.mtimeMs, raw, gz: zlib.gzipSync(raw) }; }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Vary': 'Accept-Encoding' };
  if (gz) h['Content-Encoding'] = 'gzip';
  res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : (gz ? cache.gz : cache.raw));
}

const server = http.createServer(async (req, res) => {
  try {
    const p = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/';
    if (p === '/healthz') return json(res, 200, { ok: true });
    if (p.startsWith('/api/')) return await api(req, res, req.method, p.slice(4));
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (p === '/' || p === '/index.html') return sendIndex(req, res);
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    }
    json(res, 404, { error: 'Não encontrado' });
  } catch (e) {
    if (e.status) return json(res, e.status, { error: e.message });
    console.error(e); json(res, 500, { error: 'Erro interno' });
  }
});

loadDB().then(() => server.listen(PORT, '0.0.0.0', () => {
  console.log('Kappa a correr na porta ' + PORT + ' · dados: ' + (pg ? 'Postgres' : DATA_FILE) + ' · webhook: ' + (process.env.DISCORD_WEBHOOK ? 'ligado' : 'desligado'));
})).catch(e => { console.error('Falha a arrancar:', e.message); process.exit(1); });
