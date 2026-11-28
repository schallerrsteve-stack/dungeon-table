/* Dungeon Table: Supabase + Claude API adapter.
   Gives the app the same window.claude.use('db' | 'sample' | 'assets') interface it had on claude.ai,
   backed by a Supabase database, Supabase Storage and a Supabase Edge Function that calls Claude. */
(() => {
  'use strict';
  const CFG = window.DT_CONFIG || {};
  if (!window.supabase || !CFG.SUPABASE_URL || !CFG.SUPABASE_KEY) {
    document.addEventListener('DOMContentLoaded', () => alert('Dungeon Table is not configured yet: fill in config.js.'));
    return;
  }
  const sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_KEY);
  const FN_URL = CFG.SUPABASE_URL.replace(/\/$/, '') + '/functions/v1/dm';
  let uid = null;

  /* ---------- Models, prices (USD per million tokens) and usage ---------- */
  const MODELS = [
    { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', note: 'recommended', inp: 2, out: 10, cw: 2.5, cr: 0.10 },
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5', note: 'cheapest', inp: 0.10, out: 0.50, cw: 0.125, cr: 0.01 },
    { id: 'claude-opus-5-5', name: 'Opus 5.5', note: 'most careful, about 2x Sonnet', inp: 4, out: 20, cw: 5, cr: 0.20 }
  ];
  const getCfg = () => { try { return Object.assign({ main: 'claude-sonnet-5-5', helper: 'claude-haiku-5-5' }, JSON.parse(localStorage.getItem('dt-models') || '{}')); } catch { return { main: 'claude-sonnet-5-5', helper: 'claude-haiku-5-5' }; } };
  const month = () => new Date().toISOString().slice(0, 7);
  const getUsage = () => { try { const u = JSON.parse(localStorage.getItem('dt-usage') || '{}'); return u.month === month() ? u : { month: month(), usd: 0, calls: 0, last: 0 }; } catch { return { month: month(), usd: 0, calls: 0, last: 0 }; } };
  function track(modelId, u) {
    const m = MODELS.find(x => x.id === modelId) || MODELS[0];
    const cost = ((u.input_tokens || 0) * m.inp + (u.output_tokens || 0) * m.out + (u.cache_creation_input_tokens || 0) * m.cw + (u.cache_read_input_tokens || 0) * m.cr) / 1e6;
    const us = getUsage(); us.usd += cost; us.calls += 1; us.last = cost;
    try { localStorage.setItem('dt-usage', JSON.stringify(us)); } catch {}
  }
  window.DT_MODELS = {
    list: MODELS, get: getCfg, usage: getUsage,
    set: c => { try { localStorage.setItem('dt-models', JSON.stringify(Object.assign(getCfg(), c))); } catch {} }
  };
  const modelFor = tier => (tier === 'quick' ? getCfg().helper : getCfg().main);

  /* ---------- Sign-in ---------- */
  function loginOverlay() {
    return new Promise(resolve => {
      const box = document.createElement('div');
      box.id = 'dtLogin';
      box.innerHTML = `<div style="position:fixed;inset:0;z-index:9999;background:rgba(8,9,12,.92);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif">
        <form style="background:#16181d;border:1px solid #3a3226;border-radius:12px;padding:24px;width:min(360px,90vw);color:#e8e1cf;display:flex;flex-direction:column;gap:10px">
          <h2 style="margin:0 0 6px;font-weight:600;color:#d8a446">Dungeon Table</h2>
          <label>Email<input name="e" type="email" autocomplete="username" required style="width:100%;padding:8px;margin-top:4px;border-radius:6px;border:1px solid #444;background:#0e0f12;color:inherit"></label>
          <label>Password<input name="p" type="password" autocomplete="current-password" required style="width:100%;padding:8px;margin-top:4px;border-radius:6px;border:1px solid #444;background:#0e0f12;color:inherit"></label>
          <button style="padding:10px;border-radius:8px;border:0;background:#d8a446;color:#1a1408;font-weight:600;cursor:pointer">Sign in</button>
          <div class="msg" style="min-height:1.2em;color:#e88"></div>
        </form></div>`;
      const mount = () => document.body.appendChild(box);
      document.body ? mount() : document.addEventListener('DOMContentLoaded', mount);
      box.querySelector('form').addEventListener('submit', async ev => {
        ev.preventDefault();
        const f = ev.target, msg = box.querySelector('.msg');
        msg.textContent = 'Signing in…';
        const { data, error } = await sb.auth.signInWithPassword({ email: f.e.value.trim(), password: f.p.value });
        if (error) { msg.textContent = error.message; return; }
        box.remove(); resolve(data.user);
      });
    });
  }
  const ready = (async () => {
    const { data } = await sb.auth.getSession();
    const user = data.session ? data.session.user : await loginOverlay();
    uid = user.id;
    startRealtime();
  })();
  window.DT_signOut = async () => { await sb.auth.signOut(); location.reload(); };

  /* ---------- Database: one row per document path ---------- */
  const listeners = new Map();
  const snap = (path, row) => ({ id: path, exists: !!row, data: () => (row ? JSON.parse(JSON.stringify(row.data)) : undefined) });
  function notify(path, row) { const set = listeners.get(path); if (set) for (const cb of [...set]) { try { cb(snap(path, row)); } catch (e) { console.error(e); } } }
  function startRealtime() {
    sb.channel('docs-' + uid)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs', filter: 'user_id=eq.' + uid }, p => {
        if (p.eventType === 'DELETE') { if (p.old && p.old.path) notify(p.old.path, null); }
        else if (p.new && p.new.path) notify(p.new.path, p.new);
      }).subscribe();
  }
  async function getRow(path) {
    const { data, error } = await sb.from('docs').select('path,data').eq('user_id', uid).eq('path', path).maybeSingle();
    if (error) throw error;
    return data;
  }
  async function setRow(path, value) {
    const row = { user_id: uid, path, data: value, updated_at: new Date().toISOString() };
    const { error } = await sb.from('docs').upsert(row, { onConflict: 'user_id,path' });
    if (error) throw error;
    notify(path, row);
  }
  const db = {
    doc(path) {
      return {
        get: async () => snap(path, await getRow(path)),
        set: v => setRow(path, v),
        update: async patch => { const r = await getRow(path); await setRow(path, Object.assign({}, r ? r.data : {}, patch)); },
        delete: async () => { const { error } = await sb.from('docs').delete().eq('user_id', uid).eq('path', path); if (error) throw error; notify(path, null); },
        onSnapshot(cb) {
          if (!listeners.has(path)) listeners.set(path, new Set());
          listeners.get(path).add(cb);
          getRow(path).then(r => cb(snap(path, r))).catch(() => {});
          return () => { const s = listeners.get(path); if (s) s.delete(cb); };
        }
      };
    }
  };

  /* ---------- Storage for uploaded pictures ---------- */
  const assets = {
    async upload(file) {
      const safe = String(file.name || 'image').replace(/[^\w.-]+/g, '_').slice(-60);
      const path = `${uid}/${crypto.randomUUID()}-${safe}`;
      const { error } = await sb.storage.from('assets').upload(path, file, { contentType: file.type || 'application/octet-stream' });
      if (error) throw error;
      return { id: path };
    }
  };
  window.DT_BLOB = id => sb.storage.from('assets').getPublicUrl(id).data.publicUrl;

  /* ---------- Claude, through the "dm" Edge Function ---------- */
  const blobToB64 = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(b); });
  function errMsg(t) { try { const j = JSON.parse(t); return (j.error && (j.error.message || j.error)) || j.message || t; } catch { return t; } }
  async function sample(prompt, opts = {}) {
    await ready;
    const model = modelFor(opts.modelTier || 'default');
    const content = [];
    for (const im of (opts.images || [])) {
      if (!im) continue;
      content.push({ type: 'image', source: { type: 'base64', media_type: im.type && /^image\//.test(im.type) ? im.type : 'image/png', data: await blobToB64(im) } });
    }
    // Cache the long, unchanging rules at the top of DM prompts, so repeat turns cost less.
    const MARK = '\n\n<!--cache-->\n\n';
    let ptxt = String(prompt), cut = ptxt.indexOf(MARK), skip = MARK.length;
    if (cut < 0) { cut = ptxt.indexOf('\n\n## Campaign\n'); skip = 0; }
    if (cut > 3000) {
      content.push({ type: 'text', text: ptxt.slice(0, cut), cache_control: { type: 'ephemeral' } });
      content.push({ type: 'text', text: ptxt.slice(cut + skip) });
    } else content.push({ type: 'text', text: ptxt.replace(MARK, '\n\n') });

    const { data: { session } } = await sb.auth.getSession();
    if (!session) throw { code: 'not_granted', message: 'Please sign in again.' };
    let text = '';
    try {
      const res = await fetch(FN_URL, {
        method: 'POST', signal: opts.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session.access_token, apikey: CFG.SUPABASE_KEY },
        body: JSON.stringify({ model, max_tokens: opts.maxTokens || 12000, messages: [{ role: 'user', content }] })
      });
      if (!res.ok) {
        const t = await res.text();
        throw { code: res.status === 429 || res.status === 529 ? 'rate_limited' : 'api_error', message: errMsg(t) };
      }
      const reader = res.body.getReader(), dec = new TextDecoder();
      let buf = '';
      const usage = {};
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = chunk.split('\n').find(l => l.startsWith('data:'));
          if (!line) continue;
          let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
          if (ev.type === 'message_start' && ev.message) Object.assign(usage, ev.message.usage || {});
          else if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { text += ev.delta.text; if (opts.onText) opts.onText({ text }); }
          else if (ev.type === 'message_delta' && ev.usage) Object.assign(usage, ev.usage);
          else if (ev.type === 'error') throw { code: 'api_error', message: (ev.error && ev.error.message) || 'Claude returned an error', text };
        }
      }
      track(model, usage);
      return { text };
    } catch (e) {
      if (e && e.name === 'AbortError') { try { e.text = text; } catch {} }
      else if (e && typeof e === 'object' && !('text' in e)) e.text = text;
      throw e;
    }
  }
  sample.limits = async () => ({ images: { maxCount: 4 } });
  sample.json = async (prompt, opts) => {
    const r = await sample(prompt, opts);
    const t = (r.text || '').replace(/```[a-z]*/gi, '').trim();
    try { return JSON.parse(t); } catch {}
    const a = t.search(/[[{]/), b = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
    return a >= 0 && b > a ? JSON.parse(t.slice(a, b + 1)) : null;
  };

  /* ---------- The same interface the app used on claude.ai ---------- */
  window.claude = {
    use: async name => {
      await ready;
      if (name === 'db') return db;
      if (name === 'sample') return sample;
      if (name === 'assets') return assets;
      return null; // 'tts': the app falls back to the browser's own voice
    }
  };
})();
