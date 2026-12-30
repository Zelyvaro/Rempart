// Rempart — radios de Convive : flux officiels, lus directement par le moteur audio (aucune appli à ouvrir).
// Ajouter une radio = une ligne ici. « short » et « colors » dessinent sa vignette.
'use strict';

/** Volume remis à chaque lancement d'une radio : leur son est très fort, chacun monte le bot dans Discord. */
const VOLUME = 0.05;

const RADIOS = [
  { key: 'radio:skyrock', name: 'Skyrock', short: 'SKY', colors: ['#2B2F3A', '#0B0D12'], url: 'https://icecast.skyrock.net/s/natio_mp3_128k' },
  // Le flux de NRJ ne donne que le numéro du titre : son lecteur web en donne le nom.
  { key: 'radio:nrj', name: 'NRJ', short: 'NRJ', colors: ['#FF4B55', '#C4001A'], url: 'http://cdn.nrjaudio.fm/audio1/fr/30001/mp3_128.mp3', titles: nrj(158) },
];

const icon = r => 'data:image/svg+xml;base64,' + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${r.colors[0]}"/><stop offset="1" stop-color="${r.colors[1]}"/></linearGradient></defs><rect width="96" height="96" rx="24" fill="url(#g)"/><text x="48" y="59" text-anchor="middle" font-family="Segoe UI,Roboto,sans-serif" font-weight="800" font-size="31" fill="#fff">${r.short}</text></svg>`).toString('base64');
const ICONS = Object.fromEntries(RADIOS.map(r => [r.key, icon(r)]));
const LIST = RADIOS.map(r => ({ key: r.key, name: r.name }));
const find = key => RADIOS.find(r => r.key === key) || null;

/** Numéro du flux → { title, artist }, ou null (pub, jingle, service muet). */
function nrj(station) {
  return async id => {
    for (let i = 0; i < 4; i++) {
      if (i) await new Promise(r => setTimeout(r, 4000)); // leur lecteur suit parfois le flux de quelques secondes
      try {
        const r = await fetch(`https://players.nrjaudio.fm/wr_api/live/fr?act=get_cur&cp=utf8&id_radio_site=1&id_wr=${station}&fmt=json`, { signal: AbortSignal.timeout(5000) });
        const t = ((await r.json()).itms || []).find(x => String(x.sg || '').split('-')[0] === id);
        if (t && t.tit) return { title: String(t.tit).slice(0, 200), artist: String(t.art || '').slice(0, 200) };
      } catch (e) { /* on réessaie */ }
    }
    return null;
  };
}

module.exports = { VOLUME, RADIOS, LIST, ICONS, find };
