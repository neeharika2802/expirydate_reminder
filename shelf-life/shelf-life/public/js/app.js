(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const KIND = { medicine: 'Medicine', food: 'Food & drink', cosmetic: 'Cosmetic', other: 'Other' };

  const state = { user: null, products: [], filter: 'all', q: '', editing: null, source: 'manual', scan: { base: null, rect: null } };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- api ----------
  async function api(url, opts = {}) {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) {
      if (res.status === 401 && !url.startsWith('/api/auth/') && state.user) showAuth();
      const err = new Error(data.error || 'Something went wrong.');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    $('#toasts').appendChild(t);
    setTimeout(() => t.remove(), 3200);
  }

  // ---------- dates ----------
  const fmtDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${d} ${MON[m - 1]} ${y}`; };
  function daysLeft(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    const t = new Date();
    return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(t.getFullYear(), t.getMonth(), t.getDate())) / 864e5);
  }

  // ---------- auth view ----------
  let mode = 'login';
  function setMode(m) {
    mode = m;
    $('#tab-login').classList.toggle('on', m === 'login');
    $('#tab-signup').classList.toggle('on', m === 'signup');
    document.querySelectorAll('.signup-only').forEach((el) => (el.hidden = m !== 'signup'));
    $('#auth-submit').textContent = m === 'login' ? 'Log in' : 'Make my shelf';
    $('#auth-form').password.autocomplete = m === 'login' ? 'current-password' : 'new-password';
    $('#auth-error').textContent = '';
  }
  $('#tab-login').onclick = () => setMode('login');
  $('#tab-signup').onclick = () => setMode('signup');

  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target, btn = $('#auth-submit');
    $('#auth-error').textContent = '';
    if (mode === 'signup' && !f.name.value.trim()) return ($('#auth-error').textContent = 'What should we call you?');
    if (!f.email.value.trim() || !f.password.value) return ($('#auth-error').textContent = 'Email and password, please.');
    btn.disabled = true;
    try {
      const body = { email: f.email.value, password: f.password.value };
      if (mode === 'signup') { body.name = f.name.value; body.tz = Intl.DateTimeFormat().resolvedOptions().timeZone; }
      const { user } = await api(mode === 'login' ? '/api/auth/login' : '/api/auth/signup', { method: 'POST', body });
      f.reset();
      await enterApp(user, true);
    } catch (err) {
      $('#auth-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  function showAuth() {
    state.user = null;
    $('#app-view').hidden = true;
    $('#auth-view').hidden = false;
    setMode('login');
  }

  $('#logout').onclick = async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    showAuth();
  };

  async function enterApp(user, justLoggedIn) {
    state.user = user;
    $('#auth-view').hidden = true;
    $('#app-view').hidden = false;
    $('#whoami').textContent = user.name;
    await loadProducts();
    updateBell();
    if (justLoggedIn) maybeAskPermission();
  }

  // ---------- shelf ----------
  async function loadProducts() {
    try {
      state.products = (await api('/api/products')).products;
    } catch (e) {
      if (e.status !== 401) toast(e.message);
    }
    render();
  }

  function withDays() { return state.products.map((p) => Object.assign({}, p, { days: daysLeft(p.expiry_date) })); }

  let rowIndex = 0;
  function render() {
    rowIndex = 0;
    const all = withDays();
    const expired = all.filter((p) => p.days < 0);
    const week = all.filter((p) => p.days >= 0 && p.days <= 7);

    const parts = [];
    parts.push(all.length === 0 ? 'Nothing here yet.' : `${all.length} thing${all.length === 1 ? '' : 's'} on the shelf.`);
    if (week.length) parts.push(`${week.length} expire${week.length === 1 ? 's' : ''} this week.`);
    if (expired.length) parts.push(`${expired.length} already gone off.`);
    $('#shelf-sub').textContent = parts.join(' ');

    const alert = $('#alert');
    const urgent = [...expired, ...week];
    if (urgent.length) {
      const first = urgent.slice().sort((a, b) => a.days - b.days)[0];
      const when = first.days < 0 ? `expired ${-first.days} day${first.days === -1 ? '' : 's'} ago` : first.days === 0 ? 'expires today' : `expires in ${first.days} day${first.days === 1 ? '' : 's'}`;
      alert.className = 'alert' + (first.days < 0 ? ' bad' : '');
      alert.innerHTML = `<b>${esc(first.name)}</b> ${when}.` + (urgent.length > 1 ? ` ${urgent.length - 1} more need${urgent.length === 2 ? 's' : ''} a look.` : '');
      alert.hidden = false;
    } else alert.hidden = true;

    let rows = all.slice().sort((a, b) => a.days - b.days || a.name.localeCompare(b.name));
    if (state.filter === 'soon') rows = rows.filter((p) => p.days >= 0 && p.days <= 30);
    if (state.filter === 'expired') rows = rows.filter((p) => p.days < 0);
    if (state.q) rows = rows.filter((p) => (p.name + ' ' + (p.note || '') + ' ' + KIND[p.category]).toLowerCase().includes(state.q));

    $('#list').innerHTML = rows.map(rowHtml).join('');

    const empty = $('#empty');
    if (!rows.length) {
      empty.hidden = false;
      empty.innerHTML = all.length === 0
        ? '<h3>An empty shelf.</h3><p>Add the first thing: a medicine, a tub of yoghurt, that serum you keep forgetting about.</p>'
        : '<h3>Nothing here.</h3><p>Which, in this case, is good news.</p>';
    } else empty.hidden = true;
  }

  function rowHtml(p) {
    const d = p.days;
    const cls = d < 0 ? 'gone' : d <= 7 ? 'week' : d <= 30 ? 'soon' : '';
    let big, small;
    if (d < 0) { big = -d; small = d === -1 ? 'day ago' : 'days ago'; }
    else if (d === 0) { big = '0'; small = 'expires today'; }
    else if (d >= 100) { big = Math.round(d / 30); small = 'months left'; }
    else { big = d; small = d === 1 ? 'day left' : 'days left'; }
    return `<li class="item ${cls}" style="animation-delay:${Math.min(rowIndex++, 12) * 25}ms">
      <div class="left"><b>${big}</b><small>${small}</small></div>
      <div class="meta">
        <h3>${esc(p.name)}</h3>
        <p>${KIND[p.category]} · ${fmtDate(p.expiry_date)}</p>
        ${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}
      </div>
      <div class="acts">
        <button class="link" data-edit="${p.id}" type="button">Edit</button>
        <button class="link" data-del="${p.id}" type="button">Remove</button>
      </div>
    </li>`;
  }

  $('#list').addEventListener('click', async (e) => {
    const edit = e.target.closest('[data-edit]'), del = e.target.closest('[data-del]');
    if (edit) openAdd('manual', state.products.find((p) => p.id === edit.dataset.edit));
    if (del) {
      const p = state.products.find((x) => x.id === del.dataset.del);
      if (!p || !confirm(`Remove "${p.name}" from your shelf?`)) return;
      try {
        await api(`/api/products/${p.id}`, { method: 'DELETE' });
        state.products = state.products.filter((x) => x.id !== p.id);
        render();
        toast('Removed.');
      } catch (err) { toast(err.message); }
    }
  });

  $('#filters').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    state.filter = b.dataset.f;
    document.querySelectorAll('#filters button').forEach((x) => x.classList.toggle('on', x === b));
    render();
  });
  $('#search').addEventListener('input', (e) => { state.q = e.target.value.trim().toLowerCase(); render(); });

  // ---------- add / edit dialog ----------
  const dlg = $('#add-dialog');
  const form = $('#prod-form');

  function showTab(tab) {
    $('#tab-manual').hidden = tab !== 'manual';
    $('#tab-scan').hidden = tab !== 'scan';
    document.querySelectorAll('#add-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    if (tab === 'scan') resetScan();
  }

  function openAdd(tab, product) {
    state.editing = product || null;
    state.source = 'manual';
    form.reset();
    $('#form-error').textContent = '';
    $('#scan-notes').hidden = true;
    $('#add-tabs').hidden = !!product;
    $('#form-title').textContent = product ? 'Edit this one' : 'What are you putting on the shelf?';
    $('#save-btn').textContent = product ? 'Save changes' : 'Put it on the shelf';
    if (product) {
      form.name.value = product.name;
      form.category.value = product.category;
      form.expiry_date.value = product.expiry_date;
      form.note.value = product.note || '';
    }
    showTab(tab);
    if (!dlg.open) dlg.showModal();
    if (tab === 'manual') setTimeout(() => form.name.focus(), 50);
  }

  $('#open-manual').onclick = () => openAdd('manual');
  $('#open-scan').onclick = () => openAdd('scan');
  $('#close-add').onclick = $('#cancel-add').onclick = () => dlg.close();
  $('#add-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) showTab(b.dataset.tab); });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { name: form.name.value, category: form.category.value, expiry_date: form.expiry_date.value, note: form.note.value, source: state.source };
    if (!body.name.trim()) return ($('#form-error').textContent = 'Give it a name.');
    if (!body.expiry_date) return ($('#form-error').textContent = 'Pick an expiry date.');
    const btn = $('#save-btn');
    btn.disabled = true;
    try {
      if (state.editing) {
        await api(`/api/products/${state.editing.id}`, { method: 'PUT', body });
        toast('Saved.');
      } else {
        await api('/api/products', { method: 'POST', body });
        toast('On the shelf.');
      }
      dlg.close();
      await loadProducts();
    } catch (err) {
      $('#form-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- scanning ----------
  const preview = $('#preview');

  function resetScan() {
    state.scan = { base: null, rect: null };
    $('#scan-pick').hidden = false;
    $('#scan-crop').hidden = true;
    $('#scan-busy').hidden = true;
    $('#file').value = '';
  }

  $('#choose-photo').onclick = () => $('#file').click();
  $('#retake').onclick = resetScan;

  $('#file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      state.scan.base = await Scanner.loadImage(file);
      state.scan.rect = null;
      $('#scan-pick').hidden = true;
      $('#scan-crop').hidden = false;
      drawPreview();
    } catch (err) {
      toast(err.message);
    }
  });

  $('#rotate').onclick = () => { state.scan.base = Scanner.rotate(state.scan.base, 90); state.scan.rect = null; drawPreview(); };
  $('#clear-crop').onclick = () => { state.scan.rect = null; drawPreview(); };

  function drawPreview() {
    const base = state.scan.base;
    if (!base) return;
    preview.width = base.width;
    preview.height = base.height;
    const g = preview.getContext('2d');
    g.drawImage(base, 0, 0);
    const r = state.scan.rect;
    if (r) {
      g.fillStyle = 'rgba(0,0,0,.6)';
      g.fillRect(0, 0, base.width, r.y);
      g.fillRect(0, r.y + r.h, base.width, base.height - r.y - r.h);
      g.fillRect(0, r.y, r.x, r.h);
      g.fillRect(r.x + r.w, r.y, base.width - r.x - r.w, r.h);
      g.strokeStyle = '#a6f06a';
      g.lineWidth = Math.max(2, base.width / 300);
      g.strokeRect(r.x, r.y, r.w, r.h);
    }
  }

  let dragStart = null;
  const toCanvas = (ev) => {
    const b = preview.getBoundingClientRect();
    return { x: ((ev.clientX - b.left) / b.width) * preview.width, y: ((ev.clientY - b.top) / b.height) * preview.height };
  };
  preview.addEventListener('pointerdown', (ev) => { dragStart = toCanvas(ev); preview.setPointerCapture(ev.pointerId); });
  preview.addEventListener('pointermove', (ev) => {
    if (!dragStart) return;
    const p = toCanvas(ev);
    const x = Math.max(0, Math.min(dragStart.x, p.x)), y = Math.max(0, Math.min(dragStart.y, p.y));
    state.scan.rect = { x, y, w: Math.min(preview.width, Math.max(dragStart.x, p.x)) - x, h: Math.min(preview.height, Math.max(dragStart.y, p.y)) - y };
    drawPreview();
  });
  const endDrag = () => {
    dragStart = null;
    const r = state.scan.rect;
    if (r && (r.w < 30 || r.h < 20)) { state.scan.rect = null; drawPreview(); }
  };
  preview.addEventListener('pointerup', endDrag);
  preview.addEventListener('pointercancel', endDrag);

  $('#read-it').onclick = async () => {
    $('#scan-crop').hidden = true;
    $('#scan-busy').hidden = false;
    $('#bar-fill').style.width = '4%';
    try {
      const out = await Scanner.read(state.scan.base, state.scan.rect, (frac, text) => {
        $('#bar-fill').style.width = Math.max(4, Math.round(frac * 100)) + '%';
        $('#busy-text').textContent = text;
      });
      applyScan(out);
    } catch (err) {
      toast(err.message || 'Couldn\'t read that photo.');
      $('#scan-busy').hidden = true;
      $('#scan-crop').hidden = false;
    }
  };

  function applyScan(out) {
    state.editing = null;
    state.source = 'scan';
    form.reset();
    form.name.value = out.name || '';
    form.category.value = Scanner.guessCategory(out.text);
    const best = out.candidates[0];
    if (best) form.expiry_date.value = best.iso;

    const notes = $('#scan-notes');
    let html;
    if (best) {
      html = `<b>I read the expiry as ${fmtDate(best.iso)}</b>${best.raw ? ` from "${esc(best.raw)}"` : ''}.${best.precision === 'month' ? ' The pack only gives a month, so I used its last day.' : ''}${best.derived ? ' (worked out from the shelf life and manufacture date.)' : ''}
        ${best.ambiguous ? '<br>That date could be read day-first or month-first. I assumed day-first.' : ''}
        <br>Print can be worn or curved, so check it against the pack before saving.`;
      const others = out.candidates.slice(1, 4);
      if (others.length) html += `<div class="picks">Other dates I saw: ${others.map((c) => `<button type="button" class="pick" data-iso="${c.iso}">${fmtDate(c.iso)}</button>`).join('')}</div>`;
    } else {
      const seen = (out.rejected || []).slice(0, 3);
      html = '<b>I couldn\'t find a date I trust.</b>' +
        (seen.length ? ` I saw ${seen.map((r) => '"' + esc(r) + '"').join(', ')}, but the year doesn't look right, so I left it out. Check the pack.` : '') +
        ' Try a closer photo, or draw a box right around the date and try again. You can also type it in below.';
    }
    if (out.mfg.length) html += `<br>Manufacture date seen: ${out.mfg.map((c) => fmtDate(c.iso)).join(', ')}.`;
    if (out.nameAlternatives && out.nameAlternatives.length) html += `<div class="picks">Name could also be: ${out.nameAlternatives.map((n) => `<button type="button" class="pick" data-name="${esc(n)}">${esc(n)}</button>`).join('')}</div>`;
    html += `<details><summary>What I read${out.engine ? ' (' + esc(out.engine) + ')' : ''}</summary><pre>${esc(out.text || '(nothing)')}</pre></details>`;
    notes.innerHTML = html;
    notes.hidden = false;

    $('#form-title').textContent = 'Here\'s what I found';
    $('#save-btn').textContent = 'Put it on the shelf';
    $('#add-tabs').hidden = false;
    $('#tab-scan').hidden = true;
    $('#tab-manual').hidden = false;
    document.querySelectorAll('#add-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === 'manual'));
  }

  $('#scan-notes').addEventListener('click', (e) => {
    const b = e.target.closest('.pick');
    if (!b) return;
    if (b.dataset.iso) form.expiry_date.value = b.dataset.iso;
    if (b.dataset.name) form.name.value = b.dataset.name;
  });

  // ---------- reminders (web push) ----------
  const pushSupported = () => 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;

  const b64ToU8 = (s) => {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  };

  async function currentSub() {
    if (!pushSupported()) return null;
    const reg = await navigator.serviceWorker.getRegistration('/');
    return reg ? reg.pushManager.getSubscription() : null;
  }

  async function subscribe() {
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { key } = await api('/api/push/key');
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(key) });
    }
    await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
  }

  async function updateBell() {
    const chip = $('#bell');
    let on = false;
    if (pushSupported() && Notification.permission === 'granted') {
      try {
        on = !!(await currentSub());
        if (!on) { await subscribe(); on = true; } // permission already granted: quietly re-register this device
      } catch { on = false; }
    }
    chip.classList.toggle('on', on);
    chip.title = on ? 'Reminders are on for this device' : 'Turn on reminders';
    chip.querySelector('span').textContent = on ? 'Reminders on' : 'Reminders off';
  }

  function maybeAskPermission() {
    if (!pushSupported()) return;
    if (Notification.permission === 'default' && !sessionStorage.getItem('sl_skip_perm')) $('#perm-dialog').showModal();
  }

  $('#perm-no').onclick = () => { sessionStorage.setItem('sl_skip_perm', '1'); $('#perm-dialog').close(); };
  $('#perm-yes').onclick = async () => {
    const msg = $('#perm-msg');
    msg.textContent = '';
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { msg.textContent = 'No problem. You can switch reminders on later from the top bar.'; return; }
      await subscribe();
      $('#perm-dialog').close();
      toast('Reminders are on.');
      updateBell();
      api('/api/push/test', { method: 'POST' }).catch(() => {});
    } catch (e) {
      msg.textContent = e.status === 503 ? 'This server hasn\'t been set up for reminders yet.' : (e.message || 'Couldn\'t turn reminders on.');
    }
  };

  $('#bell').onclick = async () => {
    if (!pushSupported()) return toast('This browser can\'t do notifications. On iPhone, add the site to your Home Screen first.');
    if (Notification.permission === 'denied') return toast('Notifications are blocked for this site. Allow them in your browser\'s site settings.');
    if (Notification.permission === 'default') return $('#perm-dialog').showModal();
    try {
      await subscribe();
      await api('/api/push/test', { method: 'POST' });
      toast('Sent you a test reminder.');
      updateBell();
    } catch (e) { toast(e.message); }
  };

  // ---------- boot ----------
  (async () => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    try {
      const { user } = await api('/api/me');
      await enterApp(user, false);
    } catch {
      showAuth();
    }
  })();
})();