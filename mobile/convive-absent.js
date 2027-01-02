// Rempart — sur le téléphone, pas de Convive : le son vient des applis du PC.
'use strict';
const { EventEmitter } = require('events');
const { MessageFlags } = require('discord.js');

const TEXT = 'La musique revient dès que le PC est allumé.';
const no = () => { const e = new Error(TEXT); e.expected = true; throw e; };

class NoConvive extends EventEmitter {
  constructor() {
    super();
    this.apps = []; this.icons = {}; this.worn = null; this.name = null;
    const reply = i => i.reply({ content: TEXT, flags: MessageFlags.Ephemeral });
    this.chat = { command: reply, component: reply, autocomplete: i => i.respond([]).catch(() => {}) };
    this.profile = { wears: () => false, dataUrl: () => null };
    for (const k of ['join', 'setApp', 'setVolume', 'setPaused', 'setHear', 'setControls', 'setProfile', 'channels']) this[k] = no;
  }
  state() { return { absent: true, live: false, voice: 'off', source: 'none', app: null, place: null }; }
  watch() {}
  leave() {}
  save() {}
  async close() {}
}
module.exports = { NoConvive };
