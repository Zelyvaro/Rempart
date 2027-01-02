// Rempart — Convive dans la discussion du salon vocal : panneau (titre, pochette, boutons) et commandes des membres.
'use strict';
const { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle: BS, EmbedBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle, PermissionFlagsBits: P, StringSelectMenuBuilder, escapeMarkdown } = require('discord.js');
const spotify = require('./convive-spotify');

const EPH = { flags: MessageFlags.Ephemeral };
const READ = 8000;  // un refus ou une erreur, visible du seul membre, s'efface après ce délai
const EVERY = 2500; // écart minimal entre deux mises à jour du panneau
const clean = s => escapeMarkdown(String(s || '')).slice(0, 200);
const label = t => `**${clean(t.name)}**${t.artist ? ` · ${clean(t.artist)}` : ''}`;

class Chat {
  constructor(cv) { this.cv = cv; this.chain = Promise.resolve(); this.sent = null; this.last = 0; this.cache = new Map(); this.typing = new Map(); this.orderAt = 0; }

  /* ───────── Panneau ───────── */
  /** Salon où le panneau doit être : celui de la diffusion, sinon aucun. */
  wanted() {
    const cv = this.cv, had = cv.panel && cv.place && cv.panel.channel === cv.place.channel;
    return cv.live && cv.controls && cv.place && (cv.voice === 'ready' || had) ? cv.place.channel : null;
  }
  sync(now) {
    clearTimeout(this.t);
    const go = () => { this.chain = this.chain.then(() => this.apply()).catch(e => this.cv.log('panneau : ' + e.message)); return this.chain; };
    if (now || !this.wanted()) return go();
    this.t = setTimeout(go, Math.max(700, this.last + EVERY - Date.now()));
    return this.chain;
  }
  async apply() {
    const cv = this.cv, want = this.wanted();
    if (!cv.bot.ready) return;
    if (cv.panel && cv.panel.channel !== want) await this.remove();
    if (!want) return;
    const g = cv.bot.guild(cv.place.g), c = g && g.channels.cache.get(want);
    const p = c && c.permissionsFor(g.members.me);
    if (!p || !p.has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) return;
    const { key, body } = this.payload(g);
    if (cv.panel) {
      if (key === this.sent) return;
      this.last = Date.now();
      try { await c.messages.edit(cv.panel.id, Object.assign({ attachments: [] }, body)); this.sent = key; return; } catch (e) {
        if (e.code !== 10008) throw e;
        cv.panel = null; // supprimé à la main : on le remet
      }
    }
    this.last = Date.now();
    const m = await c.send(body);
    cv.panel = { g: g.id, channel: c.id, id: m.id }; cv.save();
    this.sent = key;
    await this.tidy(c, m.id).catch(e => cv.log('ménage : ' + e.message));
  }
  /** Le panneau reste seul : les confirmations laissées par les versions d'avant sont retirées. Rien d'autre n'est touché. */
  async tidy(c, keep) {
    const me = this.cv.bot.client.user.id;
    for (const m of (await c.messages.fetch({ limit: 100 })).values()) {
      const ours = m.author.id === me && m.id !== keep && m.interactionMetadata && !m.embeds.length && /^(▶️|➕|📻|❌) /.test(m.content);
      if (ours) await c.messages.delete(m.id).catch(e => { if (e.code !== 10008) throw e; });
    }
  }
  async remove() {
    const cv = this.cv, old = cv.panel, g = cv.bot.guild(old.g), c = g && g.channels.cache.get(old.channel);
    if (c) { try { await c.messages.delete(old.id); } catch (e) { if (e.code !== 10008 && e.code !== 10003) throw e; } }
    cv.panel = null; this.sent = null; cv.save();
  }
  payload(g) {
    const cv = this.cv, m = cv.media, open = cv.source === 'live', on = open && m.has, radio = !!cv.radio(), playing = cv.playing();
    const e = new EmbedBuilder().setColor(cv.bot.color(g.id));
    const state = !open ? 'Coupé' : radio ? (cv.paused ? 'En pause' : 'En direct') : cv.paused ? 'Diffusion en pause' : !on ? 'En direct' : m.playing ? 'En lecture' : 'En pause';
    e.setAuthor({ name: `${cv.app.name} · ${state}` });
    e.setTitle(clean(on && m.title ? m.title : open ? cv.app.name : radio ? `${cv.app.name} ne répond pas` : `${cv.app.name} est fermée`) || '—');
    if (on && m.artist) e.setDescription(clean(m.artist));
    const art = on && m.cover && m.cover.title === m.title && m.cover.data ? m.cover.data : null;
    const files = [];
    if (art) { const jpg = art[0] === 0xFF; files.push(new AttachmentBuilder(art, { name: jpg ? 'pochette.jpg' : 'pochette.png' })); e.setThumbnail(`attachment://pochette.${jpg ? 'jpg' : 'png'}`); }
    const b = (id, emoji, style) => new ButtonBuilder().setCustomId('vg:cv:' + id).setEmoji(emoji).setStyle(style || BS.Secondary).setDisabled(id === 'find' ? !open : radio && id !== 'toggle' ? false : !on);
    const row = new ActionRowBuilder().addComponents(b('prev', '⏮️'), b('toggle', on && playing ? '⏸️' : '▶️', BS.Primary), b('next', '⏭️'));
    if (cv.isSpotify()) row.addComponents(b('find', '🔎').setLabel('Chercher'));
    const list = cv.sources();
    const pick = new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('vg:cv:src').setPlaceholder('Radio')
      .addOptions(list.slice(-25).map(s => ({ label: s.name.slice(0, 100), value: s.key.slice(0, 100), emoji: s.key.startsWith('radio:') ? '📻' : '🎵', default: s.key === cv.app.key }))));
    return { key: JSON.stringify([e.toJSON(), row.toJSON(), pick.toJSON(), art && art.length]), body: { embeds: [e], components: [row, pick], files, allowedMentions: { parse: [] } } };
  }

  /* ───────── Membres ───────── */
  /** « any » : reste permis quand la source est coupée, pour pouvoir en changer. */
  refusal(i, any) {
    const cv = this.cv;
    if (!cv.live || !cv.controls || !cv.place || cv.place.g !== i.guildId) return 'Rien n’est diffusé en ce moment.';
    const v = i.guild && i.guild.voiceStates.cache.get(i.user.id);
    if (!v || v.channelId !== cv.place.channel) return `Rejoins <#${cv.place.channel}> pour piloter la musique.`;
    if (cv.source !== 'live' && !any) return cv.radio() ? `${cv.app.name} ne répond pas.` : `${cv.app.name} est fermée.`;
    return null;
  }
  /** Deux clics presque simultanés ne comptent qu'une fois. */
  async order(a) {
    if (Date.now() - this.orderAt < 400) return;
    this.orderAt = Date.now();
    await this.cv.control(a);
  }
  async guarded(i, fn) {
    try { await fn(); } catch (e) {
      if (!e.expected || e.detail) this.cv.log(`${i.customId || i.commandName} : ${e.detail || e.message}`);
      await this.tell(i, '❌ ' + (e.expected ? e.message : 'Ça n’a pas marché.'));
    }
  }
  /** Mot adressé au seul membre, qui s'efface tout seul : la discussion du vocal ne garde que le panneau. */
  async tell(i, content) {
    const o = { content, allowedMentions: { parse: [] } };
    try {
      let id = '@original';
      if (i.deferred && i.isChatInputCommand()) await i.editReply(o);
      else if (i.deferred || i.replied) id = (await i.followUp(Object.assign(o, EPH))).id;
      else await i.reply(Object.assign(o, EPH));
      setTimeout(() => i.deleteReply(id).catch(() => {}), READ).unref();
    } catch (e) { /* interaction expirée */ }
  }
  /** Commande : réponse cachée, retirée dès que c'est fait. Le panneau montre le résultat. */
  silent(i, fn) { return this.guarded(i, async () => { await i.deferReply(EPH); await fn(); await i.deleteReply().catch(() => {}); }); }
  component(i) {
    const id = i.customId.split(':')[2], no = this.refusal(i, id === 'src' || (['prev', 'next'].includes(id) && !!this.cv.radio()));
    if (no) return this.tell(i, no);
    if (i.isModalSubmit()) return this.guarded(i, async () => { await i.deferUpdate(); await this.request(i, i.fields.getTextInputValue('titre')); });
    if (id === 'find') {
      const input = new TextInputBuilder().setCustomId('titre').setLabel('Titre ou artiste').setStyle(TextInputStyle.Short).setMinLength(2).setMaxLength(100).setRequired(true);
      return i.showModal(new ModalBuilder().setCustomId('vg:cv:find').setTitle('Lancer une musique').addComponents(new ActionRowBuilder().addComponents(input)));
    }
    if (id === 'src') return this.guarded(i, async () => { await i.deferUpdate(); this.cv.choose(i.values[0]); });
    if (!['prev', 'toggle', 'next'].includes(id)) return undefined;
    return this.guarded(i, async () => { await i.deferUpdate(); await this.order(id); });
  }
  command(i, name) {
    const no = this.refusal(i, name === 'radio');
    if (no) return this.tell(i, no);
    if (name === 'radio') return this.silent(i, () => this.cv.choose(i.options.getString('station')));
    if (name === 'jouer') {
      const text = i.options.getString('titre');
      if (!i.options.getBoolean('ensuite')) return this.silent(i, () => this.request(i, text));
      // Le panneau ne montre pas la suite : le membre voit son ajout quelques secondes.
      return this.guarded(i, async () => { await i.deferReply(EPH); await this.tell(i, `➕ ${label(await this.request(i, text, true))}`); });
    }
    return this.silent(i, () => this.order({ pause: 'toggle', suivant: 'next', precedent: 'prev' }[name]));
  }
  async request(i, text, later) {
    const uri = spotify.uriOf(text), known = uri && this.cache.get(uri);
    const t = await this.cv.request(text, !!later);
    return known || t;
  }
  async autocomplete(i) {
    const q = String(i.options.getFocused() || '').trim();
    let list = [];
    if (q.length >= 2 && !spotify.uriOf(q) && !this.refusal(i) && this.cv.isSpotify()) {
      // On attend la fin de la frappe : une seule recherche par pause.
      this.typing.set(i.user.id, i.id);
      await new Promise(r => setTimeout(r, 300));
      if (this.typing.get(i.user.id) !== i.id) return i.respond([]).catch(() => {});
      this.typing.delete(i.user.id);
      list = await spotify.search(q, 8).catch(() => []);
      if (this.cache.size > 500) this.cache.clear();
      for (const t of list) this.cache.set(t.uri, t);
    }
    return i.respond(list.map(t => ({ name: `${t.name} · ${t.artist}`.slice(0, 100), value: t.uri }))).catch(() => {});
  }
}

module.exports = { Chat };
