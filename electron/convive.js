// Rempart — Convive : diffuse dans un salon vocal le son d'une seule appli du PC, ou une radio.
// Moteur Windows (engine/RempartAudio.exe) → Opus 48 kHz stéréo → Discord, une trame de 20 ms à la fois, cadencée par la capture.
'use strict';
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ChannelType, PermissionFlagsBits: P } = require('discord.js');
const { joinVoiceChannel, VoiceConnectionStatus: VS, VoiceConnectionDisconnectReason: Why } = require('@discordjs/voice');
const OpusScript = require('opusscript');
const spotify = require('./convive-spotify');
const radios = require('./convive-radios');
const { Chat } = require('./convive-chat');
const { Profile } = require('./convive-profile');

const fail = (msg) => { const e = new Error(msg); e.expected = true; return e; };
const FRAME = 960, SILENCE = Buffer.from([0xF8, 0xFF, 0xFE]);
const RETRY = [1000, 2000, 5000, 10000, 20000, 30000];
const NOTHING = { has: false, title: '', artist: '', playing: false, cover: null };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

class Convive extends EventEmitter {
  constructor(opts) {
    super();
    this.bot = opts.bot;
    this.file = path.join(opts.dataDir, 'convive.json');
    this.exe = opts.exe;
    let s = {};
    try { s = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { /* premier lancement */ }
    const vol = Number(s.volume);
    const kept = a => (a && a.key && (!String(a.key).startsWith('radio:') || radios.find(a.key)) ? { key: String(a.key), name: String(a.name || a.key) } : null);
    this.app = kept(s.app);      // appli ou radio diffusée
    this.last = kept(s.last);    // dernière appli, proposée aux membres pendant une radio
    this.place = s.place && s.place.g ? { g: String(s.place.g), channel: String(s.place.channel || '') } : null;
    this.volumes = { app: Number.isFinite(vol) ? clamp(vol, 0, 1.5) : 0.6, radio: radios.VOLUME }; // celui des radios n'est pas retenu
    this.hear = s.hear !== false;
    this.owed = s.owed && typeof s.owed === 'object' ? s.owed : {};
    this.name = typeof s.name === 'string' ? s.name.slice(0, 32) : 'Zelytify';
    this.controls = s.controls !== false; // panneau et commandes pour les membres du salon
    this.panel = s.panel && s.panel.id ? s.panel : null;
    this.worn = s.worn && s.worn.g ? s.worn : null;

    this.live = false;            // on veut être dans le vocal
    this.voice = 'off';           // off | connecting | ready | reconnecting
    this.source = 'none';         // none | live | closed | echo
    this.muted = false;
    this.paused = false;
    this.error = null;
    this.since = 0;
    this.apps = [];
    this.icons = {};
    this.watching = false;
    this.conn = null;
    this.tries = 0;
    this.crashes = [];
    this.gatewayAt = 0;
    this.media = NOTHING;
    this.chat = new Chat(this);
    this.profile = new Profile(this, opts.dataDir);

    this.bot.on('status', st => this.onBot(st));
    this.bot.on('voiceState', (a, b) => this.onVoiceState(a, b));
    if (Object.keys(this.owed).length) this.engine();
  }

  log(m) { this.emit('log', 'convive : ' + m); }
  save() {
    try { fs.writeFileSync(this.file, JSON.stringify({ app: this.app, last: this.last, place: this.place, volume: this.volumes.app, hear: this.hear, name: this.name, controls: this.controls, owed: this.owed, panel: this.panel, worn: this.worn }, null, 2)); } catch (e) { /* disque plein */ }
  }
  state() {
    const g = this.place && this.bot.guild(this.place.g);
    const c = g && g.channels.cache.get(this.place.channel);
    return {
      app: this.app, radio: !!this.radio(), place: this.place, guildName: g ? g.name : null, channelName: c ? c.name : null,
      volume: this.volume, volumes: this.volumes, hear: this.hear, paused: this.paused, live: this.live, voice: this.voice, source: this.source, muted: this.muted,
      since: this.since || null, error: this.error, name: this.name, logoId: this.profile.id, controls: this.controls,
    };
  }
  push() { this.emit('state', this.state()); this.chat.sync(); }
  get volume() { return this.volumes[this.radio() ? 'radio' : 'app']; }
  radio() { return this.app ? radios.find(this.app.key) : null; }
  /** Ce qu'entendent les membres : une radio « joue » tant que la diffusion n'est pas en pause. */
  playing() { return this.radio() ? !this.paused : this.media.playing; }
  /** Sources que les membres peuvent choisir : les radios, et l'appli diffusée ou la dernière. */
  sources() { const a = this.radio() ? this.last : this.app; return radios.LIST.concat(a || []); }
  isSpotify() { return !!this.app && this.app.key === 'spotify.exe'; }

  /* ───────── Moteur audio ───────── */
  engine() {
    if (this.proc) return this.proc;
    if (process.platform !== 'win32' || !fs.existsSync(this.exe)) throw fail('Le moteur audio est introuvable. Réinstalle Rempart.');
    const p = this.proc = spawn(this.exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let rest = Buffer.alloc(0);
    p.stdin.on('error', () => {});
    p.stdout.on('data', d => {
      rest = rest.length ? Buffer.concat([rest, d]) : d;
      const pcm = [];
      while (rest.length >= 5) {
        const n = rest.readUInt32LE(1);
        if (rest.length < 5 + n) break;
        const body = rest.subarray(5, 5 + n);
        if (rest[0] === 2) pcm.push(body);
        else { try { this.onEngine(JSON.parse(body.toString('utf8'))); } catch (e) { this.log('moteur : ' + e.message); } }
        rest = rest.subarray(5 + n);
      }
      // Après un blocage du PC, on saute l'arriéré au lieu de diffuser en retard.
      for (const f of pcm.length > 8 ? pcm.slice(-4) : pcm) this.onPcm(f);
    });
    const gone = why => {
      if (this.proc !== p) return;
      this.proc = null;
      this.log('moteur arrêté : ' + why);
      if (!this.live && !this.watching) return;
      const now = Date.now();
      this.crashes = this.crashes.filter(t => now - t < 60000).concat(now);
      if (this.crashes.length > 4) { this.source = 'none'; this.leave('Le moteur audio s’arrête sans cesse. Redémarre Rempart.'); return; }
      setTimeout(() => { if ((this.live || this.watching) && !this.proc) { try { this.engine(); } catch (e) { this.leave(e.message); } } }, 500);
    };
    p.on('error', e => gone(e.message));
    p.on('exit', c => gone('code ' + c));
    this.send({ c: 'volume', v: this.volume });
    this.send({ c: 'hear', on: this.hear });
    this.send({ c: 'pause', on: this.paused });
    if (Object.keys(this.owed).length) this.send({ c: 'owed', list: this.owed });
    if (this.watching) this.send({ c: 'watch', on: true });
    if (this.live && this.app) this.tune();
    return p;
  }
  send(o) { if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(o) + '\n'); }
  tune() {
    const r = this.radio();
    this.media = r ? { has: true, title: '', artist: '', playing: true, cover: null } : NOTHING;
    // Le volume part avec la source : l'ancienne n'est jamais entendue au volume de la nouvelle.
    this.send(r ? { c: 'radio', key: r.key, url: r.url, v: this.volume } : { c: 'start', key: this.app.key, v: this.volume });
  }
  /** Moteur inutile : fermer son entrée suffit, il remet les volumes Windows puis s'arrête. */
  relax() {
    if (!this.proc || this.live || this.watching || Object.keys(this.owed).length) return;
    const p = this.proc; this.proc = null;
    p.stdin.end();
  }
  onEngine(m) {
    if (m.t === 'apps') { this.apps = m.list; this.emit('apps', this.apps); return; }
    if (m.t === 'icon') { this.icons[m.key] = 'data:image/png;base64,' + m.png; this.emit('icon', { key: m.key, src: this.icons[m.key] }); return; }
    if (m.t === 'level') { this.emit('level', m.v); return; }
    if (m.t === 'owed') { this.owed = m.list || {}; this.save(); this.relax(); return; }
    if (m.t === 'log') { this.log(m.m); return; }
    if (m.t === 'media' || m.t === 'cover' || m.t === 'mediaDone') {
      if (!this.app || m.key !== this.app.key) return;
      if (m.t === 'mediaDone') { this.emit('mediaDone', m); return; }
      if (this.radio()) { this.onAir(m); return; }
      this.media = m.t === 'media' ? { has: m.has, title: m.title, artist: m.artist, playing: m.playing, cover: this.media.cover }
        : Object.assign({}, this.media, { cover: { title: m.title, data: m.data ? Buffer.from(m.data, 'base64') : null } });
      this.chat.sync();
      return;
    }
    if (m.t === 'source') {
      if (!this.live || !this.app || m.key !== this.app.key) return;
      const was = this.source;
      this.source = m.state; this.muted = !!m.muted;
      if (was === 'live' && m.state === 'closed') this.emit('notice', { title: this.radio() ? `${this.app.name} ne répond plus` : `${this.app.name} s’est fermée`, body: this.radio() ? 'La diffusion reprend dès que la radio revient.' : 'Plus rien n’est diffusé. La diffusion reprend si tu la rouvres.' });
      if (m.state === 'echo') this.emit('notice', { title: 'Diffusion coupée', body: `Discord tourne dans ${this.app.name} : son son aurait fait de l’écho.` });
      this.push();
    }
  }
  /** Titre annoncé par la radio. Certaines n'envoient qu'un code (« 5572 - 5572 »), à traduire. */
  async onAir(m) {
    const r = this.radio(), n = this.airing = (this.airing || 0) + 1;
    let t = { title: m.title, artist: m.artist };
    if (r.titles && t.title === t.artist && /^\S*\d$/.test(t.title)) {
      this.media = Object.assign({}, this.media, { title: '', artist: '' }); this.chat.sync();
      t = (await r.titles(t.title)) || { title: '', artist: '' };
      if (n !== this.airing || !this.live || this.radio() !== r) return;
    }
    this.media = Object.assign({}, this.media, t);
    this.chat.sync();
  }
  /** Interface ouverte sur la page : la liste des applis se tient à jour. */
  watch(on) {
    if (this.watching === on) return;
    this.watching = on;
    if (on && !this.proc) this.engine();
    else this.send({ c: 'watch', on });
    this.relax();
  }

  /* ───────── Envoi ───────── */
  onPcm(pcm) {
    if (!this.live || this.voice !== 'ready' || !this.conn) return;
    if (!this.opus) return;
    let packet;
    try { packet = this.opus.encode(pcm, FRAME); } catch (e) { this.log('opus : ' + e.message); return; }
    clearTimeout(this.quietT);
    this.conn.playOpusPacket(packet);
    this.quietT = setTimeout(() => this.hush(5), 120);
  }
  /** Fin d'un passage sonore : cinq trames de silence, puis le bot ne « parle » plus. */
  hush(n) {
    if (!this.conn || this.voice !== 'ready') return;
    if (n > 0) { this.conn.playOpusPacket(SILENCE); this.quietT = setTimeout(() => this.hush(n - 1), 20); } else this.conn.setSpeaking(false);
  }
  makeOpus(ch) {
    if (!this.opus) this.opus = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
    this.opus.setBitrate(clamp(ch.bitrate || 64000, 64000, 256000));
  }
  freeOpus() { clearTimeout(this.quietT); if (this.opus) { try { this.opus.delete(); } catch (e) { /* déjà libéré */ } this.opus = null; } }

  /* ───────── Salon vocal ───────── */
  channels(g) {
    const me = g.members.me;
    const counters = new Set((this.bot.cfg(g.id).counters.items || []).map(i => i.channel));
    return [...g.channels.cache.values()].filter(c => c.type === ChannelType.GuildVoice && !counters.has(c.id))
      .sort((a, b) => ((a.parent ? a.parent.rawPosition : -1) - (b.parent ? b.parent.rawPosition : -1)) || a.rawPosition - b.rawPosition)
      .map(c => ({
        id: c.id, name: c.name, limit: c.userLimit || 0, ok: !this.blocked(c, me),
        users: [...g.voiceStates.cache.values()].filter(v => v.channelId === c.id && !(me && v.id === me.id)).map(v => {
          const m = g.members.cache.get(v.id);
          return { id: v.id, name: m ? m.displayName : '', avatar: m ? m.displayAvatarURL({ size: 64 }) : null };
        }),
      }));
  }
  blocked(c, me) {
    const p = me && c.permissionsFor(me);
    if (!p || !p.has(P.ViewChannel) || !p.has(P.Connect)) return 'Le bot n’a pas le droit d’entrer dans ce salon.';
    if (!p.has(P.Speak)) return 'Le bot n’a pas le droit de parler dans ce salon.';
    const n = c.guild.voiceStates.cache.filter(v => v.channelId === c.id && v.id !== me.id).size;
    if (c.userLimit && n >= c.userLimit && !p.has(P.MoveMembers)) return 'Ce salon est plein.';
    return null;
  }
  target() {
    const g = this.place && this.bot.guild(this.place.g);
    const c = g && g.channels.cache.get(this.place.channel);
    return c && c.type === ChannelType.GuildVoice ? c : null;
  }

  join(gid, channel, key) {
    if (!this.bot.ready) throw fail('Le bot est hors ligne.');
    if (key) this.pick(key);
    if (!this.app) throw fail('Choisis une radio ou une appli.');
    const before = this.place;
    this.place = { g: String(gid || ''), channel: String(channel || '') };
    const c = this.target();
    const no = !c ? 'Choisis un salon vocal.' : this.blocked(c, c.guild.members.me);
    if (no) { this.place = before; throw fail(no); }
    if (this.live && before && before.g === this.place.g && before.channel === this.place.channel && this.voice === 'ready') return this.state();
    if (this.live && before && before.g !== this.place.g) this.drop();
    const first = !this.live;
    if (first) { this.engine(); this.live = true; this.paused = false; this.since = Date.now(); }
    this.error = null; this.tries = 0;
    if (first) { this.source = 'live'; this.send({ c: 'pause', on: false }); this.tune(); }
    this.save();
    this.connect();
    this.push();
    return this.state();
  }

  connect() {
    clearTimeout(this.retryT);
    if (!this.live) return;
    if (!this.bot.ready) { this.setVoice('reconnecting'); return; } // reprise dès que le bot revient (onBot)
    const c = this.target();
    const no = !c ? 'Ce salon vocal n’existe plus.' : this.blocked(c, c.guild.members.me);
    if (no) { this.leave(no); return; }
    this.makeOpus(c);
    if (this.voice !== 'ready') this.setVoice(this.tries ? 'reconnecting' : 'connecting');
    const conn = joinVoiceChannel({ guildId: c.guild.id, channelId: c.id, adapterCreator: c.guild.voiceAdapterCreator, selfDeaf: true, selfMute: false, group: 'convive' });
    if (conn !== this.conn) {
      this.conn = conn;
      conn.on('error', e => this.log('vocal : ' + e.message));
      conn.on('stateChange', (a, b) => { if (this.conn === conn && a.status !== b.status) this.onConn(conn, b); });
    }
    if (conn.state.status !== VS.Ready) this.guard();
  }
  /** Connexion qui n'aboutit pas : on repart de zéro. */
  guard() { clearTimeout(this.guardT); this.guardT = setTimeout(() => { if (this.live && this.voice !== 'ready') { this.log('vocal : délai dépassé'); this.retry(); } }, 20000); }
  retry() {
    clearTimeout(this.retryT); clearTimeout(this.guardT);
    this.drop();
    if (!this.live) return;
    this.setVoice('reconnecting');
    this.retryT = setTimeout(() => this.connect(), RETRY[Math.min(this.tries++, RETRY.length - 1)]);
  }
  onConn(conn, s) {
    if (!this.live) return;
    if (s.status === VS.Ready) { clearTimeout(this.guardT); this.tries = 0; this.setVoice('ready'); return; }
    if (s.status === VS.Destroyed) { this.conn = null; this.setVoice('reconnecting'); this.retry(); return; }
    if (this.voice === 'ready') this.setVoice('reconnecting');
    this.guard();
    if (s.status !== VS.Disconnected) return;
    if (s.reason !== Why.WebSocketClose) { this.retry(); return; }
    // Code 4014 : retiré du salon, déplacé, ou session coupée. On laisse Discord dire lequel.
    setTimeout(() => {
      if (!this.live || this.conn !== conn || conn.state.status !== VS.Disconnected) return;
      const g = this.bot.guild(this.place.g);
      const here = g && g.members.me && g.members.me.voice.channelId;
      if (this.bot.ready && !here && Date.now() - this.gatewayAt > 15000) this.leave(this.target() ? 'Le bot a été déconnecté du salon.' : 'Ce salon vocal n’existe plus.');
      else this.retry();
    }, 2500);
  }
  setVoice(v) {
    if (this.voice === v) return;
    this.voice = v;
    if (v !== 'ready') clearTimeout(this.quietT);
    this.push();
    if (v === 'ready') this.profile.sync(true);
  }
  drop() {
    clearTimeout(this.quietT);
    const c = this.conn; this.conn = null;
    if (c && c.state.status !== VS.Destroyed) { try { c.destroy(); } catch (e) { /* déjà fermé */ } }
  }
  leave(why) {
    const was = this.live;
    this.live = false;
    clearTimeout(this.retryT); clearTimeout(this.guardT);
    this.drop();
    this.freeOpus();
    this.send({ c: 'stop' });
    this.voice = 'off'; this.source = 'none'; this.muted = false; this.paused = false; this.since = 0;
    this.error = why || null;
    if (was && why) { this.log(why); this.emit('notice', { title: 'Diffusion arrêtée', body: why }); }
    this.media = NOTHING;
    this.volumes.radio = radios.VOLUME;
    this.push();
    this.profile.sync();
    this.relax();
    return this.state();
  }

  onBot(st) {
    if (st.state !== this.botState) { this.botState = st.state; this.gatewayAt = Date.now(); if (st.state === 'online') { this.push(); this.profile.sync(); } }
    else return;
    if (!this.live) return;
    if (st.state === 'stopped') this.leave('Le bot est arrêté.');
    else if (st.state === 'online' && this.voice !== 'ready') { this.tries = 0; this.retryT = setTimeout(() => this.connect(), 1500); }
  }
  /** Quelqu'un déplace le bot : on suit. Arrivées et départs : l'interface se met à jour. */
  onVoiceState(a, b) {
    if (a.channelId === b.channelId) return;
    const me = b.guild.members.me;
    if (this.live && me && b.id === me.id && b.guild.id === this.place.g && b.channelId && b.channelId !== this.place.channel) {
      this.place = { g: this.place.g, channel: b.channelId };
      const c = this.target(); if (c && this.opus) this.makeOpus(c);
      this.save(); this.push();
    }
    clearTimeout(this.voiceT);
    this.voiceT = setTimeout(() => this.emit('rooms', { g: b.guild.id }), 250);
  }

  /* ───────── Réglages ───────── */
  pick(key) {
    key = String(key || '');
    if (this.app && this.app.key === key) return;
    const a = radios.find(key) || this.apps.find(x => x.key === key) || (this.last && this.last.key === key ? this.last : null);
    if (!a) throw fail('Cette appli n’est plus ouverte.');
    if (this.app && !this.radio()) this.last = this.app;
    this.app = { key: a.key, name: a.name };
    this.airing = (this.airing || 0) + 1;
    this.media = NOTHING;
    if (this.live) this.volumes.radio = radios.VOLUME;
    this.save();
    if (this.live) { this.error = null; this.source = 'live'; this.muted = false; this.tune(); }
  }
  setApp(key) { this.pick(key); this.push(); return this.state(); }
  /** Choix d'un membre : il veut l'entendre, donc plus de pause. */
  choose(key) {
    if (!this.live) throw fail('Rien n’est diffusé.');
    if (!this.sources().some(s => s.key === key)) throw fail('Cette source n’est plus proposée.');
    if (this.paused) { this.paused = false; this.send({ c: 'pause', on: false }); }
    return this.setApp(key);
  }
  /** « radio » : le réglage vise les radios (vrai) ou les applis (faux) ; sans précision, la source en cours. */
  setVolume(v, radio) {
    v = Number(v);
    if (!Number.isFinite(v)) throw fail('Volume invalide.');
    this.volumes[(radio === undefined || radio === null ? !!this.radio() : radio) ? 'radio' : 'app'] = clamp(v, 0, 1.5);
    this.send({ c: 'volume', v: this.volume });
    clearTimeout(this.saveT); this.saveT = setTimeout(() => this.save(), 500);
    this.push();
    return this.state();
  }
  setPaused(on) { if (!this.live) throw fail('Rien n’est diffusé.'); this.paused = !!on; this.send({ c: 'pause', on: this.paused }); this.push(); return this.state(); }
  setHear(on) { this.hear = !!on; this.send({ c: 'hear', on: this.hear }); this.save(); this.push(); return this.state(); }

  setProfile(a) {
    if (a.logo !== undefined) this.profile.setLogo(a.logo);
    if (a.name !== undefined) this.name = String(a.name || '').replace(/\s+/g, ' ').trim().slice(0, 32);
    this.save(); this.push(); this.profile.sync();
    return this.state();
  }
  setControls(on) { this.controls = !!on; this.save(); this.push(); return this.state(); }

  /* ───────── Lecteur de l'appli ───────── */
  /** toggle | next | prev : par Windows, sinon par Spotify lui-même. */
  async control(a) {
    if (!this.live) throw fail('Rien n’est diffusé.');
    if (this.radio()) {
      if (a === 'toggle') { this.setPaused(!this.paused); return; }
      const l = radios.LIST, i = l.findIndex(r => r.key === this.app.key);
      this.choose(l[(i + (a === 'next' ? 1 : l.length - 1)) % l.length].key);
      return;
    }
    const done = new Promise(r => {
      const end = ok => { clearTimeout(t); this.off('mediaDone', on); r(ok); };
      const on = m => { if (m.a === a) end(m.ok); };
      const t = setTimeout(() => end(false), 4000);
      this.on('mediaDone', on);
    });
    this.send({ c: 'media', a });
    if (await done) return;
    if (!this.isSpotify()) throw fail(`${this.app.name} ne se pilote pas à distance.`);
    await spotify.order(a);
  }
  /** Titre, artiste ou lien : lancé tout de suite, ou ajouté à la suite. */
  async request(text, later) {
    if (!this.live) throw fail('Rien n’est diffusé.');
    if (!this.isSpotify()) throw fail('La recherche marche avec Spotify.');
    const uri = spotify.uriOf(text);
    const t = uri ? { uri, name: 'C’est lancé', artist: '' } : (await spotify.search(text, 1))[0];
    if (!t) throw fail('Aucun titre trouvé.');
    await (later ? spotify.add : spotify.play)(t.uri);
    return t;
  }

  /** Fermeture de Rempart : le bot sort du vocal et le moteur rend les volumes avant de s'arrêter. */
  async close() {
    const had = this.live;
    this.watching = false;
    if (had) this.leave();
    clearTimeout(this.saveT); this.save();
    const p = this.proc; this.proc = null;
    const jobs = [];
    if (p) { p.stdin.end(); jobs.push(Promise.race([new Promise(r => p.once('exit', r)), new Promise(r => setTimeout(r, 1200))])); }
    if (had) jobs.push(new Promise(r => setTimeout(r, 200)), Promise.race([Promise.all([this.chat.sync(true), this.profile.sync()]), new Promise(r => setTimeout(r, 2500))]));
    await Promise.all(jobs);
  }
}

module.exports = { Convive };
