'use strict';
// Servidor do hub para o tablet (Termux). Só usa módulos incluídos no Node.
// - entrega a página e guarda tarefas, recados e definições em dados.json
// - fala com o aspirador Roborock/Xiaomi pela rede de casa (protocolo miIO, UDP 54321)
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const crypto = require('crypto'), dgram = require('dgram'), { execFile } = require('child_process');

const PORT = +process.env.HUB_PORT || 8080;
const MIIO_PORT = +process.env.MIIO_PORT || 54321;
const DATA = process.env.HUB_DATA || path.join(__dirname, 'dados.json');
const REPO = process.env.HUB_REPO || 'guscp4/homehub';
const API = process.env.HUB_API || 'https://api.github.com', RAW = process.env.HUB_RAW || 'https://raw.githubusercontent.com';
const DAY_START = 4; // o dia das tarefas muda às 4h

/* ---------- Dados ---------- */
const DEF = {
  tasks: ['Comprimido da manhã', 'Comprimido da noite'],
  done: { day: '', items: {} }, notes: [],
  set: { city: 'Lisboa', lat: 38.7167, lon: -9.1333, night: true, kwhPrice: 0.16, cycleDay: 1, rest: 1 },
  vac: { ip: '', token: '', did: 0 }
};
let db = JSON.parse(JSON.stringify(DEF));
if (fs.existsSync(DATA)) {
  try {
    const d = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    db = Object.assign(db, d, { set: Object.assign(db.set, d.set), vac: Object.assign(db.vac, d.vac) });
  } catch (e) {
    // Nunca apagar dados: guarda o ficheiro estragado ao lado e começa de novo
    fs.renameSync(DATA, DATA + '.estragado-' + Date.now());
    console.error('dados.json ilegível, guardado à parte');
  }
}
function save() {
  fs.writeFileSync(DATA + '.tmp', JSON.stringify(db, null, 1), { mode: 0o600 });
  fs.renameSync(DATA + '.tmp', DATA);
}
const pad = n => String(n).padStart(2, '0');
function taskDay() {
  const d = new Date(); d.setHours(d.getHours() - DAY_START);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
function today() { if (db.done.day !== taskDay()) { db.done = { day: taskDay(), items: {} }; save(); } }
function pub() {
  today();
  // A chave do aspirador nunca sai do servidor
  return { v: VERSION, tasks: db.tasks, done: db.done, notes: db.notes, set: db.set, vac: { ip: db.vac.ip, ready: !!db.vac.token } };
}

const bad = m => Object.assign(new Error(m), { status: 400 });
const clamp = (v, a, b, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
const OPS = {
  // "day" impede que um visto enviado com atraso conte para o dia errado
  task(o) {
    today();
    if (o.day !== db.done.day || !db.tasks.includes(o.name)) return;
    if (!o.on) delete db.done.items[o.name];
    else if (!Object.hasOwn(db.done.items, o.name)) db.done.items[o.name] = /^\d\d:\d\d$/.test(o.at) ? o.at : '--:--';
  },
  addNote(o) {
    const id = String(o.id || '').slice(0, 40), text = String(o.text || '').trim().slice(0, 300);
    if (!id || !text) throw bad('Recado vazio');
    if (!db.notes.some(n => n.id === id)) db.notes.push({ id, text, at: clamp(o.at, 0, 8.64e15, Date.now()) });
    db.notes = db.notes.slice(-200);
  },
  delNote(o) { db.notes = db.notes.filter(n => n.id !== o.id); },
  settings(o) {
    const s = o.set || {}, c = db.set, token = String(o.vacToken || '').trim().toLowerCase(), ip = String(o.vacIp || '').trim();
    if (token && !/^[0-9a-f]{32}$/.test(token)) throw bad('A chave do aspirador tem 32 caracteres (0-9, a-f)');
    if (ip && !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw bad('Endereço do aspirador inválido');
    db.tasks = [...new Set((o.tasks || []).map(t => String(t).trim().slice(0, 60)).filter(Boolean))].slice(0, 20);
    db.set = {
      city: String(s.city || c.city).slice(0, 60), lat: clamp(s.lat, -90, 90, c.lat), lon: clamp(s.lon, -180, 180, c.lon),
      night: !!s.night, kwhPrice: clamp(s.kwhPrice, 0, 10, c.kwhPrice), cycleDay: Math.round(clamp(s.cycleDay, 1, 31, 1)),
      rest: s.rest === undefined ? c.rest : clamp(s.rest, 0, 120, c.rest)
    };
    if (token && token !== db.vac.token) { db.vac.token = token; db.vac.did = 0; }
    db.vac.ip = ip;
    robot = null; cache = null;
  }
};

/* ---------- Aspirador (miIO) ---------- */
const md5 = (...b) => crypto.createHash('md5').update(Buffer.concat(b)).digest();
const HELLO = Buffer.concat([Buffer.from('21310020', 'hex'), Buffer.alloc(28, 0xff)]);
let robot = null;                   // { ip, did, stamp, at }
let msgId = Math.floor(Math.random() * 9000) + 1;
let cache = null, line = Promise.resolve();

function udp(ip, packet, ms, accept) {
  return new Promise((ok, fail) => {
    const s = dgram.createSocket('udp4');
    const end = (f, v) => { clearTimeout(t); try { s.close(); } catch (e) {} f(v); };
    const t = setTimeout(() => end(fail, new Error('O aspirador não responde')), ms);
    s.on('error', () => end(fail, new Error('Sem rede')));
    s.on('message', (m, r) => { let v; try { v = accept(m, r); } catch (e) { return end(fail, e); } if (v !== undefined) end(ok, v); });
    s.bind(0, () => {
      if (ip === '255.255.255.255') s.setBroadcast(true);
      s.send(packet, MIIO_PORT, ip, e => { if (e) end(fail, new Error('Sem rede')); });
    });
  });
}
// Depois da primeira ligação só aceita o mesmo aparelho: outros Xiaomi da casa também respondem
const hello = ip => udp(ip, HELLO, 2500, (m, r) => m.length >= 32 && m.readUInt16BE(0) === 0x2131 && (!db.vac.did || m.readUInt32BE(8) === db.vac.did)
  ? { ip: r.address, did: m.readUInt32BE(8), stamp: m.readUInt32BE(12), at: Date.now() } : undefined);

async function send(method, params) {
  const token = Buffer.from(db.vac.token, 'hex'), key = md5(token), iv = md5(key, token);
  if (!robot || Date.now() - robot.at > 60000) {
    robot = null;
    // Sem endereço, ou se o router o mudou, procura o aspirador na rede
    try { robot = await hello(db.vac.ip || '255.255.255.255'); }
    catch (e) { if (!db.vac.ip) throw e; robot = await hello('255.255.255.255'); }
  }
  const id = msgId = msgId % 9999 + 1;
  const c = crypto.createCipheriv('aes-128-cbc', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify({ id, method, params }) + '\0'), c.final()]);
  const head = Buffer.alloc(16);
  head.writeUInt16BE(0x2131, 0); head.writeUInt16BE(32 + body.length, 2); head.writeUInt32BE(robot.did, 8);
  head.writeUInt32BE((robot.stamp + Math.floor((Date.now() - robot.at) / 1000) + 1) >>> 0, 12);
  try {
    const out = await udp(robot.ip, Buffer.concat([head, md5(head, token, body), body]), 4000, m => {
      if (m.length <= 32) return undefined;
      let r;
      try {
        const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
        r = JSON.parse(Buffer.concat([d.update(m.subarray(32)), d.final()]).toString().replace(/\0+$/, ''));
      } catch (e) { throw new Error('Chave do aspirador errada'); }
      if (r.id !== id) return undefined;
      if (r.error) throw new Error('O aspirador recusou o pedido');
      return r.result;
    });
    if (db.vac.did !== robot.did) { db.vac.did = robot.did; save(); }
    return out;
  } catch (e) {
    robot = null;
    throw e.message === 'O aspirador não responde' ? new Error('Sem resposta. Confirma a chave') : e;
  }
}
// Um pedido de cada vez, para as respostas não se misturarem
const call = (m, p) => (line = line.catch(() => {}).then(() => send(m, p || [])));

const STATES = {
  1: 'cleaning', 4: 'cleaning', 5: 'cleaning', 7: 'cleaning', 11: 'cleaning', 16: 'cleaning', 17: 'cleaning', 18: 'cleaning',
  6: 'returning', 15: 'returning', 8: 'docked', 100: 'docked', 2: 'idle', 3: 'idle', 10: 'paused', 9: 'error', 12: 'error',
  13: 'unavailable', 14: 'updating', 101: 'unavailable'
};
async function vacStatus() {
  if (cache && Date.now() - cache.at < 5000) return cache.v;
  // Uma segunda tentativa, porque no Wi-Fi perdem-se pacotes
  const r = (await call('get_status').catch(() => call('get_status')))[0];
  const v = { state: STATES[r.state] || 'unknown', battery: r.battery, error: r.error_code || 0, code: r.state, partial: r.in_cleaning };
  cache = { at: Date.now(), v };
  return v;
}
async function vacCmd(c) {
  const M = { pause: ['app_pause'], return_to_base: ['app_charge'], locate: ['find_me', ['']] };
  if (c === 'start') {
    cache = null;
    const s = await vacStatus();
    // Em pausa a meio de uma zona ou divisão: continua essa, em vez de limpar a casa toda
    M.start = [s.state === 'paused' && s.partial === 2 ? 'resume_zoned_clean' : s.state === 'paused' && s.partial === 3 ? 'resume_segment_clean' : 'app_start'];
  }
  if (!Object.hasOwn(M, c)) throw bad('Pedido desconhecido');
  await call(...M[c]);
  cache = null;
}

/* ---------- Atualizações (GitHub) ---------- */
const here = f => path.join(__dirname, f);
const VERSION = JSON.parse(fs.readFileSync(here('versao.json'), 'utf8')).versao;
const PARTS = ['server.js', 'index.html', 'sw.js', 'manifest.json', 'icon.svg', 'arrancar.sh'];
let updating = false;
async function get(url) {
  let r;
  try { r = await fetch(url, { signal: AbortSignal.timeout(20000) }); } catch (e) { throw new Error('Sem ligação ao GitHub'); }
  if (!r.ok) throw new Error('O GitHub respondeu ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}
async function latest() {
  // Usa um commit fixo, para todos os ficheiros serem da mesma versão
  const sha = JSON.parse(await get(`${API}/repos/${REPO}/commits/main`)).sha;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Resposta inesperada do GitHub');
  const base = `${RAW}/${REPO}/${sha}/`, raw = await get(base + 'versao.json');
  return { base, raw, info: JSON.parse(raw) };
}
async function update() {
  if (updating) throw bad('Já está a atualizar');
  updating = true;
  try {
    const { base, raw, info } = await latest();
    if (!(info.versao > VERSION)) throw bad('Já tens a versão mais recente');
    const tmp = here('novo'), old = here('anterior');
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp);
    for (const f of PARTS) {
      const d = await get(base + f);
      if (crypto.createHash('sha256').update(d).digest('hex') !== info.ficheiros[f]) throw new Error('A transferência veio incompleta (' + f + ')');
      fs.writeFileSync(path.join(tmp, f), d);
    }
    fs.writeFileSync(path.join(tmp, 'versao.json'), raw);
    await new Promise((ok, fail) => execFile(process.execPath, ['--check', path.join(tmp, 'server.js')], e => e ? fail(new Error('A versão nova tem um erro')) : ok()));
    const all = PARTS.concat('versao.json');
    fs.rmSync(old, { recursive: true, force: true }); fs.mkdirSync(old);
    for (const f of all) fs.copyFileSync(here(f), path.join(old, f));
    fs.writeFileSync(here('a-testar'), String(info.versao));
    try { for (const f of all) fs.renameSync(path.join(tmp, f), here(f)); }
    catch (e) {
      // Troca interrompida a meio: repõe tudo, para não misturar versões
      for (const f of all) try { fs.copyFileSync(path.join(old, f), here(f)); } catch (e2) {}
      fs.rmSync(here('a-testar'), { force: true });
      throw new Error('Não foi possível trocar os ficheiros');
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    // Ao sair, o arrancar.sh volta a ligar o servidor já com a versão nova
    setTimeout(() => process.exit(0), 500);
  } catch (e) { updating = false; throw e; }
}
// Ao fim de 20 s a correr, a versão nova é dada como boa
setTimeout(() => fs.rmSync(here('a-testar'), { force: true }), 20000);

/* ---------- HTTP ---------- */
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'], '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'], '/icon.svg': ['icon.svg', 'image/svg+xml']
};
function readBody(req) {
  return new Promise((ok, fail) => {
    const parts = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > 100000) { fail(bad('Pedido demasiado grande')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(parts).toString() || '{}')); } catch (e) { fail(bad('Pedido inválido')); } });
    req.on('error', fail);
  });
}
async function route(req, res) {
  const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  try {
    // Só aceita acesso por localhost ou IP, e escritas feitas pela própria página.
    // Impede que um site qualquer, aberto num aparelho da casa, mexa no hub.
    if (!/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?$/.test(req.headers.host || '')) return json(403, { error: 'Endereço não permitido' });
    const url = req.url.split('?')[0];
    if (req.method === 'POST' && req.headers['x-hub'] !== '1') return json(403, { error: 'Pedido não permitido' });
    if (req.method === 'GET' && Object.hasOwn(FILES, url)) {
      const [f, type] = FILES[url];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(__dirname, f)));
    }
    if (req.method === 'GET' && url === '/api/state') return json(200, pub());
    if (req.method === 'POST' && url === '/api/op') {
      const o = await readBody(req);
      if (!o || !Object.hasOwn(OPS, o.op)) throw bad('Pedido desconhecido');
      OPS[o.op](o); save();
      return json(200, pub());
    }
    if (req.method === 'GET' && url === '/api/version') {
      const { info } = await latest();
      return json(200, { atual: VERSION, nova: info.versao, notas: String(info.notas || '') });
    }
    if (req.method === 'POST' && url === '/api/update') { await update(); return json(200, {}); }
    if (url === '/api/vac') {
      if (!db.vac.token) throw bad('Por ligar');
      if (req.method === 'GET') return json(200, await vacStatus());
      if (req.method === 'POST') { await vacCmd((await readBody(req)).cmd); return json(200, {}); }
    }
    json(404, { error: 'Não encontrado' });
  } catch (e) { if (!res.headersSent) json(e.status || 502, { error: e.message }); }
}
http.createServer(route).on('error', e => {
  console.error(e.message);
  process.exit(e.code === 'EADDRINUSE' ? 98 : 1); // 98: já está a correr
}).listen(PORT, '0.0.0.0', () => {
  console.log('Hub ligado em http://localhost:' + PORT);
  // Em alguns Android a lista de redes está bloqueada
  try { for (const l of Object.values(os.networkInterfaces())) for (const a of l) if (a.family === 'IPv4' && !a.internal) console.log('Noutros aparelhos: http://' + a.address + ':' + PORT); } catch (e) {}
});
