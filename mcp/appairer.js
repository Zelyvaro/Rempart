// Rempart MCP — appairage unique : demande le code à 6 chiffres affiché dans Rempart (Appareils).
'use strict';
const readline = require('readline');
const { Rempart } = require('./client');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question('Code à 6 chiffres affiché dans Rempart : ', async (answer) => {
  rl.close();
  const r = new Rempart();
  try {
    await r.pair(answer.replace(/\D/g, ''));
    const s = await r.call('state');
    console.log(`Claude est appairé à Rempart ${s.version} : ${s.guilds.length} serveur(s).`);
  } catch (e) {
    console.log('Échec : ' + e.message);
    process.exitCode = 1;
  }
  r.close();
});
