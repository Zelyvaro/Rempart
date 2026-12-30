// Rempart — nom et logo du bot pendant la diffusion, sur ce serveur seulement. Les siens reviennent quand il sort.
// Ce qui a été remplacé est noté avant chaque changement : même après un plantage, il est remis au prochain démarrage.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const fail = (msg) => { const e = new Error(msg); e.expected = true; return e; };
const AGAIN = 10 * 60000; // Discord limite les changements de photo : on réessaie plus tard

class Profile {
  constructor(cv, dir) {
    this.cv = cv; this.chain = Promise.resolve();
    this.file = path.join(dir, 'convive-logo.png'); this.old = path.join(dir, 'convive-logo-avant.png');
    this.logo = this.read(this.file); this.id = this.hash(this.logo);
  }
  read(f) { try { return fs.readFileSync(f); } catch (e) { return null; } }
  hash(b) { return b ? crypto.createHash('sha1').update(b).digest('hex').slice(0, 12) : null; }
  dataUrl(b = this.logo) { return b ? `data:image/${b[0] === 0xFF ? 'jpeg' : 'png'};base64,${b.toString('base64')}` : null; }
  setLogo(url) {
    if (url === null) { this.logo = null; this.id = null; fs.rmSync(this.file, { force: true }); return; }
    const m = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(url || ''));
    const b = m && Buffer.from(m[1], 'base64');
    if (!b || b.length > 1.4e6 || !(b.readUInt32BE(0) === 0x89504E47 || (b[0] === 0xFF && b[1] === 0xD8))) throw fail('Image invalide.');
    fs.writeFileSync(this.file, b);
    this.logo = b; this.id = this.hash(b);
  }
  wears(gid) { return !!(this.cv.worn && this.cv.worn.g === String(gid)); }

  /** check : le pseudo a pu être remis entre-temps (bot redémarré), on compare avec Discord. */
  sync(check) {
    clearTimeout(this.t);
    this.chain = this.chain.then(() => this.apply(check)).catch(e => { this.cv.log('profil : ' + e.message); this.t = setTimeout(() => this.sync(), AGAIN); });
    return this.chain;
  }
  async apply(check) {
    const cv = this.cv;
    if (!cv.bot.ready) return;
    const want = cv.live && cv.place && (cv.voice === 'ready' || this.wears(cv.place.g)) ? cv.place.g : null;
    if (cv.worn && cv.worn.g !== want) await this.undress();
    if (!want) return;
    const g = cv.bot.guild(want), me = g && g.members.me;
    if (!me) return;
    const w = cv.worn || (cv.worn = { g: want, nick: me.nickname || null, name: null, logo: null, avatar: null });
    if (check && w.name && me.nickname !== w.name) w.name = null;
    let missed = null;
    if ((cv.name || w.name) && (w.name !== cv.name)) {
      const was = w.name; w.name = cv.name || null; cv.save();
      try { await g.members.editMe({ nick: cv.name || w.nick }); } catch (e) { w.name = was; cv.save(); missed = e; }
    }
    if (w.logo !== this.id) await this.photo(g, me, w);
    if (missed) throw missed;
  }
  async photo(g, me, w) {
    if (this.id) {
      if (!w.logo) {
        fs.rmSync(this.old, { force: true });
        if (me.avatar) { const r = await fetch(me.avatarURL({ extension: 'png', size: 1024 })); if (!r.ok) throw new Error('photo actuelle illisible'); fs.writeFileSync(this.old, Buffer.from(await r.arrayBuffer())); }
      }
      const id = this.id;
      const m = await g.members.editMe({ avatar: this.dataUrl() });
      w.logo = id; w.avatar = m.avatar; this.cv.save();
    } else await this.photoBack(g, w);
  }
  async photoBack(g, w) {
    if (!w.logo) return;
    await g.members.editMe({ avatar: this.dataUrl(this.read(this.old)) });
    w.logo = null; w.avatar = null; this.cv.save();
    fs.rmSync(this.old, { force: true });
  }
  async undress() {
    const cv = this.cv, w = cv.worn, g = cv.bot.guild(w.g);
    if (g) {
      if (w.name) { await g.members.editMe({ nick: w.nick }); w.name = null; cv.save(); }
      await this.photoBack(g, w);
    }
    cv.worn = null; cv.save();
  }
}

module.exports = { Profile };
