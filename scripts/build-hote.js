// Réunit dans assets/hote.zip le code du bot hébergé par le téléphone : electron/ (partie commune), mobile/ et les modules utiles.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const root = path.join(__dirname, '..');
const out = path.join(root, 'android', 'app', 'src', 'main', 'assets', 'hote.zip');

// Moteur Node (Termux, arm64) : gardé compressé dans le dépôt, déballé ici
const jni = path.join(root, 'android', 'app', 'src', 'main', 'jniLibs', 'arm64-v8a');
if (!fs.existsSync(path.join(jni, 'libnode.so'))) {
  fs.mkdirSync(jni, { recursive: true });
  require('child_process').execFileSync('tar', ['-xJf', path.join('mobile', 'moteur-arm64.tar.xz'), '-C', path.relative(root, jni)], { cwd: root, stdio: 'inherit' });
}

const files = new Map();
const add = (abs, rel) => files.set(rel.replace(/\\/g, '/'), fs.readFileSync(abs));
function walk(dir, rel, keep) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const a = path.join(dir, e.name), r = rel + '/' + e.name;
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(a, r, keep); } else if (keep(e.name)) add(a, r);
  }
}
const js = n => /\.(c?js|json)$/.test(n) && !/\.(min|test|spec)\.js$/.test(n);
for (const f of ['store', 'hub', 'api', 'migrate', 'convive-radios', 'relay', 'relay-discord']) add(path.join(root, 'electron', f + '.js'), `electron/${f}.js`);
walk(path.join(root, 'electron', 'bot'), 'electron/bot', js);
walk(path.join(root, 'mobile'), 'mobile', js);

// Modules et leurs dépendances, à la place où Node les trouve sur le PC
const seen = new Set();
function mod(name, from) {
  let d = from;
  while (!fs.existsSync(path.join(d, 'node_modules', name, 'package.json'))) { const up = path.dirname(d); if (up === d) throw new Error('Module introuvable : ' + name); d = up; }
  const dir = path.join(d, 'node_modules', name);
  if (seen.has(dir)) return;
  seen.add(dir);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  walk(dir, path.relative(root, dir), n => js(n) || /^licen[cs]e/i.test(n));
  for (const k of Object.keys(pkg.dependencies || {})) if (!k.startsWith('@types/')) mod(k, dir);
}
['discord.js', 'ws', 'qrcode'].forEach(n => mod(n, root));

// Zip
const local = [], central = [];
let pos = 0;
for (const [name, data] of [...files].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
  const n = Buffer.from(name), z = zlib.deflateRawSync(data, { level: 9 }), h = Buffer.alloc(30), c = Buffer.alloc(46);
  h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x800, 6); h.writeUInt16LE(8, 8); h.writeUInt16LE(0x21, 12);
  h.writeUInt32LE(zlib.crc32(data), 14); h.writeUInt32LE(z.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
  c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); h.copy(c, 6, 4, 28); c.writeUInt32LE(pos, 42);
  local.push(h, n, z); central.push(c, n);
  pos += 30 + n.length + z.length;
}
const dir = Buffer.concat(central), end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.size, 8); end.writeUInt16LE(files.size, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(pos, 16);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.concat([...local, dir, end]));
console.log(`hote.zip : ${files.size} fichiers, ${(fs.statSync(out).size / 1048576).toFixed(1)} Mo`);
