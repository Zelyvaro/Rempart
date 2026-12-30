// Rempart MCP — liaison WebSocket avec Rempart (hub local, port 47900). Même protocole que l'app Android.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.REMPART_MCP_DIR || path.join(os.homedir(), '.rempart-mcp');
const TOKEN_FILE = path.join(DIR, 'jeton.json');
const PORT = Number(process.env.REMPART_PORT) || 47900;
const URL_WS = `ws://127.0.0.1:${PORT}/ws`;
const DEVICE = 'Claude';

function loadToken() { try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')).token || ''; } catch (e) { return ''; } }
function saveToken(token) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({ token }), { mode: 0o600 });
}

class Rempart {
  constructor() { this.ws = null; this.opening = null; this.seq = 0; this.wait = new Map(); this.version = null; }

  /** first : premier message envoyé (auth ou pair). */
  open(first) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(URL_WS);
      let done = false, token = null;
      const end = (err) => {
        if (done) return;
        done = true; clearTimeout(timer);
        if (err) { try { ws.close(); } catch (e) { /* déjà fermé */ } reject(err); } else { this.ws = ws; resolve(token); }
      };
      const timer = setTimeout(() => end(new Error('Rempart ne répond pas.')), 8000);
      ws.onopen = () => ws.send(JSON.stringify(first));
      ws.onerror = () => end(new Error('Rempart n’est pas lancé sur ce PC.'));
      ws.onclose = () => {
        end(new Error('Connexion fermée par Rempart.'));
        if (this.ws === ws) this.ws = null;
        for (const [id, w] of this.wait) if (w.ws === ws) { this.wait.delete(id); clearTimeout(w.timer); w.reject(new Error('Connexion à Rempart perdue : vérifie le résultat avant de recommencer.')); }
      };
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.t === 'hello') this.version = m.version;
        else if (m.t === 'paired') token = m.token;
        else if (m.t === 'auth') end(m.ok ? null : new Error(m.error === 'unknown' ? 'Claude n’est plus appairé à Rempart : relance « node mcp/appairer.js ».' : m.error));
        else if (m.t === 'res' && this.wait.has(m.id)) {
          const w = this.wait.get(m.id);
          this.wait.delete(m.id); clearTimeout(w.timer);
          if (m.ok) w.resolve(m.data); else w.reject(new Error(m.error));
        }
      };
    });
  }

  async pair(code) {
    const token = await this.open({ t: 'pair', code: String(code), device: DEVICE });
    if (!token) throw new Error('Rempart n’a pas renvoyé de jeton.');
    saveToken(token);
  }

  async connect() {
    if (this.ws && this.ws.readyState === 1) return;
    if (!this.opening) {
      const token = loadToken();
      if (!token) throw new Error('Claude n’est pas encore appairé à Rempart : lance « node mcp/appairer.js ».');
      this.opening = this.open({ t: 'auth', token }).finally(() => { this.opening = null; });
    }
    await this.opening;
  }

  async call(method, args) {
    await this.connect();
    const ws = this.ws;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.wait.delete(id); reject(new Error('Rempart n’a pas répondu à temps : vérifie le résultat avant de recommencer.')); }, 60000);
      this.wait.set(id, { ws, resolve, reject, timer });
      ws.send(JSON.stringify({ t: 'rpc', id, m: method, a: args || {} }));
    });
  }

  close() { if (this.ws) this.ws.close(); }
}

module.exports = { Rempart, DIR };
