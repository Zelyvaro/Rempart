/* Rempart — Convive : le son d'une appli du PC, ou une radio, dans un salon vocal. */
(function () {
  'use strict';
  const { $, $$, esc, I, h, S, call, act, quiet, toast } = V;
  const P = window.Pages = window.Pages || {};
  const BARS = 56;

  function status(s) {
    if (!s.live) return s.error ? ['error', s.error] : ['stopped', 'Prêt'];
    if (s.voice === 'connecting') return ['connecting', 'Connexion…'];
    if (s.voice !== 'ready') return ['connecting', 'Reconnexion…'];
    if (s.source === 'closed') return ['error', s.radio ? `${s.app.name} ne répond pas` : `${s.app.name} est fermée`];
    if (s.source === 'echo') return ['error', 'Coupée : Discord tourne dans cette appli'];
    if (s.muted) return ['error', 'Muette dans le mixeur Windows'];
    if (s.paused) return ['connecting', 'En pause'];
    return ['online', 'En direct'];
  }

  P.convive = {
    title: 'Convive',
    render(root, ctx) {
      root.classList.add('stack');
      if (S.convive && S.convive.absent) { root.appendChild(h(V.empty('headphones', 'Convive', 'Disponible quand le PC est allumé.'))); return; }
      let st = S.convive || {}, apps = [], radios = [], icons = {}, rooms = null, drag = false;
      const sel = {
        app: st.app ? st.app.key : null,
        g: (st.place && S.guilds.some(g => g.id === st.place.g) && st.place.g) || (S.guilds[0] && S.guilds[0].id) || null,
        channel: st.place ? st.place.channel : null,
      };

      const stage = h(`<div class="hero cv">
        <div class="cv-wave" aria-hidden="true">${'<i></i>'.repeat(BARS)}</div>
        <div class="hero-in">
          <div class="cv-duo"><span class="cv-app"></span><span class="cv-to"></span></div>
          <div class="cv-t"><div class="status-line"><span class="orb"></span><span data-st></span></div><h2 class="ell"></h2><p class="ell"></p></div>
          <div class="ha"></div>
        </div>
        <div class="cv-ctl">
          <label class="cv-vol">${I('voice')}<input type="range" min="0" max="150" step="1" aria-label="Volume envoyé"><b class="num"></b></label>
          <div class="cv-hear">${I('headphones')}<span>Entendre chez moi</span><span data-hear></span></div>
        </div></div>`);
      const grid = h(`<div class="grid g2">
        <div class="cv-src">
          <div class="card"><div class="card-h"><span class="card-ic pink">${I('radio')}</span><h2>Radio</h2></div><div class="cv-apps cv-radios"></div></div>
          <div class="card"><div class="card-h"><span class="card-ic">${I('layers')}</span><h2>Appli</h2></div><div class="cv-apps cv-list"></div></div>
        </div>
        <div class="card"><div class="card-h"><span class="card-ic blue">${I('voice')}</span><h2>Salon vocal</h2></div><div class="cv-guilds"></div><div class="list cv-rooms"></div></div></div>`);
      const me = h(`<div class="card cv-me">
        <button class="cv-logo" type="button" aria-label="Importer un logo"><span></span><i>${I('upload')}</i></button>
        <input type="file" accept="image/png,image/jpeg,image/webp" hidden>
        <div class="field"><label for="cvName">Nom dans le vocal</label><input class="input" id="cvName" type="text" maxlength="32" autocomplete="off" spellcheck="false" placeholder="${esc((S.bot && S.bot.user && S.bot.user.name) || '')}"></div>
        <button class="btn sm" type="button" data-up>${I('upload')}Importer un logo</button>
        <button class="btn sm" type="button" data-del hidden>${I('trash')}Retirer le logo</button>
        <div class="cv-hear">${I('play')}<span>Contrôles pour les membres</span><span data-ctl></span></div></div>`);
      root.appendChild(stage);
      root.appendChild(grid);
      root.appendChild(me);
      const bars = $$('.cv-wave i', stage), levels = new Array(BARS).fill(0);
      const range = $('input', stage);
      const hear = V.switchEl(st.hear !== false, v => act(null, () => call('convive.hear', { on: v })).then(got).catch(paint));
      $('[data-hear]', stage).replaceWith(hear);

      const ctl = V.switchEl(st.controls !== false, v => act(null, () => call('convive.controls', { on: v })).then(got).catch(paint));
      $('[data-ctl]', me).replaceWith(ctl);
      const file = $('input[type=file]', me), name = $('input[type=text]', me), del = $('[data-del]', me);
      let logoId, logo = null;
      /** Carré de 512 px, centré : le format affiché par Discord. */
      async function square(f) {
        const img = await createImageBitmap(f).catch(() => { throw new Error('Cette image est illisible.'); });
        const s = Math.min(img.width, img.height), c = document.createElement('canvas');
        c.width = c.height = 512;
        const x = c.getContext('2d');
        x.imageSmoothingQuality = 'high';
        x.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 512, 512);
        const png = c.toDataURL('image/png');
        return png.length < 1.5e6 ? png : c.toDataURL('image/jpeg', 0.92);
      }
      const up = $('[data-up]', me);
      [up, $('.cv-logo', me)].forEach(b => b.addEventListener('click', () => file.click()));
      file.addEventListener('change', () => {
        const f = file.files[0]; file.value = '';
        if (f) act(null, async () => call('convive.profile', { logo: await square(f) })).then(got).catch(() => {});
      });
      del.addEventListener('click', () => act(del, () => call('convive.profile', { logo: null })).then(got).catch(() => {}));
      name.addEventListener('change', () => act(null, () => call('convive.profile', { name: name.value })).then(got).catch(() => {}));
      name.addEventListener('keydown', e => { if (e.key === 'Enter') name.blur(); });
      function paintMe() {
        if (document.activeElement !== name) name.value = st.name || '';
        ctl.classList.toggle('on', st.controls !== false);
        ctl.setAttribute('aria-checked', st.controls !== false);
        if (logoId === st.logoId) return;
        const id = logoId = st.logoId;
        const show = () => { $('.cv-logo span', me).innerHTML = logo ? `<img src="${logo}" alt="">` : V.avatar(S.bot && S.bot.user && S.bot.user.avatar, st.name || 'Z'); del.hidden = !logo; up.hidden = !!logo; };
        if (!id) { logo = null; show(); return; }
        quiet(call('convive.logo')).then(u => { if (!ctx.dead && id === logoId) { logo = u; show(); } });
      }

      const icon = (key, name) => icons[key] ? `<img src="${icons[key]}" alt="">` : `<span class="ph">${esc(V.initials(name || '?'))}</span>`;
      const isRadio = key => !!key && key.startsWith('radio:');
      const appOf = key => apps.concat(radios).find(a => a.key === key) || (st.app && st.app.key === key ? st.app : null);

      function paint() {
        const app = appOf(sel.app), g = S.guilds.find(x => x.id === sel.g), room = (rooms || []).find(r => r.id === sel.channel);
        const [orb, text] = status(st);
        $('.orb', stage).className = 'orb ' + orb;
        $('[data-st]', stage).textContent = text;
        stage.classList.toggle('live', orb === 'online');
        $('.cv-app', stage).innerHTML = app ? icon(app.key, app.name) : I('layers');
        $('.cv-to', stage).innerHTML = g ? V.guildIcon(g) : I('voice');
        $('h2', stage).textContent = app ? app.name : 'Choisis une source';
        $('p', stage).textContent = room ? `${room.name} · ${g.name}` : st.live && st.channelName ? `${st.channelName} · ${st.guildName}` : g ? g.name : '';
        if (!drag) range.value = Math.round((st.volumes ? st.volumes[isRadio(sel.app) ? 'radio' : 'app'] : 0.6) * 100);
        vol();
        hear.parentNode.hidden = isRadio(sel.app);
        hear.classList.toggle('on', st.hear !== false);
        hear.setAttribute('aria-checked', st.hear !== false);
        paintMe();

        const ha = $('.ha', stage);
        const key = st.live ? (st.paused ? 'p' : 'l') : 'o' + !!(app && room && room.ok && S.bot && S.bot.state === 'online');
        if (ha.dataset.k !== key) {
          ha.dataset.k = key;
          ha.innerHTML = '';
          if (st.live) {
            const p = h(`<button class="btn lg" type="button">${I(st.paused ? 'play' : 'pause')}${st.paused ? 'Reprendre' : 'Pause'}</button>`);
            const q = h(`<button class="btn lg danger" type="button">${I('logout')}Quitter</button>`);
            p.addEventListener('click', () => act(p, () => call('convive.pause', { on: !st.paused })).then(got).catch(() => {}));
            q.addEventListener('click', () => act(q, () => call('convive.leave')).then(got).catch(() => {}));
            ha.append(p, q);
          } else {
            const j = h(`<button class="btn lg primary" type="button"${key === 'ofalse' ? ' disabled' : ''}>${I('voice')}Rejoindre</button>`);
            j.addEventListener('click', () => act(j, () => call('convive.join', { g: sel.g, channel: sel.channel, app: sel.app })).then(got).catch(() => {}));
            ha.appendChild(j);
          }
        }
        $$('.cv-tile', grid).forEach(b => b.classList.toggle('on', b.dataset.k === sel.app));
        $$('.cv-rooms .item', grid).forEach(b => b.classList.toggle('sel', b.dataset.k === sel.channel));
      }
      function vol() { $('.cv-vol b', stage).textContent = range.value + ' %'; range.style.setProperty('--p', range.value / 1.5 + '%'); }

      function tile(a) {
        const b = h(`<button class="cv-tile${a.off ? ' off' : ''}${a.playing ? ' playing' : ''}" type="button" data-k="${esc(a.key)}"><span class="cv-ic">${icon(a.key, a.name)}</span><span class="cv-n">${esc(a.name)}</span><span class="cv-eq"><i></i><i></i><i></i></span></button>`);
        b.addEventListener('click', () => {
          if (a.off) return;
          const old = sel.app;
          sel.app = a.key; paint();
          if (st.live) act(null, () => call('convive.app', { key: a.key })).then(got).catch(() => { sel.app = old; paint(); });
        });
        return b;
      }
      function paintApps() {
        $('.cv-radios', grid).replaceChildren(...radios.map(tile));
        const box = $('.cv-list', grid);
        const list = apps.slice().sort((a, b) => (b.sound - a.sound) || a.name.localeCompare(b.name));
        if (sel.app && !isRadio(sel.app) && !apps.some(a => a.key === sel.app) && st.app && st.app.key === sel.app) list.unshift({ key: st.app.key, name: st.app.name, off: true });
        if (!list.length) { box.innerHTML = V.empty('layers', 'Aucune appli ouverte'); paint(); return; }
        box.replaceChildren(...list.map(tile));
        paint();
      }
      function paintGuilds() {
        const box = $('.cv-guilds', grid);
        box.innerHTML = '';
        S.guilds.forEach(g => {
          const b = h(`<button type="button" class="chip${g.id === sel.g ? ' on' : ''}"><span class="gi">${V.guildIcon(g)}</span><span class="ell">${esc(g.name)}</span></button>`);
          b.addEventListener('click', () => { if (sel.g === g.id) return; sel.g = g.id; rooms = null; paintGuilds(); loadRooms(); });
          box.appendChild(b);
        });
      }
      function paintRooms() {
        const box = $('.cv-rooms', grid);
        if (!S.bot || S.bot.state !== 'online') { box.innerHTML = V.empty('bot', 'Le bot est hors ligne'); return; }
        if (!rooms) { box.innerHTML = ''; box.appendChild(V.loader()); return; }
        if (!rooms.length) { box.innerHTML = V.empty('voice', 'Aucun salon vocal'); return; }
        box.innerHTML = '';
        rooms.forEach(r => {
          const who = r.users.slice(0, 5).map(u => V.avatar(u.avatar, u.name)).join('');
          const b = h(`<button class="item click" type="button" data-k="${esc(r.id)}"${r.ok ? '' : ' disabled'}><span class="cv-ri">${I(r.ok ? 'voice' : 'lock')}</span><span class="tx"><b>${esc(r.name)}</b></span><span class="rt"><span class="cv-who">${who}</span>${r.users.length || r.limit ? `<span class="num">${r.users.length}${r.limit ? '/' + r.limit : ''}</span>` : ''}</span></button>`);
          b.addEventListener('click', () => {
            const old = { g: st.place && st.place.g, channel: st.place && st.place.channel };
            sel.channel = r.id; paint();
            if (st.live) act(null, () => call('convive.join', { g: sel.g, channel: r.id })).then(got).catch(() => { Object.assign(sel, old); paintGuilds(); loadRooms(); });
          });
          box.appendChild(b);
        });
      }
      function loadRooms() {
        paintRooms(); paint();
        const g = sel.g;
        if (!g || !S.bot || S.bot.state !== 'online') return;
        quiet(call('convive.channels', { g })).then(l => {
          if (ctx.dead || g !== sel.g) return;
          rooms = l || [];
          if (!st.live && !rooms.some(r => r.id === sel.channel)) sel.channel = null;
          paintRooms(); paint();
        });
      }
      function got(s) {
        if (!s || ctx.dead) return;
        const place = st.place && st.place.channel, was = st.app && st.app.key;
        st = S.convive = s;
        if (st.live) {
          if (st.app) sel.app = st.app.key;
          if (st.place && st.place.channel !== place) { sel.channel = st.place.channel; if (sel.g !== st.place.g) { sel.g = st.place.g; rooms = null; paintGuilds(); loadRooms(); } }
        }
        if ((st.app && st.app.key) !== was) paintApps(); else paint();
      }
      function open() {
        quiet(call('convive.open')).then(r => {
          if (!r || ctx.dead) return;
          apps = r.apps; radios = r.radios || []; icons = Object.assign({}, r.icons);
          got(r.state); paintApps();
        });
        loadRooms();
      }

      range.addEventListener('input', () => { drag = true; vol(); send(); });
      range.addEventListener('change', () => { drag = false; });
      const send = V.debounce(() => { quiet(call('convive.volume', { v: range.value / 100, radio: isRadio(sel.app) })); }, 40);

      ctx.on('convive', got);
      ctx.on('conviveApps', l => { apps = l; paintApps(); });
      ctx.on('conviveIcon', i => { icons[i.key] = i.src; clearTimeout(paintApps.t); paintApps.t = setTimeout(() => { if (!ctx.dead) paintApps(); }, 60); });
      ctx.on('conviveRooms', r => { if (r.g === sel.g) loadRooms(); });
      let heard = 0;
      ctx.on('conviveLevel', v => { heard = Date.now(); push(v); });
      function push(v) { levels.push(v); levels.shift(); bars.forEach((b, i) => { b.style.transform = `scaleY(${Math.max(0.03, Math.pow(levels[i], 0.6)).toFixed(3)})`; }); }
      const idle = setInterval(() => { if (Date.now() - heard > 250 && levels.some(x => x > 0)) push(0); }, 100);
      let bot = S.bot && S.bot.state;
      ctx.on('bot', b => { if (b.state !== bot) { bot = b.state; loadRooms(); } });
      ctx.on('hello', open);
      ctx.cleanup(() => { clearInterval(idle); quiet(call('convive.close')); });

      paintGuilds(); paintApps(); paint(); open();
      V.stagger(root);
    },
  };
})();
