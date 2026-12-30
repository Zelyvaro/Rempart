// Rempart — Spotify par son propre outil de commande (spotify_cli.exe, livré avec l'appli) : ni clé ni compte développeur.
'use strict';
const { execFile } = require('child_process');
const path = require('path');

const PLACES = [
  path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'spotify_cli.exe'), // Microsoft Store
  path.join(process.env.APPDATA || '', 'Spotify', 'spotify_cli.exe'),                       // installeur classique
];
const fail = (msg) => { const e = new Error(msg); e.expected = true; return e; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const URI = /^spotify:(track|album|playlist|artist|episode):[A-Za-z0-9]{22}$/;

function exec(exe, args) {
  return new Promise((ok, ko) => execFile(exe, args, { windowsHide: true, timeout: 12000, maxBuffer: 8 << 20, encoding: 'utf8' }, (e, out, err) => {
    if (!e) return ok(out);
    if (e.code === 'ENOENT') return ko(e);
    const x = fail('Spotify n’a pas répondu.'); x.detail = `${args[0]} : ${String(err || out || e.message).trim().slice(0, 200)}`; return ko(x);
  }));
}
let found = null;
async function run(args) {
  for (const exe of found ? [found] : PLACES) {
    try { const out = await exec(exe, args); found = exe; return out; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  found = null;
  throw fail('La recherche demande une version récente de Spotify.');
}
const json = async args => { const out = await run([...args, '--format', 'json']); try { return JSON.parse(out); } catch (e) { throw fail('Spotify n’a pas répondu.'); } };

/** Lien ou adresse Spotify collés tels quels. */
function uriOf(s) {
  s = String(s || '').trim();
  if (URI.test(s)) return s;
  const m = /^https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist|episode)\/([A-Za-z0-9]{22})(?:[?#/]|$)/.exec(s);
  return m ? `spotify:${m[1]}:${m[2]}` : null;
}
async function search(q, limit) {
  // Le texte vient d'un membre : un seul argument, jamais pris pour une option.
  q = String(q || '').replace(/[\u0000-\u001f]/g, ' ').trim().replace(/^[-\s]+/, '').slice(0, 100);
  if (!q) return [];
  const r = await json(['search', q, '--type', 'track', '--limit', String(limit || 1)]);
  return (r.tracks || []).filter(t => URI.test(t.uri)).map(t => ({ uri: t.uri, name: String(t.name || ''), artist: (t.artists || []).join(', ') }));
}

let chain = Promise.resolve();
const serial = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

const add = uri => serial(() => run(['queue', 'add', uri]));
/** Lance un titre tout de suite. Il passe par la file d'attente : la playlist en cours reprend après lui. */
const play = uri => serial(async () => {
  if (!uri.startsWith('spotify:track:')) { await run(['play', uri]); return; }
  let before = null;
  try {
    before = (await json(['now-playing'])).currently_playing;
    if (!before || !before.uri) throw new Error('rien en cours');
    if (before.uri === uri) throw new Error('déjà en cours');
    await run(['queue', 'add', uri]);
    const next = (await json(['queue'])).next_tracks || [];
    const at = next.findIndex(t => t.uri === uri && t.provider !== 'context');
    if (at < 0) throw new Error('absent de la file');
    if (at > 0) await run(['queue', 'move', String(at), '0']);
    await run(['next']);
    for (let i = 0; i < 4; i++) {
      await wait(250);
      const now = (await json(['now-playing'])).currently_playing;
      if (now && now.uri !== before.uri) { if (!now.is_playing) await run(['play']); return; }
    }
  } catch (e) { /* on lance directement */ }
  await run(['play', uri]);
});
const order = a => serial(async () => {
  if (a !== 'toggle') { await run([a === 'prev' ? 'previous' : 'next']); return; }
  const now = (await json(['now-playing'])).currently_playing;
  await run([now && now.is_playing ? 'pause' : 'play']);
});

module.exports = { search, play, add, order, uriOf, URI };
