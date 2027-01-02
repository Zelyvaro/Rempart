// Rempart — le bot hébergé par le téléphone. Lancé par le service Android (BotService) avec le moteur Node embarqué.
// Première ligne de stdin = configuration (token compris : jamais en argument ni sur le disque), puis commandes JSON.
// stdout = une ligne JSON par information. S'arrête quand stdin se ferme.
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const out = o => { try { process.stdout.write(JSON.stringify(o) + '\n'); } catch (e) { /* service arrêté */ } };
const log = m => out({ t: 'log', m: `[${new Date().toISOString()}] ${m}` });
process.on('uncaughtException', e => log('erreur : ' + (e && e.stack || e)));
process.on('unhandledRejection', e => log('erreur : ' + (e && e.stack || e)));

let core = null;
async function start(c) {
  const { Store } = require('../electron/store');
  const { Bot } = require('../electron/bot');
  const { Hub } = require('../electron/hub');
  const { createApi } = require('../electron/api');
  const { Relay } = require('../electron/relay');
  const { Depot } = require('../electron/relay-discord');
  const { NoConvive } = require('./convive-absent');
  fs.mkdirSync(c.dir, { recursive: true });
  const prefs = path.join(c.dir, 'presence.json');
  let presence; try { presence = JSON.parse(fs.readFileSync(prefs, 'utf8')); } catch (e) { /* par défaut */ }
  const store = new Store(path.join(c.dir, 'data'));
  const bot = new Bot(store, { presence, api: c.api });
  const convive = new NoConvive();
  bot.convive = convive;
  const savePresence = p => { try { fs.writeFileSync(prefs, JSON.stringify(p)); } catch (e) { /* disque plein */ } };
  let hub = null;
  const nope = () => { const e = new Error('Cette action se fait depuis le PC.'); e.expected = true; throw e; };
  const api = createApi({ bot, store, convive, hub: () => hub, host: { saveToken: nope, savePresence, info: () => ({ version: c.version }), openPath: () => null } });
  // Joignable par l'appli de ce téléphone uniquement.
  hub = new Hub({ appDir: path.join(__dirname, 'vide'), dataDir: c.dir, version: c.version, port: c.port || 47910, api, bind: '127.0.0.1', name: c.name, localName: c.name });
  bot.token = c.token;
  const relay = new Relay({
    id: c.id, role: 'tel', name: c.name, key: Buffer.from(c.key, 'base64'), bot, store, dir: c.dir,
    depot: new Depot({ token: c.token, thread: c.thread, api: c.api }),
    extra: () => ({ presence: bot.presence }), apply: x => { if (x.presence) { bot.setPresence(x.presence); savePresence(bot.presence); } },
    times: c.times,
  });
  bot.relay = relay;

  let last = '';
  const tell = () => {
    const s = bot.status(), r = relay.state();
    const o = { t: 'state', mode: r.mode, holder: r.holder, error: r.error || s.error, bot: s.state, name: s.user ? s.user.name : null, guilds: s.guilds, port: hub.port, token: hub.localToken, id: hub.cfg.id };
    const k = JSON.stringify(o);
    if (k !== last) { last = k; out(o); }
  };
  let gT = null;
  const who = ev => {
    const g = bot.client && bot.client.guilds.cache.get(ev.guild), m = g && ev.user && g.members.cache.get(ev.user);
    return m ? { id: m.id, name: m.displayName, avatar: m.displayAvatarURL({ size: 64 }) } : null;
  };
  bot.on('status', st => { hub.broadcast({ t: 'bot', data: st }); tell(); });
  bot.on('guilds', () => { clearTimeout(gT); gT = setTimeout(() => hub.broadcast({ t: 'guilds', data: api.guildList() }), 400); });
  bot.on('event', ev => hub.broadcast({ t: 'event', data: Object.assign({ who: who(ev) }, ev) }));
  bot.on('ticketMessage', m => hub.broadcast({ t: 'ticketMessage', data: m }));
  bot.on('guildChanged', g => hub.broadcast({ t: 'meta', data: { g } }));
  bot.on('log', log); hub.on('log', log); relay.on('log', log);
  relay.on('state', tell);
  relay.on('ended', () => out({ t: 'ended' }));
  const listen = n => hub.start().then(tell).catch(e => { log('port : ' + e.message); if (n < 20) setTimeout(() => listen(n + 1), 3000); });
  await listen(0);
  core = { relay, hub, store };
  relay.start();
  tell();
}

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  if (core) { await core.relay.release(false, 8000); core.hub.stop(); core.store.close(); }
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', l => {
  let m; try { m = JSON.parse(l); } catch (e) { return; }
  if (m.c === 'start' && !core) start(m).catch(e => { log('démarrage : ' + (e && e.stack || e)); out({ t: 'state', mode: 'off', error: String(e && e.message || e) }); });
  else if (m.c === 'stop') stop();
  else if (m.c === 'look' && core) { core.relay.lookAt = 0; core.relay.tick(); }
});
rl.on('close', stop);
out({ t: 'hello', node: process.version });
