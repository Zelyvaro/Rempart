// Rempart — relais entre le PC et le téléphone : un seul appareil à la fois fait tourner le bot.
// Le témoin (« lease ») est un message dans un fil privé Discord, lisible de partout. Celui qui le tient le renouvelle
// chaque minute ; sans nouvelles pendant 3 minutes, l'autre le prend. Les données voyagent chiffrées dans le même fil.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const T = {
  tick: 2000,
  beat: 60000,       // renouvellement du témoin
  fence: 100000,     // sans renouvellement réussi, celui qui tient le témoin s'arrête de lui-même…
  lease: 180000,     // … bien avant que l'autre ait le droit de le prendre
  settle: 2500,      // attente avant de vérifier qu'on est seul à l'avoir pris
  renew: 50 * 60000, // Discord limite les modifications d'un message de plus d'une heure : on en écrit un neuf
  save: 5 * 60000,   // envoi des données quand elles ont changé
  watchPc: 5000, watchTel: 30000, holdPc: 30000, holdTel: 15000,
};
const MAX_FILE = 9e6;
const wait = ms => new Promise(r => setTimeout(r, ms));
const within = (p, ms) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error('délai dépassé')), ms); })]).finally(() => clearTimeout(t)); };

/* ───────── Données : base + transcriptions, compressées puis chiffrées ───────── */
function seal(key, buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([Buffer.from('RPR1'), iv, c.getAuthTag(), body]);
}
function unseal(key, buf) {
  if (buf.subarray(0, 4).toString() !== 'RPR1') throw new Error('Données du relais illisibles');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
  d.setAuthTag(buf.subarray(16, 32));
  return Buffer.concat([d.update(buf.subarray(32)), d.final()]);
}
function pack(store, key, extra) {
  const files = {};
  const list = fs.readdirSync(store.transcripts).map(n => ({ n, s: fs.statSync(path.join(store.transcripts, n)) })).filter(x => x.s.isFile()).sort((a, b) => b.s.mtimeMs - a.s.mtimeMs);
  const db = store.dump().toString('base64');
  const make = () => seal(key, zlib.gzipSync(JSON.stringify({ db, files, extra })));
  let size = 0;
  for (const f of list) { if (size + f.s.size > 25e6) break; size += f.s.size; files[f.n] = fs.readFileSync(path.join(store.transcripts, f.n), 'utf8'); }
  let out = make();
  // Trop gros pour Discord : on laisse de côté les transcriptions les plus anciennes, l'autre appareil garde les siennes.
  while (out.length > MAX_FILE && Object.keys(files).length) { const names = Object.keys(files); for (const n of names.slice(Math.floor(names.length / 2))) delete files[n]; out = make(); }
  if (out.length > MAX_FILE) throw new Error('Données trop lourdes pour le relais');
  return out;
}

class Relay extends EventEmitter {
  /** o = { id, role: 'pc' | 'tel', name, key, depot, bot, store, dir, extra(), apply(extra), times } */
  constructor(o) {
    super();
    Object.assign(this, { id: o.id, role: o.role, name: o.name, key: o.key, depot: o.depot, bot: o.bot, store: o.store, extra: o.extra, apply: o.apply });
    this.T = Object.assign({}, T, o.times);
    this.file = path.join(o.dir, 'relay-sync.json');
    this.gen = null;
    try { this.gen = JSON.parse(fs.readFileSync(this.file, 'utf8')).gen || null; } catch (e) { /* jamais synchronisé */ }
    this.mode = 'off';       // off | wait | taking | hold | giving | stopped
    this.holder = null;      // { role, name } de celui qui tient le témoin
    this.error = null;
    this.mine = null;        // { id, at } mon témoin
    this.okAt = 0;
    this.lookAt = 0;
    this.savedAt = 0;
    this.mark = null;        // compteur de modifications de la base au dernier envoi
    this.busy = null;
    this.force = false;
  }
  log(m) { this.emit('log', 'relais : ' + m); }
  state() { return { mode: this.mode, role: this.role, holder: this.holder, error: this.error }; }
  set(mode, error) {
    const k = JSON.stringify(this.state());
    this.mode = mode; this.error = error || null;
    if (JSON.stringify(this.state()) !== k) { this.emit('state', this.state()); this.bot.emit('status', this.bot.status()); }
  }
  setHolder(h) { const n = h ? { role: h.r, name: h.n } : null; if (JSON.stringify(n) !== JSON.stringify(this.holder)) { this.holder = n; this.emit('state', this.state()); this.bot.emit('status', this.bot.status()); } }
  get holding() { return this.mode === 'hold'; }

  start() {
    if (this.timer) return;
    this.mine = null;
    this.set('wait');
    this.lookAt = 0;
    this.timer = setInterval(() => this.tick(), this.T.tick);
    // À part : doit agir même si une requête est bloquée, ou au réveil de l'appareil.
    this.guard = setInterval(() => this.fence(), 1000);
    this.tick();
  }
  halt() { clearInterval(this.timer); clearInterval(this.guard); this.timer = this.guard = null; }

  fence() {
    if (!this.mine || Date.now() - this.okAt < this.T.fence) return;
    this.log('témoin non renouvelé, bot arrêté par sécurité');
    this.mine = null;
    this.bot.stop();
    this.set('wait', 'Connexion à Discord perdue');
    this.lookAt = 0;
  }

  tick() {
    if (this.busy || !this.timer) return this.busy;
    if (Date.now() < this.lookAt || (this.mode === 'stopped' && this.role === 'pc')) return null;
    return this.run(() => (this.mine ? this.hold() : this.watch()));
  }
  /** Une opération à la fois ; les erreurs réseau sont réessayées au passage suivant. */
  run(fn) {
    const p = Promise.resolve(this.busy).then(fn).catch(e => this.fail(e)).finally(() => { if (this.busy === p) this.busy = null; });
    this.busy = p;
    return p;
  }
  fail(e) {
    this.lookAt = Date.now() + 10000;
    if (e && e.code === 10003) { // fil supprimé : relais coupé
      this.log('fil du relais supprimé');
      this.halt(); this.mine = null;
      if (this.role !== 'pc') this.bot.stop();
      this.set('off');
      this.emit('ended');
      return;
    }
    this.log(e && e.message || String(e));
    if (!this.mine) this.set(this.mode === 'stopped' ? 'stopped' : 'wait', e && e.status === 401 ? 'Token refusé par Discord' : 'Discord injoignable');
  }

  /* ───────── Témoin ───────── */
  lease(more) { return Object.assign({ h: this.id, r: this.role, n: this.name, gen: this.gen }, more); }
  leases(l) { return l.items.filter(i => i.kind === 'lease'); }

  async watch() {
    const l = await this.depot.list();
    const cur = this.leases(l)[0];
    const wanted = l.items.find(i => i.kind === 'want' && i.data.h !== this.id && l.now - i.at < this.T.lease);
    const d = cur && cur.data;
    this.setHolder(d && !d.free && !d.off ? d : null);
    const pc = this.role === 'pc';
    this.set(d && d.off && !pc ? 'stopped' : 'wait');
    this.lookAt = Date.now() + (pc ? this.T.watchPc : this.T.watchTel);
    const stale = cur && l.now - cur.at > this.T.lease;
    const open = !cur || (d.off ? pc || this.force : d.h === this.id || d.free || stale);
    if (open && !(wanted && !pc)) return this.claim(l);
    if (pc && !d.off && !l.items.some(i => i.kind === 'want' && i.data.h === this.id && l.now - i.at < this.T.lease / 2)) {
      await this.depot.post('want', { h: this.id, r: 'pc' });
    }
    return null;
  }

  async claim(before) {
    this.set('taking');
    const t0 = Date.now();
    const id = await this.depot.post('lease', this.lease());
    await wait(this.T.settle);
    const l = await this.depot.list();
    // Deux prises en même temps : la plus ancienne l'emporte, l'autre se retire.
    const old = new Set(before.items.map(i => i.id));
    const fresh = this.leases(l).filter(i => !old.has(i.id));
    const first = fresh[fresh.length - 1];
    if (!first || first.id !== id) { await this.depot.del(id).catch(() => {}); this.set('wait'); return; }
    this.mine = { id, at: t0 };
    this.okAt = t0;
    this.beatAt = t0;
    try {
      await this.load(l);
    } catch (e) {
      // Les données de l'autre appareil n'ont pas pu être reprises : on rend le témoin plutôt que de repartir d'une vieille base.
      this.mine = null;
      await this.depot.edit(id, 'lease', this.lease({ free: true })).catch(() => {});
      throw e;
    }
    if (!this.mine) return; // sécurité déclenchée pendant le chargement
    for (const i of l.items) if (i.id !== id && (i.kind === 'lease' || (i.kind === 'want' && (this.role === 'pc' || l.now - i.at > this.T.lease)))) this.depot.del(i.id).catch(() => {});
    this.force = false;
    this.setHolder(this.lease());
    this.set('hold');
    this.log('témoin pris');
    this.savedAt = Date.now();
    if (!this.bot.ready) this.bot.start().catch(e => this.log(e.message));
    if (!l.items.some(i => i.kind === 'data')) await this.save();
    this.lookAt = Date.now() + this.T.holdTel;
  }

  async hold() {
    const now = Date.now();
    this.lookAt = now + (this.role === 'pc' ? this.T.holdPc : this.T.holdTel);
    const l = await this.depot.list();
    const mine = this.mine;
    if (!mine) return;
    const other = this.leases(l).find(i => i.data.h !== this.id && BigInt(i.id) > BigInt(mine.id) && l.now - i.at > 20000);
    if (other || !l.items.some(i => i.id === mine.id)) { this.log('témoin repris par un autre appareil'); this.mine = null; await this.bot.stop(); this.set('wait'); return; }
    if (this.role !== 'pc' && l.items.some(i => i.kind === 'want' && i.data.h !== this.id && l.now - i.at < this.T.lease)) { await this.give(); return; }
    if (now - this.beatAt >= this.T.beat - 1000) await this.beat();
    if (this.mine && this.changed() && now - this.savedAt >= this.T.save) await this.save();
  }
  async beat(more) {
    const t = Date.now(), m = this.mine;
    if (t - m.at > this.T.renew) {
      const id = await this.depot.post('lease', this.lease(more));
      this.mine = { id, at: t };
      this.depot.del(m.id).catch(() => {});
    } else await this.depot.edit(m.id, 'lease', this.lease(more));
    this.okAt = this.beatAt = t;
  }

  /** Arrête le bot, envoie les données puis rend le témoin. */
  async give(more) {
    this.set('giving');
    await this.bot.stop();
    if (!this.mine) return;
    for (let k = 0; k < 3 && this.changed(); k++) { try { await this.save(); } catch (e) { this.log('envoi des données : ' + e.message); } }
    const m = this.mine;
    if (!m) return;
    await this.depot.edit(m.id, 'lease', this.lease(more || { free: true }));
    this.mine = null;
    this.holder = null;
    this.set(more && more.off ? 'stopped' : 'wait'); // sans passer par « wait » : l'appli du téléphone repartirait vers le PC
    this.lookAt = Date.now() + this.T.watchTel;
    this.log('témoin rendu');
  }

  /* ───────── Données ───────── */
  changed() { return this.mark === null || this.store.changes() !== this.mark; }
  remember(gen) { this.gen = gen; try { fs.writeFileSync(this.file, JSON.stringify({ gen })); } catch (e) { /* disque plein */ } }
  async save() {
    const mark = this.store.changes();
    const gen = crypto.randomBytes(9).toString('base64url');
    const buf = pack(this.store, this.key, this.extra ? this.extra() : null);
    const id = await this.depot.post('data', { h: this.id, gen }, buf);
    this.remember(gen);
    this.mark = mark;
    this.savedAt = Date.now();
    this.log(`données envoyées (${Math.round(buf.length / 1024)} Ko)`);
    const l = await this.depot.list();
    for (const i of l.items) if (i.kind === 'data' && i.id !== id) this.depot.del(i.id).catch(() => {});
  }
  async load(l) {
    const d = l.items.find(i => i.kind === 'data');
    if (!d) { if (this.role !== 'pc' && !this.gen) throw new Error('aucune donnée reçue du PC'); return; }
    if (d.data.gen === this.gen) return;
    const raw = await this.depot.fetch(d.url);
    let o;
    try { o = JSON.parse(zlib.gunzipSync(unseal(this.key, raw)).toString('utf8')); } catch (e) {
      if (this.role !== 'pc') throw e;
      this.log('données illisibles, celles du PC sont gardées'); return;
    }
    this.store.replace(Buffer.from(o.db, 'base64'), o.files);
    if (this.apply && o.extra) this.apply(o.extra);
    this.remember(d.data.gen);
    this.mark = this.store.changes();
    this.log('données reprises');
  }

  /* ───────── Actions de l'utilisateur et de l'appareil ───────── */
  /** Bot arrêté à la main : l'autre appareil ne doit pas le relancer. */
  userStop() {
    return this.run(async () => {
      if (this.mine) await this.give({ off: true }); else await this.bot.stop();
      this.set('stopped');
    });
  }
  userStart() {
    if (this.mine) return this.bot.start();
    this.force = true; this.mode = 'wait'; this.lookAt = 0;
    return this.run(() => (this.mine ? null : this.watch()));
  }
  /** Fermeture ou veille : on passe la main (sauf mise à jour : le témoin reste à cet appareil, qui revient tout de suite). */
  async release(keep, ms) {
    const was = this.timer;
    clearInterval(this.timer); this.timer = null;
    try {
      await within(this.run(async () => {
        if (!this.mine) { // demande en attente : sans ça, l'autre appareil s'arrêterait pour rien
          for (const i of (await this.depot.list()).items) if (i.kind === 'want' && i.data.h === this.id) await this.depot.del(i.id);
          return;
        }
        if (!keep) { await this.give(); return; }
        await this.bot.stop();
        if (this.changed()) await this.save();
        await this.beat();
      }), ms || 8000);
    } catch (e) { this.log('passage de main : ' + e.message); }
    if (was) this.halt();
    if (!keep) this.mine = null;
  }
  /** Coupe le relais pour de bon (le fil est supprimé, l'autre appareil s'arrête). */
  async end() {
    this.halt();
    await Promise.resolve(this.busy);
    this.mine = null;
    this.set('off');
    await this.depot.drop();
  }
}

module.exports = { Relay, seal, unseal, T };
