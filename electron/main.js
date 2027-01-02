// Rempart — processus principal Electron (Windows) : fenêtre, zone de notification, bot Discord, hub local et mises à jour.
'use strict';
const { app, BrowserWindow, ipcMain, protocol, net, shell, Menu, Tray, nativeImage, nativeTheme, safeStorage, Notification, dialog, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const APP_DIR = path.join(__dirname, '..', 'app');
const REPO = 'Zelyvaro/Rempart';
const VERSION = app.getVersion();
const HIDDEN = process.argv.includes('--hidden');
const TEST = !!process.env.VIGIL_DATA;
let win = null, tray = null, bot = null, hub = null, api = null, store = null, convive = null, quitting = false;

app.setAppUserModelId('com.primesyntax.vigil');
if (process.env.VIGIL_DATA) app.setPath('userData', process.env.VIGIL_DATA);
else migrateLegacyData();

/** L'app s'appelait « Vigil » jusqu'à la 1.0.2 : on reprend son dossier de données (token, réglages, base, appareils). */
function migrateLegacyData() {
  try {
    const appData = app.getPath('appData');
    const oldDir = path.join(appData, 'Vigil'), newDir = app.getPath('userData');
    if (!fs.existsSync(path.join(oldDir, 'data')) || fs.existsSync(path.join(newDir, 'data'))) return;
    try { if (!fs.existsSync(newDir)) { fs.renameSync(oldDir, newDir); return; } } catch (e) { /* dossier occupé : copie */ }
    fs.cpSync(oldDir, newDir, { recursive: true, force: true });
  } catch (e) { /* on démarre à neuf */ }
}
nativeTheme.themeSource = 'dark';

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

if (!TEST && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

/* ───────── Réglages de l'application ───────── */
const SETTINGS = () => path.join(app.getPath('userData'), 'desktop.json');
const DEFAULTS = { notify: true, presence: null };
function readSettings() { try { return Object.assign({}, DEFAULTS, JSON.parse(fs.readFileSync(SETTINGS(), 'utf8'))); } catch (e) { return Object.assign({}, DEFAULTS); } }
function writeSettings(s) { try { fs.writeFileSync(SETTINGS(), JSON.stringify(s, null, 2)); } catch (e) { /* lecture seule */ } }
function setSetting(key, value) {
  const s = readSettings();
  if (key === 'notify') s.notify = !!value;
  writeSettings(s);
  return info();
}

/** Démarrage avec Windows : toujours actif (exigé), réappliqué à chaque lancement. */
function forceAutostart() {
  if (!app.isPackaged || TEST) return;
  try { app.setLoginItemSettings({ openAtLogin: true, enabled: true, name: 'Rempart', path: process.execPath, args: ['--hidden'] }); } catch (e) { /* registre indisponible */ }
}

/* ───────── Jeton du bot (chiffré par Windows) ───────── */
const SECRET = () => path.join(app.getPath('userData'), 'token.bin');
function saveToken(t) {
  const buf = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t) : Buffer.from('plain:' + t, 'utf8');
  fs.writeFileSync(SECRET(), buf);
}
function loadToken() {
  try {
    const buf = fs.readFileSync(SECRET());
    if (buf.slice(0, 6).toString() === 'plain:') return buf.slice(6).toString('utf8');
    return safeStorage.decryptString(buf);
  } catch (e) { return ''; }
}

/* ───────── Relais : le téléphone prend le bot quand ce PC est éteint ───────── */
const RELAY = () => path.join(app.getPath('userData'), 'relay.bin');
function loadRelay() {
  try {
    const buf = fs.readFileSync(RELAY());
    return JSON.parse(buf.slice(0, 6).toString() === 'plain:' ? buf.slice(6).toString('utf8') : safeStorage.decryptString(buf));
  } catch (e) { return null; }
}
function saveRelay(r) {
  if (!r) { fs.rmSync(RELAY(), { force: true }); return; }
  const t = JSON.stringify(r);
  fs.writeFileSync(RELAY(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t) : Buffer.from('plain:' + t, 'utf8'));
}
const API_URL = TEST ? process.env.VIGIL_API : undefined; // faux Discord des tests
let offer = null;
function startRelay(r, token) {
  const { Relay } = require('./relay');
  const { Depot } = require('./relay-discord');
  bot.token = token;
  const relay = new Relay({
    id: r.id, role: 'pc', name: os.hostname(), key: Buffer.from(r.key, 'base64'), bot, store, dir: app.getPath('userData'),
    depot: new Depot({ token, thread: r.thread, api: API_URL }),
    extra: () => ({ presence: bot.presence }),
    apply: x => { if (x.presence) { bot.setPresence(x.presence); const s = readSettings(); s.presence = bot.presence; writeSettings(s); } },
    times: TEST && process.env.VIGIL_RELAY_TIMES ? JSON.parse(process.env.VIGIL_RELAY_TIMES) : undefined,
  });
  relay.device = r.device;
  relay.on('log', m => log(m));
  relay.on('ended', () => { saveRelay(null); bot.relay = null; bot.emit('status', bot.status()); aloneAgain(false, relay); });
  bot.relay = relay;
  relay.start();
}
function logsOf(g) {
  const { ChannelType, PermissionFlagsBits: F } = require('discord.js');
  const parent = g.channels.cache.get(bot.cfg(g.id).logs.channel);
  const no = m => { const e = new Error(m); e.expected = true; throw e; };
  if (!parent || parent.type !== ChannelType.GuildText) no('Choisis d’abord un salon de logs pour ce serveur.');
  if (!parent.permissionsFor(g.members.me).has([F.ViewChannel, F.CreatePrivateThreads, F.SendMessagesInThreads, F.ManageThreads])) no(`Le bot ne peut pas créer de fil privé dans #${parent.name}.`);
  return parent;
}
/** Relais coupé : sans le témoin, le téléphone a peut-être le bot, on lui laisse le temps de s'arrêter avant de relancer celui du PC. */
function aloneAgain(held, r) {
  setTimeout(() => { if (!bot.relay && !bot.ready && bot.state !== 'connecting' && !quitting) bot.start(); }, held ? 0 : r.T.fence + 5000);
}
const relayHost = {
  /** Demande faite depuis le téléphone : la fenêtre du PC s'ouvre pour confirmer. */
  ask(ctx) {
    const no = m => { const e = new Error(m); e.expected = true; throw e; };
    if (!ctx.device) no('Cette action se fait depuis le téléphone.');
    if (bot.relay) no('Un téléphone prend déjà le relais.');
    if (!bot.ready) no('Le bot est hors ligne.');
    if (!TEST) showWindow();
    for (const c of hub.clients) if (c.auth && c.local) c.send({ t: 'relayAsk', data: { device: ctx.device } });
    log('relais : demandé par le téléphone');
    return null;
  },
  /** Propose au téléphone de devenir le relais. Le clic sur ce PC vaut autorisation ; il reste à accepter sur le téléphone. */
  async enable(device, guild) {
    const fail = m => { const e = new Error(m); e.expected = true; return e; };
    if (bot.relay) throw fail('Un téléphone prend déjà le relais.');
    const c = [...hub.clients].find(x => x.device === device && x.auth);
    if (!c) throw fail('Ouvre Rempart sur le téléphone, sur le même Wi-Fi que ce PC.');
    logsOf(guild);
    log('relais : proposé au téléphone');
    const ecdh = crypto.createECDH('prime256v1');
    offer = { device, guild: guild.id, ecdh, until: Date.now() + 120000 };
    c.send({ t: 'relayOffer', data: { pub: ecdh.generateKeys('base64'), name: os.hostname() } });
    return null;
  },
  async accept(ctx, a) {
    const o = offer;
    const fail = m => { const e = new Error(m); e.expected = true; return e; };
    if (!o || !ctx.device || ctx.device !== o.device || Date.now() > o.until) throw fail('Demande expirée : recommence depuis le PC.');
    offer = null;
    if (a.refuse) { hub.broadcast({ t: 'relayRefused', data: {} }); return null; }
    const g = bot.guild(o.guild), token = loadToken();
    if (!g || !token) throw fail('Le bot est hors ligne.');
    const { ChannelType } = require('discord.js');
    const parent = logsOf(g);
    const secret = crypto.hkdfSync('sha256', o.ecdh.computeSecret(Buffer.from(String(a.pub || ''), 'base64')), Buffer.alloc(0), 'rempart-relais', 32);
    const th = await parent.threads.create({ name: 'relais-rempart', type: ChannelType.PrivateThread, invitable: false, autoArchiveDuration: 10080, reason: 'Rempart : relais PC et téléphone' });
    const r = { id: 'pc-' + crypto.randomBytes(6).toString('hex'), key: crypto.randomBytes(32).toString('base64'), thread: th.id, device: o.device };
    saveRelay(r);
    startRelay(r, token);
    const iv = crypto.randomBytes(12), ci = crypto.createCipheriv('aes-256-gcm', Buffer.from(secret), iv);
    const data = Buffer.concat([ci.update(JSON.stringify({ id: 'tel-' + o.device, token, key: r.key, thread: r.thread })), ci.final(), ci.getAuthTag()]);
    hub.pushPairInfo();
    return { iv: iv.toString('base64'), data: data.toString('base64') };
  },
  async disable() {
    const r = bot.relay;
    if (!r) return null;
    const held = !!r.mine;
    bot.relay = null;
    saveRelay(null);
    await r.end().catch(e => log('relais : ' + e.message));
    aloneAgain(held, r);
    bot.emit('status', bot.status());
    hub.pushPairInfo();
    return null;
  },
};

/* ───────── Mises à jour (installateur Rempart) ───────── */
let upd = { status: 'idle' };
function sendUpd(patch) {
  upd = Object.assign({}, upd, patch);
  if (win && !win.isDestroyed()) win.webContents.send('vigil:update', upd);
}
function cmp(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}
function getJson(url, hops = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Rempart-Desktop', Accept: 'application/vnd.github+json' } }, res => {
      // Dépôt renommé : GitHub répond par une redirection.
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) { res.resume(); resolve(getJson(new URL(res.headers.location, url).toString(), hops + 1)); return; }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}
async function checkUpdate() {
  if (!app.isPackaged) { sendUpd({ status: 'uptodate' }); return; }
  if (upd.status === 'downloading' || upd.status === 'ready') { sendUpd({}); return; }
  sendUpd({ status: 'checking' });
  try {
    const rel = await getJson(`https://api.github.com/repos/${REPO}/releases/latest`);
    const asset = (rel.assets || []).find(a => /^Rempart-Setup-.*\.exe$/i.test(a.name));
    if (!asset || cmp(rel.tag_name, VERSION) <= 0) { sendUpd({ status: 'uptodate' }); return; }
    await download(asset, rel.tag_name.replace(/^v/, ''));
  } catch (e) { sendUpd({ status: 'error', message: 'Mise à jour impossible' }); }
}
function download(asset, version) {
  return new Promise((resolve, reject) => {
    const dir = path.join(os.tmpdir(), 'Rempart-update');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, asset.name);
    sendUpd({ status: 'downloading', version, percent: 0 });
    const get = (url, hops) => {
      https.get(url, { headers: { 'User-Agent': 'Rempart-Desktop', Accept: 'application/octet-stream' } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 8) { res.resume(); get(res.headers.location, hops + 1); return; }
        if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
        const total = Number(res.headers['content-length']) || asset.size || 0;
        let done = 0, last = -1;
        const hash = crypto.createHash('sha256');
        const out = fs.createWriteStream(file);
        res.on('data', c => {
          done += c.length; hash.update(c);
          const p = total ? Math.floor(done * 100 / total) : 0;
          if (p !== last) { last = p; sendUpd({ status: 'downloading', version, percent: p }); }
        });
        res.pipe(out);
        out.on('finish', () => {
          const digest = 'sha256:' + hash.digest('hex');
          if (asset.digest && asset.digest !== digest) { fs.rmSync(file, { force: true }); reject(new Error('Empreinte invalide')); return; }
          sendUpd({ status: 'ready', version, file });
          resolve();
        });
        out.on('error', reject);
      }).on('error', reject);
    };
    get(asset.browser_download_url, 0);
  });
}
function installUpdate() {
  if (upd.status !== 'ready' || !upd.file || !fs.existsSync(upd.file)) return;
  installUpdate.done = true;
  spawn(upd.file, ['--update', '--pid', String(process.pid)], { detached: true, stdio: 'ignore' }).unref();
  quitting = true;
  setTimeout(() => app.quit(), 200);
}

/* ───────── Bot + hub ───────── */
function info() {
  const s = readSettings();
  return {
    version: VERSION, autostart: app.isPackaged && !TEST ? app.getLoginItemSettings({ path: process.execPath, args: ['--hidden'] }).openAtLogin : true,
    data: app.getPath('userData'), notify: s.notify, port: hub ? hub.port : null, hubError, hostname: os.hostname(),
  };
}
let hubError = null;
function startCore() {
  const { Store } = require('./store');
  const { Bot } = require('./bot');
  const { Hub } = require('./hub');
  const { createApi } = require('./api');
  const { Convive } = require('./convive');
  store = new Store(path.join(app.getPath('userData'), 'data'));
  const s = readSettings();
  bot = new Bot(store, { presence: s.presence || undefined, api: API_URL });
  convive = new Convive({
    bot, dataDir: app.getPath('userData'),
    exe: app.isPackaged ? path.join(process.resourcesPath, 'engine', 'RempartAudio.exe') : path.join(__dirname, '..', 'engine', 'bin', 'Release', 'net48', 'RempartAudio.exe'),
  });
  bot.convive = convive; // boutons et commandes des membres
  api = createApi({
    bot, store, convive, hub: () => hub,
    host: {
      saveToken,
      relay: relayHost,
      tokenChanged: () => { if (bot.relay) relayHost.disable(); }, // le téléphone a l'ancien token : à relier de nouveau
      savePresence: p => { const x = readSettings(); x.presence = p; writeSettings(x); },
      info,
      openPath: what => {
        if (what === 'data') return shell.openPath(app.getPath('userData'));
        if (what === 'transcripts') return shell.openPath(store.transcripts);
        if (what && fs.existsSync(what) && what.startsWith(store.transcripts)) return shell.openPath(what);
        return null;
      },
    },
  });
  hub = new Hub({ appDir: APP_DIR, dataDir: app.getPath('userData'), version: VERSION, port: process.env.VIGIL_PORT, api });
  hub.on('log', m => log(m));
  hub.on('clients', () => updateTray());

  // Convive → interfaces ouvertes sur sa page (l'état va à toutes : la barre latérale montre la diffusion)
  const onPage = c => c.convive;
  const watchers = () => { try { convive.watch([...hub.clients].some(onPage)); } catch (e) { log(e.message); } };
  hub.on('clients', watchers);
  hub.on('watchers', watchers);
  convive.on('state', st => { hub.broadcast({ t: 'convive', data: st }); updateTray(); });
  convive.on('apps', l => hub.broadcast({ t: 'conviveApps', data: l }, onPage));
  convive.on('icon', i => hub.broadcast({ t: 'conviveIcon', data: i }, onPage));
  convive.on('level', v => hub.broadcast({ t: 'conviveLevel', data: v }, onPage));
  convive.on('rooms', r => hub.broadcast({ t: 'conviveRooms', data: r }, onPage));
  convive.on('log', m => log(m));
  convive.on('notice', toastConvive);

  // Bot → interfaces
  let gT = null;
  bot.on('status', st => { hub.broadcast({ t: 'bot', data: st }); updateTray(); });
  bot.on('guilds', () => { clearTimeout(gT); gT = setTimeout(() => hub.broadcast({ t: 'guilds', data: api.guildList() }), 400); });
  const who = ev => {
    try {
      const g = bot.client && bot.client.guilds.cache.get(ev.guild);
      const m = g && ev.user && g.members.cache.get(ev.user);
      if (m) return { id: m.id, name: m.displayName, avatar: m.displayAvatarURL({ size: 64 }) };
      const u = ev.user && bot.client.users.cache.get(ev.user);
      return u ? { id: u.id, name: u.globalName || u.username, avatar: u.displayAvatarURL({ size: 64 }) } : null;
    } catch (e) { return null; }
  };
  bot.on('event', ev => { hub.broadcast({ t: 'event', data: Object.assign({ who: who(ev) }, ev) }); notify(ev); });
  bot.on('ticketMessage', m => hub.broadcast({ t: 'ticketMessage', data: m }));
  bot.on('guildChanged', g => hub.broadcast({ t: 'meta', data: { g } }));
  bot.on('log', m => log(m));

  const listen = tries => hub.start().then(() => { hubError = null; }).catch(e => {
    hubError = e.code === 'EADDRINUSE' ? `Le port ${hub.port} est déjà utilisé` : e.message;
    if (tries < 40) setTimeout(() => { try { hub.server.close(); } catch (er) { /* */ } listen(tries + 1); }, 3000);
  });
  listen(0);

  const token = process.env.VIGIL_NOBOT ? '' : loadToken();
  const relay = token && loadRelay();
  if (relay) startRelay(relay, token);
  else if (token) bot.start(token);
  else bot.setStatus('stopped', null);
}
const logFile = () => path.join(app.getPath('userData'), 'vigil.log');
function log(m) {
  const line = `[${new Date().toISOString()}] ${m}\n`;
  if (!app.isPackaged) process.stdout.write(line);
  try {
    const f = logFile();
    if (fs.existsSync(f) && fs.statSync(f).size > 2e6) fs.renameSync(f, f + '.1');
    fs.appendFileSync(f, line);
  } catch (e) { /* disque plein */ }
}

/** Notification Windows pour ce qui demande une réaction (fenêtre cachée ou non au premier plan). */
function notify(ev) {
  if (!readSettings().notify || !Notification.isSupported()) return;
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) return;
  const g = bot.client && bot.client.guilds.cache.get(ev.guild);
  const gname = g ? g.name : 'Serveur';
  const d = ev.data || {};
  let title = null, body = '';
  if (ev.kind === 'ticket.open') { title = `Nouveau ticket · ${gname}`; body = `#${String(d.number || '').padStart(4, '0')} ${d.type || ''} ${d.subject ? '— ' + d.subject : ''}`.trim(); }
  if (ev.kind === 'automod.raid') { title = `Alerte · ${gname}`; body = 'Activité suspecte détectée.'; }
  if (!title) return;
  const n = new Notification({ title, body, icon: path.join(APP_DIR, 'img', 'icon-192.png'), silent: false });
  n.on('click', () => { showWindow(); if (win) win.webContents.send('vigil:goto', { g: ev.guild, page: 'tickets' }); });
  n.show();
}

function toastConvive(n) {
  if (!readSettings().notify || !Notification.isSupported() || TEST) return;
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) return;
  const t = new Notification({ title: n.title, body: n.body, icon: path.join(APP_DIR, 'img', 'icon-192.png'), silent: true });
  t.on('click', () => { showWindow(); if (win) win.webContents.send('vigil:goto', { g: null, page: 'convive' }); });
  t.show();
}

/* ───────── Zone de notification ───────── */
let trayKey = '';
const STATE_LABEL = { online: 'En ligne', connecting: 'Connexion…', error: 'Erreur', stopped: 'Arrêté' };
function trayIcon(state) {
  const f = path.join(APP_DIR, 'img', state === 'online' ? 'tray-on.png' : 'tray-off.png');
  const img = nativeImage.createFromPath(fs.existsSync(f) ? f : path.join(APP_DIR, 'img', 'favicon.png'));
  return img.isEmpty() ? img : img.resize({ width: 16, height: 16 });
}
function updateTray() {
  if (!tray || !bot) return;
  const st = bot.status();
  const remotes = hub ? hub.remotes() : 0;
  const cv = convive ? convive.state() : {};
  const key = [st.state, st.guilds, remotes, st.user && st.user.tag, cv.live, cv.paused, cv.app && cv.app.name, cv.channelName].join('|');
  if (key === trayKey) return;
  trayKey = key;
  tray.setImage(trayIcon(st.state));
  tray.setToolTip(`Rempart — ${st.user ? st.user.name + ' · ' : ''}${STATE_LABEL[st.state] || st.state}${st.state === 'online' ? ` · ${st.guilds} serveur${st.guilds > 1 ? 's' : ''}` : ''}${remotes ? ` · ${remotes} appareil${remotes > 1 ? 's' : ''}` : ''}`);
  const on = st.state === 'online' || st.state === 'connecting';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Ouvrir Rempart', click: showWindow },
    { type: 'separator' },
    { label: `${st.user ? st.user.name : 'Bot'} · ${STATE_LABEL[st.state] || st.state}`, enabled: false },
    { label: on ? 'Arrêter le bot' : 'Démarrer le bot', enabled: on || st.hasToken, click: () => (on ? bot.userStop() : bot.userStart()) },
    { label: 'Redémarrer le bot', enabled: st.hasToken, click: () => bot.start() },
    { label: 'Inviter le bot sur un serveur', enabled: st.state === 'online', click: () => { const u = bot.inviteUrl(); if (u) shell.openExternal(u); } },
    ...(cv.live ? [
      { type: 'separator' },
      { label: `${cv.app.name} → ${cv.channelName || 'Vocal'}`, enabled: false },
      { label: cv.paused ? 'Reprendre la diffusion' : 'Mettre en pause', click: () => { try { convive.setPaused(!cv.paused); } catch (e) { /* déjà arrêtée */ } } },
      { label: 'Quitter le vocal', click: () => convive.leave() },
    ] : []),
    { type: 'separator' },
    { label: 'Quitter Rempart', click: () => { quitting = true; app.quit(); } },
  ]));
}
function createTray() {
  tray = new Tray(trayIcon('stopped'));
  tray.on('click', showWindow);
  trayKey = '';
  updateTray();
}

/* ───────── Fenêtre ───────── */
function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(false); return; }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
function createWindow(hidden) {
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 380, minHeight: 560,
    backgroundColor: '#08070F',
    title: 'Rempart',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#a29fbf', height: 40 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, backgroundThrottling: !process.env.VIGIL_SNAPSHOT,
      devTools: !app.isPackaged || !!process.env.VIGIL_DEVTOOLS,
    },
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => {
    if (process.env.VIGIL_SNAPSHOT) { win.setPosition(-4000, 0); win.showInactive(); return; }
    if (!hidden) win.show();
  });
  win.on('close', e => {
    if (quitting || process.env.VIGIL_SNAPSHOT) return;
    e.preventDefault();
    win.hide();
  });
  // Arrêt de Windows : on prévient le téléphone sans attendre (sinon il prend le relais après 3 minutes).
  win.on('session-end', () => { if (bot && bot.relay) bot.relay.release(false, 4000); });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); } });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    if (input.control && input.shift && input.key.toLowerCase() === 'i' && (!app.isPackaged || process.env.VIGIL_DEVTOOLS)) { win.webContents.toggleDevTools(); e.preventDefault(); }
  });
  win.loadURL('app://vigil/index.html' + (process.env.VIGIL_QUERY || ''));

  if (TEST) win.webContents.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || e.level === 3 || /error/i.test(m)) process.stdout.write('[page] ' + m + '\n'); });
  if (process.env.VIGIL_SNAPSHOT) {
    if (process.env.VIGIL_SIZE) { const [w, h] = process.env.VIGIL_SIZE.split('x').map(Number); win.setContentSize(w, h); }
    if (TEST && process.env.VIGIL_EVAL) win.webContents.once('did-finish-load', () => setTimeout(() => win.webContents.executeJavaScript(process.env.VIGIL_EVAL).catch(e => process.stdout.write('[eval] ' + e.message + '\n')), 1800));
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.VIGIL_SNAPSHOT, img.toPNG());
      quitting = true;
      app.quit();
    }, Number(process.env.VIGIL_SNAPSHOT_DELAY) || 4000));
  }
}

app.whenReady().then(() => {
  protocol.handle('app', req => {
    const { pathname } = new URL(req.url);
    const rel = decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(APP_DIR, rel));
    if (!file.startsWith(APP_DIR)) return new Response('Interdit', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });

  forceAutostart();
  startCore();

  ipcMain.handle('vigil:info', () => ({ port: hub.port, token: hub.localToken, error: hubError }));
  ipcMain.handle('vigil:settings', () => info());
  ipcMain.handle('vigil:set', (e, key, value) => setSetting(String(key), value));
  ipcMain.handle('vigil:save', async (e, name, text) => {
    const file = String(name || 'sauvegarde.json').replace(/[\\/:*?"<>|]+/g, '_');
    const r = await dialog.showSaveDialog(win, { title: 'Enregistrer la sauvegarde', defaultPath: path.join(app.getPath('documents'), file), filters: [{ name: 'Sauvegarde Rempart', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, String(text));
    return { where: r.filePath };
  });
  ipcMain.handle('vigil:open', (e, url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); });
  ipcMain.handle('vigil:update', (e, action) => {
    if (action === 'check') return checkUpdate();
    if (action === 'install') return installUpdate();
    return upd;
  });

  createTray();
  createWindow(HIDDEN);
  // Veille : le téléphone prend le bot, puis le rend au réveil.
  powerMonitor.on('suspend', () => { if (bot.relay) { convive.leave(); bot.relay.release(false, 4000); } });
  powerMonitor.on('resume', () => { if (bot.relay) bot.relay.start(); });
  if (app.isPackaged && !TEST) { setTimeout(() => checkUpdate(), 30000); setInterval(() => checkUpdate(), 4 * 60 * 60 * 1000); }
});

let stopping = false;
app.on('before-quit', e => {
  quitting = true;
  if (stopping || !bot) return;
  e.preventDefault();
  stopping = true;
  try { hub.stop(); } catch (er) { /* */ }
  Promise.race([convive.close().then(() => (bot.relay ? bot.relay.release(!!installUpdate.done, 8000) : null)).then(() => bot.stop(true)), new Promise(r => setTimeout(r, bot.relay ? 10000 : 4500))]).finally(() => { try { store.close(); } catch (er) { /* */ } app.quit(); });
});
app.on('window-all-closed', () => { if (quitting) app.quit(); });
// Une mise à jour téléchargée s'installe quand on quitte Rempart.
app.on('will-quit', () => {
  if (upd.status === 'ready' && upd.file && fs.existsSync(upd.file) && !installUpdate.done) {
    installUpdate.done = true;
    spawn(upd.file, ['--update', '--pid', String(process.pid), '--quiet'], { detached: true, stdio: 'ignore' }).unref();
  }
});
