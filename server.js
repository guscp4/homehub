'use strict';
// Servidor do hub para o tablet (Termux). Só usa módulos incluídos no Node.
// - entrega a página e guarda tarefas, recados e definições em dados.json
// - fala com o aspirador e o dispensador de comida Xiaomi pela rede de casa (protocolo miIO, UDP 54321)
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
  done: { day: '', items: {} }, notes: [], buy: [], // buy: lista de compras, { id, text }
  set: { city: 'Lisboa', lat: 38.7167, lon: -9.1333, night: true, kwhPrice: 0.16, cycleDay: 1 },
  vac: { ip: '', token: '', did: 0 },
  food: { ip: '', token: '', did: 0, model: '' },
  sp: { id: '', refresh: '', here: '' }, // Spotify; "here" é o nome que ele dá a este tablet
  fed: { day: '', n: 0, at: 0, unsure: false } // porções dadas hoje pelo hub
};
let db = JSON.parse(JSON.stringify(DEF));
if (fs.existsSync(DATA)) {
  try {
    const d = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    db = Object.assign(db, d, { set: Object.assign(db.set, d.set), vac: Object.assign(db.vac, d.vac), food: Object.assign(db.food, d.food), sp: Object.assign(db.sp, d.sp) });
  } catch (e) {
    // Nunca apagar dados: guarda o ficheiro estragado ao lado e começa de novo
    fs.renameSync(DATA, DATA + '.estragado-' + Date.now());
    console.error('dados.json ilegível, guardado à parte');
  }
  if (!Array.isArray(db.buy)) db.buy = [];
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
function fedToday() {
  const d = new Date(), k = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  if (db.fed.day !== k) { db.fed = { day: k, n: 0, at: 0, unsure: false }; save(); }
  return db.fed;
}
function pub() {
  today();
  // As chaves dos aparelhos nunca saem do servidor
  return { v: VERSION, tasks: db.tasks, done: db.done, notes: db.notes, buy: db.buy, addr: lanAddr, set: db.set, vac: { ip: db.vac.ip, ready: !!db.vac.token },
    food: { ip: db.food.ip, ready: !!db.food.token, model: db.food.model }, fed: fedToday(),
    sp: { id: db.sp.id, ready: !!db.sp.refresh, play: !!db.sp.play, pod: !!db.sp.pod } };
}

const bad = m => Object.assign(new Error(m), { status: 400 });
const clamp = (v, a, b, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
function readToken(v, who) {
  v = String(v || '').trim().toLowerCase();
  if (v && !/^[0-9a-f]{32}$/.test(v)) throw bad('A chave ' + who + ' tem 32 caracteres (0-9, a-f)');
  return v;
}
function readIp(v, who) {
  v = String(v || '').trim();
  if (v && !/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) throw bad('Endereço ' + who + ' inválido');
  return v;
}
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
  buyAdd(o) {
    for (const x of Array.isArray(o.items) ? o.items.slice(0, 100) : []) {
      const id = String((x && x.id) || '').slice(0, 40), text = String((x && x.text) || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      if (id && text && db.buy.length < 300 && !db.buy.some(b => b.id === id)) db.buy.push({ id, text });
    }
  },
  // Só apaga o que a pessoa viu: o que outro aparelho juntou entretanto fica
  buyDel(o) { const ids = Array.isArray(o.ids) ? o.ids : []; db.buy = db.buy.filter(b => !ids.includes(b.id)); },
  delNote(o) { db.notes = db.notes.filter(n => n.id !== o.id); },
  settings(o) {
    const s = o.set || {}, c = db.set;
    const token = readToken(o.vacToken, 'do aspirador'), ip = readIp(o.vacIp, 'do aspirador');
    const fToken = readToken(o.foodToken, 'do dispensador'), fIp = readIp(o.foodIp, 'do dispensador');
    const spId = o.spId === undefined ? db.sp.id : String(o.spId).trim().toLowerCase();
    if (spId && !/^[0-9a-f]{32}$/.test(spId)) throw bad('O Client ID do Spotify tem 32 caracteres (0-9, a-f)');
    db.tasks = [...new Set((o.tasks || []).map(t => String(t).trim().slice(0, 60)).filter(Boolean))].slice(0, 20);
    db.set = {
      city: String(s.city || c.city).slice(0, 60), lat: clamp(s.lat, -90, 90, c.lat), lon: clamp(s.lon, -180, 180, c.lon),
      night: !!s.night, kwhPrice: clamp(s.kwhPrice, 0, 10, c.kwhPrice), cycleDay: Math.round(clamp(s.cycleDay, 1, 31, 1))
    };
    if (token && token !== db.vac.token) { db.vac.token = token; db.vac.did = 0; }
    db.vac.ip = ip;
    if (fToken && fToken !== db.food.token) Object.assign(db.food, { token: fToken, did: 0, model: '' });
    if (o.foodIp !== undefined) db.food.ip = fIp;
    if (spId !== db.sp.id) { db.sp = { id: spId, refresh: '', here: db.sp.here }; spReset(); }
    vacuum.reset(); feeder.reset(); cache = null; foodCache = null;
  }
};

/* ---------- Aparelhos Xiaomi (miIO) ---------- */
const md5 = (...b) => crypto.createHash('md5').update(Buffer.concat(b)).digest();
const HELLO = Buffer.concat([Buffer.from('21310020', 'hex'), Buffer.alloc(28, 0xff)]);
let msgId = Math.floor(Math.random() * 9000) + 1;

// "name" aparece nas mensagens; "cfg" é o registo { ip, token, did } em db
function device(name, cfg) {
  const SILENT = name + ' não responde';
  let link = null, line = Promise.resolve(); // link: { ip, did, stamp, at }

  function udp(ip, packet, ms, accept) {
    return new Promise((ok, fail) => {
      const s = dgram.createSocket('udp4');
      const end = (f, v) => { clearTimeout(t); try { s.close(); } catch (e) {} f(v); };
      const t = setTimeout(() => end(fail, new Error(SILENT)), ms);
      s.on('error', () => end(fail, new Error('Sem rede')));
      s.on('message', (m, r) => { let v; try { v = accept(m, r); } catch (e) { return end(fail, e); } if (v !== undefined) end(ok, v); });
      s.bind(0, () => {
        if (ip === '255.255.255.255') s.setBroadcast(true);
        s.send(packet, MIIO_PORT, ip, e => { if (e) end(fail, new Error('Sem rede')); });
      });
    });
  }
  // Depois da primeira ligação só aceita o mesmo aparelho: outros Xiaomi da casa também respondem
  const hello = ip => udp(ip, HELLO, 2500, (m, r) => m.length >= 32 && m.readUInt16BE(0) === 0x2131 && (!cfg().did || m.readUInt32BE(8) === cfg().did)
    ? { ip: r.address, did: m.readUInt32BE(8), stamp: m.readUInt32BE(12), at: Date.now() } : undefined);

  async function send(method, params, ms) {
    const c = cfg(), token = Buffer.from(c.token, 'hex'), key = md5(token), iv = md5(key, token);
    if (!link || Date.now() - link.at > 60000) {
      link = null;
      // Sem endereço, ou se o router o mudou, procura o aparelho na rede
      try { link = await hello(c.ip || '255.255.255.255'); }
      catch (e) { if (!c.ip || !c.did) throw e; link = await hello('255.255.255.255'); }
    }
    const l = link, id = msgId = msgId % 9999 + 1;
    const x = crypto.createCipheriv('aes-128-cbc', key, iv);
    const body = Buffer.concat([x.update(JSON.stringify({ id, method, params }) + '\0'), x.final()]);
    const head = Buffer.alloc(16);
    head.writeUInt16BE(0x2131, 0); head.writeUInt16BE(32 + body.length, 2); head.writeUInt32BE(l.did, 8);
    head.writeUInt32BE((l.stamp + Math.floor((Date.now() - l.at) / 1000) + 1) >>> 0, 12);
    try {
      const out = await udp(l.ip, Buffer.concat([head, md5(head, token, body), body]), ms || 4000, m => {
        if (m.length <= 32) return undefined;
        let r;
        try {
          const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
          r = JSON.parse(Buffer.concat([d.update(m.subarray(32)), d.final()]).toString().replace(/\0+$/, ''));
        } catch (e) { throw new Error('Chave errada'); }
        if (r.id !== id) return undefined;
        if (r.error) throw new Error(name + ' recusou o pedido');
        return r.result;
      });
      if (c.did !== l.did) { c.did = l.did; save(); }
      return out;
    } catch (e) {
      link = null;
      // "sent": o pedido saiu, mas não se sabe se foi cumprido
      throw e.message === SILENT ? Object.assign(new Error('Sem resposta. Confirma a chave'), { sent: true }) : e;
    }
  }
  return {
    // Um pedido de cada vez, para as respostas não se misturarem
    call: (m, p, ms) => (line = line.catch(() => {}).then(() => send(m, p || [], ms))),
    reset() { link = null; }
  };
}
const vacuum = device('O aspirador', () => db.vac), feeder = device('O dispensador', () => db.food);

/* ---------- Aspirador ---------- */
let cache = null;
const STATES = {
  1: 'cleaning', 4: 'cleaning', 5: 'cleaning', 7: 'cleaning', 11: 'cleaning', 16: 'cleaning', 17: 'cleaning', 18: 'cleaning',
  6: 'returning', 15: 'returning', 8: 'docked', 100: 'docked', 2: 'idle', 3: 'idle', 10: 'paused', 9: 'error', 12: 'error',
  13: 'unavailable', 14: 'updating', 101: 'unavailable'
};
async function vacStatus() {
  if (cache && Date.now() - cache.at < 5000) return cache.v;
  // Uma segunda tentativa, porque no Wi-Fi perdem-se pacotes
  const r = (await vacuum.call('get_status').catch(() => vacuum.call('get_status')))[0];
  const v = { state: STATES[r.state] || 'unknown', battery: r.battery, error: r.error_code || 0, code: r.state, partial: r.in_cleaning, secs: r.clean_time };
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
  await vacuum.call(...M[c]);
  cache = null;
}

/* ---------- Dispensador de comida ---------- */
const PORTIONS = 4;
// Cada modelo tem comandos próprios. Números "serviço.propriedade" de miot-spec.org.
// level: 0 normal, 1 a acabar, 2 vazio. "arg" é o parâmetro das porções.
const FEEDERS = {
  'mmgg.feeder.petfeeder': { old: true },
  'mmgg.feeder.fi1': { level: [2, 6], arg: 5, plan: true }, 'mmgg.feeder.inland': { level: [2, 6], arg: 5, plan: true },
  'xiaomi.feeder.iv2001': { level: [2, 6], stuck: [2, 10], eaten: [2, 18], arg: 8, target: [2, 7] },
  'xiaomi.feeder.pi2001': { level: [2, 6], stuck: [2, 10], eaten: [2, 18], arg: 8, target: [2, 7] },
  'xiaomi.feeder.iv2002': { level: [2, 6], stuck: [2, 11], arg: 5 }
};
let foodCache = null, feeding = false;
const ask = (m, p) => feeder.call(m, p).catch(() => feeder.call(m, p)); // só para leituras
async function feederModel() {
  if (!db.food.model) { db.food.model = String((await ask('miIO.info')).model || ''); save(); }
  if (!Object.hasOwn(FEEDERS, db.food.model)) throw new Error('Modelo ainda não suportado: ' + db.food.model);
  return FEEDERS[db.food.model];
}
async function prop(p) {
  if (!p) return undefined;
  const r = (await ask('get_properties', [{ did: p.join('-'), siid: p[0], piid: p[1] }]))[0];
  return r && !r.code ? r.value : undefined;
}
// Horário automático, em duas páginas de 5 refeições: "id,hora,minuto,porções,estado" repetido.
// Estado: 0 saiu, 1 falhou, 254 a sair, 255 por sair. Volta a 255 à meia-noite do aparelho.
async function mealPlan() {
  const meals = {};
  for (const page of [0, 1]) {
    const r = await ask('action', { did: 'horario', siid: 5, aiid: 6, in: [{ piid: 11, value: page }] });
    const n = String((r && r.out && (r.out[0] && r.out[0].value !== undefined ? r.out[0].value : r.out[0])) || '').split(',').map(Number);
    if (n.length < 5 || n.length % 5 || !n.every(Number.isInteger)) throw new Error('Horário ilegível');
    for (let i = 0; i < n.length; i += 5) if (n[i + 1] < 24 && n[i + 2] < 60 && n[i + 3] <= 30) meals[n[i]] = { n: n[i + 3], st: n[i + 4] };
  }
  const all = Object.values(meals);
  return { auto: all.filter(m => m.st === 0).reduce((t, m) => t + m.n, 0), failed: all.filter(m => m.st === 1).length };
}
async function foodStatus() {
  if (foodCache && Date.now() - foodCache.at < 20000) return foodCache.v;
  const m = await feederModel(), v = {};
  if (m.old) v.level = (await ask('getprops'))[0];
  else { v.level = await prop(m.level); v.stuck = !!(await prop(m.stuck)); v.eaten = await prop(m.eaten); }
  // Sem horário legível, o hub mostra só as porções que ele próprio deu
  if (m.plan) try { Object.assign(v, await mealPlan()); } catch (e) {}
  v.day = fedToday().day;
  foodCache = { at: Date.now(), v };
  return v;
}
async function feed() {
  if (feeding || Date.now() - fedToday().at < 15000) throw bad('Já saiu comida agora mesmo');
  feeding = true;
  try {
    const m = await feederModel();
    // Nestes modelos a quantidade manual predefinida pode ser maior: fica igual à pedida
    if (m.target) await feeder.call('set_properties', [{ did: 'alvo', siid: m.target[0], piid: m.target[1], value: PORTIONS }]).catch(() => {});
    // Enviado uma única vez. Repetir sem certeza podia dar comida a dobrar.
    let r;
    try {
      r = m.old ? await feeder.call('outfood', [PORTIONS], 8000)
        : await feeder.call('action', { did: 'comida', siid: 2, aiid: 1, in: [{ piid: m.arg, value: PORTIONS }] }, 8000);
    } catch (e) {
      if (!e.sent) throw e;
      Object.assign(fedToday(), { at: Date.now(), unsure: true }); save();
      throw new Error('Sem confirmação. Vê a taça antes de repetir');
    }
    if (m.old ? !(r && r[0] === 'ok') : !r || r.code) throw new Error('O dispensador recusou o pedido');
    const f = fedToday();
    Object.assign(f, { n: f.n + PORTIONS, at: Date.now(), unsure: false }); save();
  } finally { feeding = false; foodCache = null; }
}

/* ---------- Spotify ---------- */
const SP_API = process.env.HUB_SP_API || 'https://api.spotify.com/v1', SP_ACC = process.env.HUB_SP_ACC || 'https://accounts.spotify.com';
// O Spotify só aceita http com este endereço exato, por isso a autorização faz-se no próprio tablet
const SP_BACK = 'http://127.0.0.1:' + PORT + '/spotify';
const SP_SCOPE = 'user-read-playback-state user-modify-playback-state playlist-read-private playlist-read-collaborative streaming user-read-email user-read-private user-library-read user-read-playback-position';
const HUB_NAME = 'Hub de casa'; // o leitor que a página do tablet abre
const wait = ms => new Promise(r => setTimeout(r, ms));
let spLogin = null, spToken = null, spRefresh = null, spCache = null, spWait = 0;
function spReset() { spToken = null; spRefresh = null; spCache = null; }
async function spFetch(url, opt) {
  try { return await fetch(url, Object.assign({ signal: AbortSignal.timeout(12000) }, opt)); }
  catch (e) { throw new Error('Sem ligação ao Spotify'); }
}
function spStart(host) {
  if (!db.sp.id) throw bad('Falta o Client ID');
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) throw bad('Faz isto no próprio tablet');
  spLogin = { state: crypto.randomBytes(16).toString('hex'), verifier: crypto.randomBytes(48).toString('base64url'), host, id: db.sp.id };
  return SP_ACC + '/authorize?' + new URLSearchParams({
    client_id: db.sp.id, response_type: 'code', redirect_uri: SP_BACK, scope: SP_SCOPE, state: spLogin.state,
    code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(spLogin.verifier).digest('base64url')
  });
}
async function spTokens(form) {
  const id = db.sp.id;
  const r = await spFetch(SP_ACC + '/api/token', { method: 'POST', body: new URLSearchParams(Object.assign({ client_id: id }, form)) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) {
    // Autorização expirada ou retirada
    if (d.error === 'invalid_grant' && form.grant_type === 'refresh_token' && db.sp.refresh === form.refresh_token) { db.sp.refresh = ''; save(); }
    throw new Error(d.error === 'invalid_grant' ? 'Volta a ligar o Spotify' : 'O Spotify recusou a ligação');
  }
  if (id !== db.sp.id) throw new Error('Volta a ligar o Spotify'); // o Client ID mudou entretanto
  // Autorizações antigas não deixam o hub tocar, só comandar
  if (typeof d.scope === 'string') {
    const has = d.scope.split(' ');
    db.sp.play = has.includes('streaming'); db.sp.pod = has.includes('user-library-read'); // ver os podcasts guardados
  }
  if (d.refresh_token) { db.sp.refresh = d.refresh_token; save(); }
  spToken = { v: d.access_token, until: Date.now() + (d.expires_in - 60) * 1000 };
}
async function spBack(q) {
  const l = spLogin;
  if (!l || q.get('state') !== l.state) return null;
  spLogin = null;
  try {
    if (!q.get('code') || l.id !== db.sp.id) throw new Error('recusado');
    await spTokens({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: SP_BACK, code_verifier: l.verifier });
    spCache = null;
    return 'http://' + l.host + '/?spotify=ok';
  } catch (e) { return 'http://' + l.host + '/?spotify=erro'; }
}
async function spAuth() {
  if (Date.now() < spWait) throw new Error('O Spotify pediu para esperar um pouco');
  if (!db.sp.refresh) throw bad('Por ligar');
  if (!spToken || Date.now() > spToken.until) {
    // Uma renovação de cada vez: o Spotify pode trocar a chave a cada uma
    if (!spRefresh) { const p = spRefresh = spTokens({ grant_type: 'refresh_token', refresh_token: db.sp.refresh }).finally(() => { if (spRefresh === p) spRefresh = null; }); }
    await spRefresh;
  }
  return spToken.v;
}
async function sp(method, url, body, again) {
  const token = await spAuth();
  const r = await spFetch(SP_API + url, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401 && !again) { spToken = null; return sp(method, url, body, true); }
  if (r.status === 429) { spWait = Date.now() + Math.max(5, +r.headers.get('retry-after') || 30) * 1000; throw new Error('O Spotify pediu para esperar um pouco'); }
  const d = await r.json().catch(() => null);
  if (r.ok) return d;
  const why = (d && d.error && d.error.reason) || '';
  if (r.status === 404 && /\/me\/player/.test(url)) throw Object.assign(new Error('Nenhum aparelho com o Spotify aberto'), { status: 409 });
  if (r.status === 403) throw new Error(why === 'PREMIUM_REQUIRED' ? 'É preciso Spotify Premium' : url === '/me/player?additional_types=episode' ? 'Esta conta não está autorizada na app do Spotify' : 'O Spotify não permite isso agora');
  throw new Error('O Spotify respondeu ' + r.status);
}
// Volume do próprio tablet, pela app Termux:API. Sem a app, o comando fica preso: daí o tempo limite.
const VOL = (process.env.HUB_VOL || 'termux-volume').split('|');
let volMax = 15, volWait = 0;
function tabletVol(...args) {
  return new Promise((ok, fail) => {
    if (Date.now() < volWait) return fail(new Error('Falta o Termux:API'));
    execFile(VOL[0], VOL.slice(1).concat(args), { timeout: 4000, killSignal: 'SIGKILL' }, (e, out) => {
      if (e) { volWait = Date.now() + 30000; return fail(new Error('Falta o Termux:API')); }
      ok(out);
    });
  });
}
async function readVol() {
  const m = JSON.parse(await tabletVol()).find(x => x.stream === 'music');
  volMax = m.max_volume;
  return Math.round(m.volume / m.max_volume * 100);
}
const pic = (a, w) => { a = (a || []).filter(i => /^https:\/\//.test(i.url)); return (a.filter(i => i.width >= w).pop() || a[0] || { url: '' }).url; };
async function spNow() {
  if (spCache && Date.now() - spCache.at < 4000) return spCache.v;
  const d = await sp('GET', '/me/player?additional_types=episode'), v = { on: !!(d && d.device), playing: false };
  if (v.on) {
    const i = d.item;
    v.playing = !!d.is_playing; v.device = d.device.name || '';
    // Alguns aparelhos (iPhone, por exemplo) não deixam mudar o volume à distância
    v.hub = v.device === HUB_NAME;
    v.vol = d.device.supports_volume === false || typeof d.device.volume_percent !== 'number' ? null : d.device.volume_percent;
    if (v.hub) try { v.vol = await readVol(); v.here = true; } catch (e) {}
    else if (v.vol === null) {
      v.here = /^tablet$/i.test(d.device.type) || (!!v.device && v.device === db.sp.here);
      if (v.here) try { v.vol = await readVol(); } catch (e) { v.noApi = true; }
    }
    if (v.here && v.vol !== null) v.steps = volMax; // a barra usa os níveis que o tablet diz ter
    v.title = i ? i.name : d.currently_playing_type === 'ad' ? 'Anúncio' : '';
    v.by = i ? (i.artists || []).map(a => a.name).join(', ') || (i.show && i.show.name) || '' : '';
    v.img = i ? pic((i.album || i.show || i).images, 200) : '';
    // Para retomar mais tarde, quando o Spotify já não souber onde estava
    const last = { id: d.device.id || '', tab: !!(v.hub || v.here), ctx: (d.context && d.context.uri) || '', uri: (i && i.uri) || '', mix: !!d.shuffle_state };
    if (i && JSON.stringify(last) !== JSON.stringify(db.sp.last)) { db.sp.last = last; save(); }
    v.left = i && d.is_playing ? Math.max(0, i.duration_ms - d.progress_ms) : 0;
  }
  spCache = { at: Date.now(), v };
  return v;
}
async function spLists() {
  const [d, l] = await Promise.all([sp('GET', '/me/player/devices'), sp('GET', '/me/playlists?limit=50')]);
  return {
    devices: ((d && d.devices) || []).filter(x => x.id && !x.is_restricted).map(x => ({ id: x.id, name: x.name, on: x.is_active })),
    lists: ((l && l.items) || []).filter(Boolean).map(x => ({ uri: x.uri, name: x.name, n: (x.items || x.tracks || {}).total || 0, img: pic(x.images, 60) }))
  };
}
async function spShows() {
  const out = [];
  for (let from = 0; from < 200; from += 50) {
    const d = await sp('GET', '/me/shows?limit=50&offset=' + from);
    for (const x of (d && d.items) || []) if (x && x.show) out.push({ id: x.show.id, name: x.show.name, img: pic(x.show.images, 60) });
    if (!d || !d.next) break;
  }
  return { shows: out };
}
async function spEpisodes(q) {
  const id = q.get('id') || '', from = Number(q.get('from') || 0);
  if (!/^\w{1,40}$/.test(id) || !Number.isInteger(from) || from < 0) throw bad('Pedido desconhecido');
  const d = await sp('GET', '/shows/' + id + '/episodes?limit=30&offset=' + from);
  return {
    eps: ((d && d.items) || []).filter(x => x && x.is_playable !== false).map(x => {
      const r = x.resume_point || {};
      return { uri: x.uri, name: x.name, date: x.release_date || '', ms: x.duration_ms || 0, done: !!r.fully_played, pos: r.fully_played ? 0 : r.resume_position_ms || 0 };
    }),
    next: d && d.next ? from + 30 : 0
  };
}
const isEpisode = uri => /^spotify:episode:\w+$/.test(uri);
const none = e => { if (e.status !== 409) throw e; };
// Tocar mesmo que o Spotify tenha adormecido: primeiro onde estava, depois no próprio hub
async function spPlay(hub) {
  const last = db.sp.last || {}, look = () => sp('GET', '/me/player?additional_types=episode');
  let ok = true;
  try { await sp('PUT', '/me/player/play'); } catch (e) { none(e); ok = false; }
  if (ok) {
    // A app do tablet pode aceitar o pedido e já não estar a funcionar
    if (!last.tab || !hub) return;
    await wait(1500);
    const d = await look();
    if (d && d.is_playing) return;
  }
  const l = await sp('GET', '/me/player/devices'), there = ((l && l.devices) || []).some(x => x.id && x.id === last.id && !x.is_restricted), ids = [];
  if (there && !last.tab) ids.push(last.id);
  if (hub) ids.push(hub); else if (there && last.tab) ids.push(last.id);
  for (const id of ids) {
    try {
      await sp('PUT', '/me/player', { device_ids: [id], play: true });
      await wait(1500);
      const d = await look();
      if (d && d.is_playing) return;
      const ctx = (d && d.context && d.context.uri) || last.ctx, uri = (d && d.item && d.item.uri) || last.uri, b = { position_ms: (d && d.item && d.progress_ms) || 0 };
      if (!ctx && !uri) continue;
      // Um episódio toca-se diretamente: pelo podcast, o Spotify podia começar noutro
      if (ctx && !isEpisode(uri)) b.context_uri = ctx; else b.uris = [uri];
      if (isEpisode(uri) && !b.position_ms) try { b.position_ms = (await sp('GET', '/episodes/' + uri.split(':')[2])).resume_point.resume_position_ms || 0; } catch (e) {}
      if (/:(playlist|album):/.test(ctx) && uri) b.offset = { uri };
      await sp('PUT', '/me/player/play?device_id=' + encodeURIComponent(id), b);
      if (b.context_uri && last.mix) await spMix(id);
      return;
    } catch (e) { none(e); }
  }
  throw Object.assign(new Error('Nenhum aparelho com o Spotify aberto'), { status: 409 });
}
// Liga o modo aleatório. Só depois de a música começar: antes, o aparelho pode ainda não estar ativo
async function spMix(id) {
  for (const t of [600, 1500]) {
    await wait(t);
    try { return await sp('PUT', '/me/player/shuffle?state=true&device_id=' + encodeURIComponent(id)); } catch (e) {}
  }
}
// Começa numa música à sorte (n = quantas tem a playlist) e segue em modo aleatório
async function spList(dev, uri, n) {
  const go = b => sp('PUT', '/me/player/play?device_id=' + encodeURIComponent(dev), Object.assign({ context_uri: uri }, b));
  if (!(Number.isInteger(n) && n > 1)) await go();
  else try { await go({ offset: { position: crypto.randomInt(Math.min(n, 100000)) } }); } catch (e) { if (e.status === 409 || Date.now() < spWait) throw e; await go(); }
  await spMix(dev);
}
let spPlaying = null;
async function spCmd(o) {
  const dev = o.device ? String(o.device) : '';
  if (o.cmd === 'play') {
    // Dois toques seguidos contam como um
    if (!spPlaying) { const p = spPlaying = spPlay(typeof o.hub === 'string' ? o.hub.slice(0, 100) : '').finally(() => { if (spPlaying === p) spPlaying = null; }); }
    await spPlaying;
  }
  else if (o.cmd === 'pause') await sp('PUT', '/me/player/pause');
  else if (o.cmd === 'next' || o.cmd === 'previous') await sp('POST', '/me/player/' + o.cmd);
  else if (o.cmd === 'volume' && Number.isInteger(o.vol) && o.vol >= 0 && o.vol <= 100) {
    if (!(await spNow()).here) await sp('PUT', '/me/player/volume?volume_percent=' + o.vol);
    // O Android só tem alguns níveis. Acima de zero, nunca arredonda para silêncio
    else await tabletVol('music', String(o.vol ? Math.max(1, Math.round(o.vol / 100 * volMax)) : 0));
  }
  else if (o.cmd === 'here') { const n = await spNow(); if (n.device) { db.sp.here = n.device; save(); } }
  else if (o.cmd === 'move' && dev) await sp('PUT', '/me/player', { device_ids: [dev], play: true });
  else if (o.cmd === 'list' && dev && /^spotify:[\w:]+$/.test(o.uri)) await spList(dev, o.uri, o.n);
  else if (o.cmd === 'episode' && dev && isEpisode(o.uri) && Number.isInteger(o.pos) && o.pos >= 0) await sp('PUT', '/me/player/play?device_id=' + encodeURIComponent(dev), { uris: [o.uri], position_ms: o.pos });
  else throw bad('Pedido desconhecido');
  spCache = null;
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

/* ---------- Compras nos telemóveis ---------- */
// Endereço deste aparelho na rede. Ligar um socket UDP não envia nada, só escolhe a rede.
let lanAddr = '';
function findAddr() {
  const s = dgram.createSocket('udp4'), end = a => { lanAddr = a; try { s.close(); } catch (e) {} };
  s.on('error', () => end(''));
  s.connect(53, '192.0.2.1', () => { const a = s.address().address; end(/^(127|0)\./.test(a) ? '' : a + ':' + PORT); });
}
findAddr(); setInterval(findAddr, 60000);
// Página que o sticker NFC abre no Android. O iPhone usa /compras.txt num Atalho.
const BUY_PAGE = `<!DOCTYPE html>
<html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Compras</title>
<style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0 auto;max-width:560px;padding:24px 20px 120px;font-family:-apple-system,Roboto,"Helvetica Neue",Arial,sans-serif;background:#fff;color:#1d1d1f}
h1{font-size:32px;letter-spacing:-.8px;margin:0 0 12px}
button{font:inherit;border:0;color:inherit;cursor:pointer}
.i{display:flex;align-items:center;width:100%;min-height:60px;background:#f5f5f7;border-radius:16px;padding:12px 16px;margin-bottom:8px;font-size:20px;text-align:left}
.i i{flex:0 0 auto;width:28px;height:28px;border:2px solid #aeaeb2;border-radius:14px;margin-right:14px}
.i span{min-width:0;overflow-wrap:anywhere}
.i.on i{background:#34c759;border-color:#34c759}
.i.on span{text-decoration:line-through;color:#6e6e73}
#bar{position:fixed;left:0;right:0;bottom:0;padding:12px 20px 20px;background:#fff}
#copy{display:block;width:100%;max-width:520px;margin:0 auto;min-height:56px;border-radius:28px;background:#0071e3;color:#fff;font-size:19px;font-weight:500}
p{font-size:18px;color:#6e6e73}
</style></head><body><h1>Compras</h1><div id="l"><p>A carregar…</p></div><div id="bar" hidden><button id="copy">Copiar lista</button></div>
<script>
(function () {
  var items = null, on = {}, l = document.getElementById('l'), bar = document.getElementById('bar'), copy = document.getElementById('copy');
  try { on = JSON.parse(localStorage.getItem('compras.riscados')) || {}; } catch (e) {}
  function draw() {
    l.textContent = '';
    if (!items.length) { var p = document.createElement('p'); p.textContent = 'A lista está vazia.'; l.appendChild(p); }
    items.forEach(function (t) {
      var b = document.createElement('button'), s = document.createElement('span');
      b.className = 'i' + (on['$' + t] ? ' on' : ''); b.setAttribute('aria-pressed', !!on['$' + t]);
      b.appendChild(document.createElement('i')); s.textContent = t; b.appendChild(s);
      b.onclick = function () { if (on['$' + t]) delete on['$' + t]; else on['$' + t] = 1; keep(); draw(); };
      l.appendChild(b);
    });
    bar.hidden = !items.length;
  }
  function keep() { try { localStorage.setItem('compras.riscados', JSON.stringify(on)); } catch (e) {} }
  // Fora de casa o pedido falha e a lista já aberta fica como estava
  function load() {
    fetch('/compras.txt', { cache: 'no-store' }).then(function (r) { if (!r.ok) throw 0; return r.text(); }).then(function (t) {
      var n = {}, a = t.split('\\n').filter(Boolean);
      a.forEach(function (x) { if (on['$' + x]) n['$' + x] = 1; });
      if (items && items.join('\\n') === a.join('\\n')) return;
      items = a; on = n; keep(); draw();
    }).catch(function () { if (!items) l.innerHTML = '<p>Sem ligação ao hub. Confirma que estás no Wi-Fi de casa.</p>'; });
  }
  copy.onclick = function () {
    var t = document.createElement('textarea'), ok = false;
    t.value = items.filter(function (x) { return !on['$' + x]; }).join('\\n'); t.readOnly = true; t.style.cssText = 'position:fixed;top:0;opacity:0';
    document.body.appendChild(t); t.select(); t.setSelectionRange(0, t.value.length);
    try { ok = document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(t);
    copy.textContent = ok ? 'Copiado. Cola nas tuas notas' : 'Não foi possível copiar';
    setTimeout(function () { copy.textContent = 'Copiar lista'; }, 3000);
  };
  load(); setInterval(function () { if (!document.hidden) load(); }, 10000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
})();
</script></body></html>`;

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
    if (req.method === 'GET' && url === '/compras.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(db.buy.map(b => b.text).join('\n'));
    }
    if (req.method === 'GET' && url === '/compras') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(BUY_PAGE); }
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
    if (url === '/api/food') {
      if (!db.food.token) throw bad('Por ligar');
      if (req.method === 'GET') return json(200, await foodStatus());
      if (req.method === 'POST') { await feed(); return json(200, pub()); }
    }
    if (req.method === 'GET' && url === '/spotify') {
      const to = await spBack(new URL(req.url, 'http://x').searchParams);
      if (!to) return json(400, { error: 'Pedido expirado. Volta ao hub e tenta outra vez' });
      res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }); return res.end();
    }
    if (url === '/api/spotify') {
      if (req.method === 'GET') return json(200, await spNow());
      if (req.method === 'POST') { await spCmd(await readBody(req)); return json(200, {}); }
    }
    if (req.method === 'GET' && url === '/api/spotify/lists') return json(200, await spLists());
    if (req.method === 'GET' && url === '/api/spotify/shows') return json(200, await spShows());
    if (req.method === 'GET' && url === '/api/spotify/episodes') return json(200, await spEpisodes(new URL(req.url, 'http://x').searchParams));
    if (req.method === 'POST' && url === '/api/spotify/token') {
      // O leitor da página precisa da chave temporária. Só a recebe o próprio tablet.
      if (!/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || '') || !db.sp.play) return json(403, { error: 'Só no próprio tablet' });
      return json(200, { token: await spAuth() });
    }
    if (req.method === 'POST' && url === '/api/spotify/login') return json(200, { url: spStart(req.headers.host) });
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
