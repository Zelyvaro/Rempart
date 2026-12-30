// Rempart — structure d'un serveur : salons, catégories, rôles, permissions et réglages Discord (créer, modifier, supprimer, auditer).
'use strict';
const { ChannelType, PermissionFlagsBits, PermissionsBitField, OverwriteType } = require('discord.js');

const TYPES = {
  text: ChannelType.GuildText, voice: ChannelType.GuildVoice, category: ChannelType.GuildCategory,
  announce: ChannelType.GuildAnnouncement, stage: ChannelType.GuildStageVoice, forum: ChannelType.GuildForum,
};
const TYPE_NAME = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k]));
// Jamais accordées depuis l'app : elles donneraient le contrôle du serveur. À régler à la main dans Discord.
const FORBIDDEN = ['Administrator'];
const VERIFICATION = ['none', 'low', 'medium', 'high', 'highest'];
const FILTER = ['off', 'noroles', 'all'];
const NOTIF = ['all', 'mentions'];

const fail = (msg) => { const e = new Error(msg); e.expected = true; return e; };

function perms(list) {
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    if (!Object.prototype.hasOwnProperty.call(PermissionFlagsBits, p)) throw fail(`Permission inconnue : ${p}`);
    if (FORBIDDEN.includes(p)) throw fail(`La permission ${p} se donne uniquement à la main, dans Discord.`);
    out.push(p);
  }
  return out;
}
function nameOf(v, max) {
  const n = String(v == null ? '' : v).trim().slice(0, max || 100);
  if (!n) throw fail('Donne un nom.');
  return n;
}
function confirmed(target, a) {
  if (String(a.confirm || '') !== target.name) throw fail(`Suppression non confirmée : renvoie confirm = « ${target.name} ».`);
}

module.exports = (bot) => {
  const tag = (actor) => 'Rempart' + (actor && actor.name && actor.name !== 'Rempart' ? ' · ' + actor.name : '');

  function channel(guild, id) {
    const c = guild.channels.cache.get(String(id || ''));
    if (!c) throw fail('Salon introuvable.');
    return c;
  }
  function role(guild, id) {
    const r = guild.roles.cache.get(String(id || ''));
    if (!r) throw fail('Rôle introuvable.');
    return r;
  }
  function parentOf(guild, id) {
    if (!id) return null;
    const c = channel(guild, id);
    if (c.type !== ChannelType.GuildCategory) throw fail('Le parent doit être une catégorie.');
    return c.id;
  }

  /** [{ id | 'everyone', allow: [], deny: [] }] → format discord.js. Le bot garde toujours son accès. */
  function overwrites(guild, list) {
    const out = [];
    const me = guild.members.me;
    for (const o of Array.isArray(list) ? list : []) {
      const id = o.id === 'everyone' ? guild.id : String(o.id || '');
      const isRole = guild.roles.cache.has(id);
      if (!isRole && !guild.members.cache.has(id)) throw fail(`Rôle ou membre introuvable : ${id}`);
      out.push({ id, type: isRole ? OverwriteType.Role : OverwriteType.Member, allow: perms(o.allow), deny: perms(o.deny) });
    }
    if (me && out.some(o => o.deny.includes('ViewChannel')) && !out.some(o => o.id === me.id)) {
      out.push({ id: me.id, type: OverwriteType.Member, allow: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles', 'ReadMessageHistory', 'ManageMessages', 'Connect'], deny: [] });
    }
    return out;
  }

  /* ───────── Lecture ───────── */
  function channelRow(c) {
    const row = { id: c.id, name: c.name, type: TYPE_NAME[c.type] || String(c.type), parent: c.parentId || null, pos: c.rawPosition || 0 };
    if (c.topic) row.topic = c.topic;
    if (c.nsfw) row.nsfw = true;
    if (c.rateLimitPerUser) row.slowmode = c.rateLimitPerUser;
    if (c.userLimit) row.userLimit = c.userLimit;
    if (c.parentId && c.permissionsLocked) row.synced = true;
    else if (c.permissionOverwrites) {
      row.overwrites = [...c.permissionOverwrites.cache.values()].map(o => ({
        id: o.id === c.guild.id ? 'everyone' : o.id, type: o.type === OverwriteType.Role ? 'role' : 'member',
        allow: o.allow.toArray(), deny: o.deny.toArray(),
      }));
    }
    return row;
  }
  function roleRow(guild, r) {
    return {
      id: r.id, name: r.id === guild.id ? '@everyone' : r.name, pos: r.position, color: r.color ? r.hexColor : null, hoist: r.hoist, mentionable: r.mentionable,
      managed: r.managed, members: r.id === guild.id ? guild.memberCount : r.members.size, editable: r.editable, permissions: r.permissions.toArray(),
    };
  }
  function audit(guild) {
    const me = guild.members.me;
    return {
      id: guild.id, name: guild.name, description: guild.description || null, owner: guild.ownerId, members: guild.memberCount,
      icon: !!guild.icon, boosts: guild.premiumSubscriptionCount || 0, community: guild.features.includes('COMMUNITY'),
      settings: {
        verification: VERIFICATION[guild.verificationLevel], filter: FILTER[guild.explicitContentFilter], notifications: NOTIF[guild.defaultMessageNotifications],
        mfa: guild.mfaLevel === 1, systemChannel: guild.systemChannelId, rulesChannel: guild.rulesChannelId, afkChannel: guild.afkChannelId, afkTimeout: guild.afkTimeout,
      },
      bot: me ? { id: me.id, top: me.roles.highest.position, topRole: me.roles.highest.id, permissions: me.permissions.toArray() } : null,
      channels: [...guild.channels.cache.values()].filter(c => TYPE_NAME[c.type]).sort((a, b) => (a.rawPosition || 0) - (b.rawPosition || 0)).map(channelRow),
      roles: [...guild.roles.cache.values()].sort((a, b) => b.position - a.position).map(r => roleRow(guild, r)),
    };
  }

  /* ───────── Salons ───────── */
  function channelOptions(guild, a, type) {
    const o = {};
    if (a.topic !== undefined && ['text', 'announce', 'forum'].includes(type)) o.topic = String(a.topic || '').slice(0, 1024);
    if (a.nsfw !== undefined && type !== 'category') o.nsfw = !!a.nsfw;
    if (a.slowmode !== undefined && ['text', 'forum'].includes(type)) o.rateLimitPerUser = Math.max(0, Math.min(21600, Number(a.slowmode) || 0));
    if (a.userLimit !== undefined && type === 'voice') o.userLimit = Math.max(0, Math.min(99, Number(a.userLimit) || 0));
    if (a.parent !== undefined && type !== 'category') o.parent = parentOf(guild, a.parent);
    return o;
  }
  async function createChannel(guild, a, actor) {
    const type = a.type || 'text';
    if (!(type in TYPES)) throw fail(`Type de salon inconnu : ${type}`);
    const o = Object.assign({ name: nameOf(a.name), type: TYPES[type], reason: tag(actor) }, channelOptions(guild, a, type));
    if (a.overwrites) o.permissionOverwrites = overwrites(guild, a.overwrites);
    const c = await guild.channels.create(o);
    if (a.position !== undefined) await c.setPosition(Number(a.position) || 0).catch(() => {});
    bot.event(guild.id, 'channel.create', null, { channel: c.id, name: c.name, byName: actor && actor.name });
    return channelRow(c);
  }
  async function editChannel(guild, a, actor) {
    const c = channel(guild, a.id);
    const o = channelOptions(guild, a, TYPE_NAME[c.type]);
    if (a.name !== undefined) o.name = nameOf(a.name);
    // Changer de catégorie ne touche pas aux permissions, sauf demande explicite (sync).
    if (o.parent !== undefined) o.lockPermissions = !!a.sync;
    if (a.overwrites) o.permissionOverwrites = overwrites(guild, a.overwrites);
    if (Object.keys(o).length) await c.edit(Object.assign(o, { reason: tag(actor) }));
    if (a.sync && !a.overwrites && o.parent === undefined && c.parentId) await c.lockPermissions();
    if (a.position !== undefined) await c.setPosition(Number(a.position) || 0, { reason: tag(actor) });
    bot.event(guild.id, 'channel.edit', null, { channel: c.id, name: c.name, byName: actor && actor.name });
    return channelRow(guild.channels.cache.get(c.id) || c);
  }
  async function deleteChannel(guild, a, actor) {
    const c = channel(guild, a.id);
    confirmed(c, a);
    if (bot.store.ticket(c.id)) throw fail('C’est un salon de ticket : ferme-le depuis les tickets.');
    if (c.type === ChannelType.GuildCategory && guild.channels.cache.some(x => x.parentId === c.id)) throw fail('Cette catégorie contient encore des salons.');
    const name = c.name;
    await c.delete(tag(actor));
    bot.event(guild.id, 'channel.delete', null, { name, byName: actor && actor.name });
    return null;
  }

  /* ───────── Rôles ───────── */
  function roleOptions(a) {
    const o = {};
    if (a.color !== undefined) {
      if (a.color && !/^#[0-9a-f]{6}$/i.test(a.color)) throw fail('Couleur invalide : #RRGGBB attendu.');
      o.colors = { primaryColor: a.color ? parseInt(a.color.slice(1), 16) : 0 };
    }
    if (a.hoist !== undefined) o.hoist = !!a.hoist;
    if (a.mentionable !== undefined) o.mentionable = !!a.mentionable;
    return o;
  }
  function movable(guild, position) {
    const top = guild.members.me.roles.highest.position;
    return Math.max(1, Math.min(top - 1, Number(position) || 1));
  }
  async function createRole(guild, a, actor) {
    const o = Object.assign({ name: nameOf(a.name), permissions: perms(a.permissions), reason: tag(actor) }, roleOptions(a));
    const r = await guild.roles.create(o);
    if (a.position !== undefined) await r.setPosition(movable(guild, a.position)).catch(e => bot.emit('log', 'position du rôle : ' + e.message));
    bot.event(guild.id, 'role.create', null, { role: r.id, roleName: r.name, byName: actor && actor.name });
    return roleRow(guild, r);
  }
  async function editRole(guild, a, actor) {
    const r = a.id === 'everyone' ? guild.roles.everyone : role(guild, a.id);
    const everyone = r.id === guild.id;
    if (!everyone && !r.editable) throw fail(`Le rôle ${r.name} est au-dessus du mien ou géré par Discord.`);
    const o = everyone ? {} : roleOptions(a);
    if (a.name !== undefined && !everyone) o.name = nameOf(a.name);
    if (a.permissions !== undefined) {
      const next = new PermissionsBitField(perms(a.permissions));
      // On ne retire pas Administrator par erreur en réécrivant la liste : c'est à faire à la main.
      if (r.permissions.has(PermissionFlagsBits.Administrator, false)) throw fail(`Le rôle ${r.name} est administrateur : ses permissions se changent dans Discord.`);
      o.permissions = next;
    }
    if (Object.keys(o).length) await r.edit(Object.assign(o, { reason: tag(actor) }));
    if (a.position !== undefined && !everyone) await r.setPosition(movable(guild, a.position), { reason: tag(actor) });
    bot.event(guild.id, 'role.edit', null, { role: r.id, roleName: r.name, byName: actor && actor.name });
    return roleRow(guild, r);
  }
  async function deleteRole(guild, a, actor) {
    const r = role(guild, a.id);
    if (r.id === guild.id || !r.editable) throw fail(`Le rôle ${r.name} ne peut pas être supprimé par le bot.`);
    confirmed(r, a);
    const name = r.name;
    await r.delete(tag(actor));
    bot.event(guild.id, 'role.delete', null, { roleName: name, byName: actor && actor.name });
    return null;
  }

  /* ───────── Réglages Discord du serveur ───────── */
  async function editGuild(guild, a, actor) {
    const o = {};
    const pick = (list, v, label) => { const n = list.indexOf(v); if (n < 0) throw fail(`${label} : ${list.join(', ')}.`); return n; };
    const chan = (id, type, label) => { if (!id) return null; const c = channel(guild, id); if (c.type !== type) throw fail(label); return c.id; };
    if (a.verification !== undefined) o.verificationLevel = pick(VERIFICATION, a.verification, 'Niveau de vérification');
    if (a.filter !== undefined) o.explicitContentFilter = pick(FILTER, a.filter, 'Filtre de contenu');
    if (a.notifications !== undefined) o.defaultMessageNotifications = pick(NOTIF, a.notifications, 'Notifications');
    if (a.systemChannel !== undefined) o.systemChannel = chan(a.systemChannel, ChannelType.GuildText, 'Le salon système doit être un salon texte.');
    if (a.afkChannel !== undefined) o.afkChannel = chan(a.afkChannel, ChannelType.GuildVoice, 'Le salon AFK doit être un salon vocal.');
    if (a.afkTimeout !== undefined) { const t = Number(a.afkTimeout); if (![60, 300, 900, 1800, 3600].includes(t)) throw fail('Délai AFK : 60, 300, 900, 1800 ou 3600 secondes.'); o.afkTimeout = t; }
    if (!Object.keys(o).length) throw fail('Aucun réglage à modifier.');
    await guild.edit(Object.assign(o, { reason: tag(actor) }));
    bot.event(guild.id, 'guild.edit', null, { byName: actor && actor.name });
    return audit(guild).settings;
  }

  /* ───────── Messages d'un salon ───────── */
  async function messages(guild, a) {
    const c = channel(guild, a.channel);
    if (!c.isTextBased || !c.isTextBased()) throw fail('Ce salon n’a pas de messages.');
    const list = await c.messages.fetch({ limit: Math.max(1, Math.min(100, Number(a.limit) || 30)), before: a.before ? String(a.before) : undefined });
    return [...list.values()].reverse().map(m => ({
      id: m.id, at: m.createdTimestamp, author: { id: m.author.id, name: m.member ? m.member.displayName : (m.author.globalName || m.author.username), bot: m.author.bot },
      content: m.content || '', pinned: m.pinned || undefined, attachments: m.attachments.size ? m.attachments.map(x => x.name) : undefined,
      embeds: m.embeds.length ? m.embeds.map(e => ({ title: e.title || '', description: e.description || '', fields: (e.fields || []).map(f => ({ name: f.name, value: f.value })) })) : undefined,
      components: m.components.length || undefined,
    }));
  }

  return { audit, channel, createChannel, editChannel, deleteChannel, createRole, editRole, deleteRole, editGuild, messages, TYPES, FORBIDDEN };
};
