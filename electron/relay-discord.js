// Rempart — relais : lecture et écriture des messages du fil privé (REST seulement, sans connecter le bot).
'use strict';
const { REST } = require('discord.js');

const TAG = 'rempart-relais';
const LINE = new RegExp(`^${TAG} (lease|want|data) (\\{.*\\})$`);

class Depot {
  constructor({ token, thread, api }) {
    this.thread = String(thread);
    this.rest = new REST(Object.assign({ version: '10', timeout: 15000, retries: 1 }, api ? { api } : {})).setToken(token);
  }
  get path() { return `/channels/${this.thread}/messages`; }
  body(kind, data) { return { content: `${TAG} ${kind} ${JSON.stringify(data)}`, allowed_mentions: { parse: [] } }; }

  /** Messages du relais, du plus récent au plus ancien, avec l'heure de Discord. */
  async list() {
    const r = await this.rest.queueRequest({ method: 'GET', fullRoute: this.path, query: new URLSearchParams({ limit: '50' }) });
    const now = Date.parse(r.headers.get('date')) || Date.now();
    const items = [];
    for (const m of await r.json()) {
      const x = m.author && m.author.bot && LINE.exec(m.content || '');
      if (!x) continue;
      let data; try { data = JSON.parse(x[2]); } catch (e) { continue; }
      items.push({ id: m.id, kind: x[1], data, at: Date.parse(m.edited_timestamp || m.timestamp), url: m.attachments && m.attachments[0] ? m.attachments[0].url : null });
    }
    items.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
    return { now, items };
  }
  async post(kind, data, file) {
    const m = await this.rest.post(this.path, { body: Object.assign(this.body(kind, data), { flags: 4096 }), files: file ? [{ name: 'relais.bin', data: file, contentType: 'application/octet-stream' }] : undefined });
    return m.id;
  }
  async edit(id, kind, data) { await this.rest.patch(`${this.path}/${id}`, { body: this.body(kind, data) }); }
  async del(id) { await this.rest.delete(`${this.path}/${id}`); }
  async fetch(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error('données du relais : HTTP ' + r.status);
    return Buffer.from(await r.arrayBuffer());
  }
  async drop() { await this.rest.delete(`/channels/${this.thread}`); }
}

module.exports = { Depot };
