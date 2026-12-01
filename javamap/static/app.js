/* JavaMap UI: vanilla JS, no dependencies, no network access beyond the local server. */
'use strict';
(function () {
  const STATIC = window.JAVAMAP_STATIC || null;
  const app = document.getElementById('app');
  const SVGNS = 'http://www.w3.org/2000/svg';

  // ------------------------------------------------------------------ helpers
  const $ = (sel, root) => (root || document).querySelector(sel);
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    setAttrs(el, attrs);
    append(el, kids);
    return el;
  }
  function sv(tag, attrs, ...kids) {
    const el = document.createElementNS(SVGNS, tag);
    setAttrs(el, attrs);
    append(el, kids);
    return el;
  }
  function setAttrs(el, attrs) {
    if (!attrs) return;
    for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.setAttribute('class', v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  function append(el, kids) {
    for (const k of kids.flat(Infinity)) {
      if (k == null || k === false) continue;
      el.append(k.nodeType ? k : document.createTextNode(String(k)));
    }
  }
  function add(el, ...kids) { append(el, kids); return el; }
  function push(map, k, v) { let a = map.get(k); if (!a) map.set(k, a = []); a.push(v); }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  let mctx = null;
  function textW(t, size, weight, mono) {
    if (!mctx) mctx = document.createElement('canvas').getContext('2d');
    mctx.font = (weight || 400) + ' ' + (size || 12) + 'px ' +
      (mono ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif');
    return mctx.measureText(t).width;
  }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  function fmt(n) { return Number(n).toLocaleString(); }

  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms || 2600);
  }
  const tip = $('#tip');
  function showTip(e, html) {
    tip.innerHTML = html; tip.hidden = false;
    const r = tip.getBoundingClientRect();
    let x = e.clientX + 14, y = e.clientY + 14;
    if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
    if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 14;
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  }
  function hideTip() { tip.hidden = true; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function api(path, params) {
    const u = new URL(path, location.href);
    for (const k in params || {}) u.searchParams.set(k, params[k]);
    const r = await fetch(u);
    const j = await r.json().catch(() => ({ error: r.statusText }));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  async function post(path, body) {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({ error: r.statusText }));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }

  // ------------------------------------------------------------------ prefs
  const DEFAULT_PREFS = {
    flowSearch: 'class', hideTests: true, showLib: false, showGuess: true, accessors: false, impls: true, collapseRepeats: true,
    edgeKinds: { calls: true, creates: true, extends: true, implements: true, has: true, uses: false },
    showExt: false, hideIsolated: true, theme: null, flowDepth: 4, graphDepth: 1, graphDir: 'both', level: null,
  };
  let prefs = Object.assign({}, DEFAULT_PREFS);
  try {
    const saved = JSON.parse(localStorage.getItem('javamap.prefs') || '{}');
    prefs = Object.assign(prefs, saved);
    prefs.edgeKinds = Object.assign({}, DEFAULT_PREFS.edgeKinds, saved.edgeKinds || {});
  } catch (e) { /* storage unavailable */ }
  function savePrefs() { try { localStorage.setItem('javamap.prefs', JSON.stringify(prefs)); } catch (e) { /* ignore */ } }

  function applyTheme() {
    if (prefs.theme) document.documentElement.setAttribute('data-theme', prefs.theme);
    else document.documentElement.removeAttribute('data-theme');
  }
  applyTheme();
  $('#themeBtn').onclick = () => {
    const dark = prefs.theme ? prefs.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    prefs.theme = dark ? 'light' : 'dark';
    savePrefs(); applyTheme();
  };

  // ------------------------------------------------------------------ model + index
  let P = null;      // {id, name}
  let M = null;      // model
  let IX = null;     // indexes
  let lastState = null;

  function buildIndex(m) {
    const cls = new Map(), meth = new Map(), out = new Map(), inn = new Map(), over = new Map();
    const subs = new Map(), depOut = new Map(), depIn = new Map(), pkgs = new Map();
    for (const c of m.classes) {
      cls.set(c.id, c);
      push(pkgs, c.pkg || '(default)', c);
      for (const s of c.supers) if (s.id) push(subs, s.id, c.id);
    }
    for (const x of m.methods) meth.set(x.id, x);
    for (const c of m.calls) { push(out, c.f, c); if (c.t) push(inn, c.t, c); }
    for (const x of m.methods) if (x.overrides) push(over, x.overrides, x.id);
    for (const d of m.deps) { push(depOut, d.s, d); if (!d.x) push(depIn, d.t, d); }
    const search = [];
    for (const c of m.classes) {
      if (c.kind === 'enumconst') continue;
      search.push({ type: 'class', id: c.id, text: c.name, low: c.simple.toLowerCase(), caps: caps(c.simple), sub: c.pkg, role: c.role, test: c.test });
    }
    for (const x of m.methods) {
      if (x.kind === 'init' || x.synthetic) continue;
      const c = cls.get(x.cls);
      const label = x.kind === 'ctor' ? 'new ' + c.name : c.name + '.' + x.name;
      search.push({ type: 'method', id: x.id, text: label + '(' + x.params.map(p => p.type).join(', ') + ')', low: x.name.toLowerCase(), caps: caps(x.name), sub: c.pkg, role: c.role, test: c.test, cls: c.simple.toLowerCase() });
    }
    return { cls, meth, out, inn, over, subs, depOut, depIn, pkgs, search };
  }
  function caps(s) { return (s.match(/[A-Z]/g) || []).join('').toLowerCase(); }

  async function loadProject(pid, force) {
    if (STATIC) {
      M = STATIC; P = { id: 'static', name: M.name };
    } else {
      app.innerHTML = '';
      add(app, h('div', { class: 'loading' }, h('div', { class: 'spinner' }), 'Scanning Java sources…'));
      const [m, st] = await Promise.all([
        api('/api/model', Object.assign({ project: pid }, force ? { refresh: '1' } : {})),
        api('/api/state', { project: pid }),
      ]);
      M = m; P = { id: pid, name: m.name }; lastState = st.state;
    }
    IX = buildIndex(M);
    $('#projName').textContent = M.name;
    $('#projName').title = M.root;
    $('#projCtx').hidden = false;
    $('#gsearchWrap').hidden = false;
    $('#refreshBtn').hidden = !!STATIC;
    graphCache = null;
  }

  const cls = id => IX.cls.get(id);
  const meth = id => IX.meth.get(id);
  const mcls = m => IX.cls.get(m.cls);
  const isTestCls = c => !!c && (c.test || c.role === 'test');
  function isAccessor(m) {
    if (!m) return false;
    if (m.synthetic && /getter|setter|accessor/.test(m.synthetic)) return true;
    return /^(get|set|is)[A-Z]/.test(m.name) && (m.end - m.line) <= 3 && m.params.length <= 1;
  }
  function hasBody(m) { return m && !m.abstract && !m.synthetic; }

  function implsOf(mid) {
    const res = [], seen = new Set([mid]), q = [mid];
    while (q.length) {
      const x = q.shift();
      for (const y of IX.over.get(x) || []) if (!seen.has(y)) { seen.add(y); res.push(y); q.push(y); }
    }
    return res;
  }
  function dispatchTargets(mid) {
    if (!prefs.impls) return [];
    return implsOf(mid).filter(x => !(prefs.hideTests && isTestCls(mcls(meth(x)))));
  }

  // labels
  function shortType(t) { return (t || '').replace(/<.*>/, '<…>').replace(/^.*\./, ''); }
  function paramsStr(m) {
    if (m.kind === 'init') return '';
    const s = m.params.map(p => shortType(p.type)).join(', ');
    return '(' + (s.length > 44 ? '…' : s) + ')';
  }
  function mName(m) {
    const c = mcls(m);
    if (m.kind === 'ctor') return 'new ' + c.simple;
    if (m.kind === 'init') return m.name === '<clinit>' ? 'static {…}' : '{init}';
    return m.name;
  }
  function mLabel(m, noCls) {
    const c = mcls(m);
    if (m.kind === 'ctor') return mName(m) + paramsStr(m);
    return (noCls ? '' : c.name + '.') + mName(m) + paramsStr(m);
  }
  function mFullSig(m) {
    const c = mcls(m);
    const ps = m.params.map(p => p.type + ' ' + p.name).join(', ');
    if (m.kind === 'ctor') return c.name + '(' + ps + ')';
    if (m.kind === 'init') return c.name + ' ' + mName(m);
    return (m.ret ? m.ret + ' ' : '') + c.name + '.' + m.name + '(' + ps + ')';
  }
  function libOwner(x) {
    if (!x) return '?';
    if (x.startsWith('new ')) return x.slice(4).replace(/\(.*$/, '');
    if (x.startsWith('super ')) return x.slice(6).replace(/\(.*$/, '');
    const i = x.lastIndexOf('.');
    return i > 0 ? x.slice(0, i) : '?';
  }
  function libMethod(x) {
    if (!x) return '?';
    if (x.startsWith('new ') || x.startsWith('super ')) return x;
    const i = x.lastIndexOf('.');
    return (i >= 0 ? x.slice(i + 1) : x) + '()';
  }
  function roleClass(role) { return 'role-' + (role || 'class'); }

  // ------------------------------------------------------------------ call children
  function callKey(c) { return c.t || ('x:' + (c.c || '') + ':' + c.x); }
  function keepCall(c) {
    if (c.g && !prefs.showGuess) return false;
    if (c.t) {
      const t = meth(c.t);
      if (!t) return false;
      if (!prefs.accessors && isAccessor(t)) return false;
      return true;
    }
    if (c.c) {
      if (!prefs.accessors && /Builder\.(?!build$)\w+$/.test(c.x || '')) return false;
      return true;
    }
    return prefs.showLib;
  }
  // merged (tree / graph)
  function outChildren(mid) {
    const res = [], by = new Map();
    for (const c of IX.out.get(mid) || []) {
      if (!keepCall(c)) continue;
      const k = callKey(c);
      const ex = by.get(k);
      if (ex) { ex.count++; ex.lines.push(c.l); ex.sites.push(c); continue; }
      const n = { call: c, t: c.t || null, count: 1, lines: [c.l], sites: [c], from: mid };
      by.set(k, n); res.push(n);
    }
    return res;
  }
  // in order, consecutive duplicates merged (sequence)
  function outSequence(mid) {
    const res = [];
    for (const c of IX.out.get(mid) || []) {
      if (!keepCall(c)) continue;
      const last = res[res.length - 1];
      if (last && callKey(last.call) === callKey(c)) { last.count++; continue; }
      res.push({ call: c, t: c.t || null, count: 1, lines: [c.l], from: mid });
    }
    return res;
  }
  function inChildren(mid) {
    const res = [], by = new Map();
    const add = (c, via) => {
      const f = meth(c.f);
      if (!f) return;
      if (prefs.hideTests && isTestCls(mcls(f))) return;
      if (c.g && !prefs.showGuess) return;
      const ex = by.get(c.f);
      if (ex) { ex.count++; ex.lines.push(c.l); ex.sites.push(c); return; }
      const n = { call: c, t: c.f, count: 1, lines: [c.l], sites: [c], via, from: c.f };
      by.set(c.f, n); res.push(n);
    };
    for (const c of IX.inn.get(mid) || []) add(c, null);
    let m = meth(mid);
    const seen = new Set();
    while (m && m.overrides && !seen.has(m.overrides)) {
      seen.add(m.overrides);
      const sup = meth(m.overrides);
      for (const c of IX.inn.get(m.overrides) || []) add(c, sup);
      m = sup;
    }
    return res;
  }
  function callerCount(mid) { return inChildren(mid).length; }

  // ------------------------------------------------------------------ routing
  function parseHash() {
    const raw = location.hash.slice(1) || '/';
    const qi = raw.indexOf('?');
    const path = qi >= 0 ? raw.slice(0, qi) : raw;
    const q = {};
    new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '').forEach((v, k) => { q[k] = v; });
    return { parts: path.split('/').filter(Boolean), q };
  }
  function href(view, q) {
    const base = STATIC ? '#/' + view : '#/p/' + P.id + '/' + view;
    const qs = new URLSearchParams();
    for (const k in q || {}) if (q[k] != null && q[k] !== '') qs.set(k, q[k]);
    const s = qs.toString();
    return base + (s ? '?' + s : '');
  }
  function go(view, q) { location.hash = href(view, q); }
  function setQuery(patch) {
    const { q } = parseHash();
    const nq = Object.assign({}, q, patch);
    history.replaceState(null, '', href(currentView, nq));
  }
  let currentView = null;
  let routing = Promise.resolve();

  async function route() {
    hideTip();
    const { parts, q } = parseHash();
    let view, pid;
    if (STATIC) {
      view = parts[0] || 'overview';
      if (!M) await loadProject('static');
    } else {
      if (parts[0] !== 'p' || !parts[1]) { currentView = null; return renderHome(); }
      pid = parts[1]; view = parts[2] || 'overview';
      if (!M || P.id !== pid) {
        try { await loadProject(pid); } catch (e) { return renderError(e); }
      }
    }
    currentView = view;
    for (const a of document.querySelectorAll('#tabs a')) {
      a.classList.toggle('active', a.dataset.view === view);
      a.setAttribute('href', href(a.dataset.view));
    }
    document.title = M.name + ' · JavaMap';
    app.innerHTML = '';
    const fn = { overview: renderOverview, graph: renderGraph, flow: renderFlow, classes: renderClasses, entries: renderEntries }[view] || renderOverview;
    try { fn(q); } catch (e) { console.error(e); renderError(e); }
  }
  window.addEventListener('hashchange', () => { routing = routing.then(route); });

  function renderError(e) {
    app.innerHTML = '';
    add(app, h('div', { class: 'error-box' }, h('h3', null, 'Something went wrong'), String(e.message || e),
      h('p', null, h('a', { href: '#/' }, 'Back to home'))));
  }

  // ------------------------------------------------------------------ home
  async function renderHome() {
    $('#projCtx').hidden = true; $('#gsearchWrap').hidden = true; $('#refreshBtn').hidden = true;
    document.title = 'JavaMap';
    M = null; P = null;
    app.innerHTML = '';
    const input = h('input', { type: 'text', placeholder: '~/code/my-java-service', autocomplete: 'off', spellcheck: 'false' });
    const drop = h('div', { class: 'dropdown', hidden: true });
    const err = h('div', { class: 'error-box', style: { margin: '10px 0', textAlign: 'left' } });
    const open = async (path) => {
      err.textContent = '';
      try {
        const info = await post('/api/open', { source: path || input.value });
        location.hash = '#/p/' + info.id + '/overview';
      } catch (e) { err.textContent = e.message; }
    };
    let items = [], active = -1, sugTimer = null;
    const paint = () => {
      drop.innerHTML = '';
      items.forEach((it, i) => add(drop, h('div', {
        class: 'dd-item' + (i === active ? ' active' : ''),
        onmousedown: (e) => { e.preventDefault(); input.value = it.path + '/'; suggest(); input.focus(); },
      }, h('span', { class: 't mono' }, it.path), it.java ? h('span', { class: 's' }, 'Java project') : null)));
      drop.hidden = !items.length;
    };
    const suggest = () => {
      clearTimeout(sugTimer);
      sugTimer = setTimeout(async () => {
        try { items = (await api('/api/suggest', { prefix: input.value })).items; } catch (e) { items = []; }
        active = -1; paint();
      }, 80);
    };
    input.addEventListener('input', suggest);
    input.addEventListener('focus', () => { if (input.value) suggest(); });
    input.addEventListener('blur', () => setTimeout(() => { drop.hidden = true; }, 150));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Tab' && items.length) {
        e.preventDefault();
        input.value = items[Math.max(active, 0)].path + '/'; suggest();
      } else if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); paint(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { active = Math.max(-1, active - 1); paint(); e.preventDefault(); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        if (active >= 0) { input.value = items[active].path; active = -1; }
        drop.hidden = true; open();
      } else if (e.key === 'Escape') drop.hidden = true;
    });
    const recentBox = h('div', { class: 'recent' });
    const page = h('div', { class: 'home' },
      h('h1', null, 'JavaMap'),
      h('p', { class: 'lead' }, 'Map the classes, dependencies and call flow of a Java code base. Everything runs on this machine; nothing is uploaded.'),
      h('form', { class: 'open-form', onsubmit: (e) => { e.preventDefault(); open(); } }, input, drop, h('button', { class: 'primary', type: 'submit' }, 'Scan')),
      err, recentBox,
      h('div', { class: 'notes' },
        h('p', null, 'Point it at any folder that contains ', h('code', null, '.java'), ' files: a Maven or Gradle project, a multi-module repo, or a single ', h('code', null, 'src'), ' folder. Press ', h('kbd', null, 'Tab'), ' to complete folder names.'),
        h('p', null, 'It reads source code only. No build, no compilation, no network. Build output folders (', h('code', null, 'target'), ', ', h('code', null, 'build'), ', ', h('code', null, 'out'), ') are skipped.')));
    add(app, h('div', { class: 'view scroll' }, page));
    input.focus();
    try {
      const r = await api('/api/recent');
      if (r.projects.length) {
        add(recentBox, h('h3', null, 'Recent'));
        for (const p of r.projects) {
          add(recentBox, h('div', { class: 'recent-item', onclick: () => open(p.path) },
            h('span', { class: 'n' }, p.name), h('span', { class: 'p' }, p.path),
            p.exists ? null : h('span', { class: 'badge warn' }, 'missing'),
            h('button', {
              class: 'x', title: 'Remove from list', onclick: async (e) => {
                e.stopPropagation(); await post('/api/forget', { project: p.id }); renderHome();
              },
            }, '✕')));
        }
      }
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ global search
  (function initSearch() {
    const input = $('#gsearch'), drop = $('#gsearchDrop');
    let items = [], active = 0;
    const run = () => {
      const q = input.value.trim().toLowerCase();
      if (!q || !IX) { drop.hidden = true; return; }
      const dot = q.indexOf('.');
      const scored = [];
      for (const it of IX.search) {
        if (prefs.hideTests && it.test) continue;
        let s = -1;
        if (dot > 0 && it.type === 'method') {
          const [a, b] = [q.slice(0, dot), q.slice(dot + 1)];
          if (it.cls.startsWith(a) && it.low.startsWith(b)) s = 4;
        } else if (it.low === q) s = 5;
        else if (it.low.startsWith(q)) s = 4;
        else if (it.caps.startsWith(q) && q.length > 1) s = 3;
        else if (it.low.includes(q)) s = 2;
        else if (it.text.toLowerCase().includes(q)) s = 1;
        if (s >= 0) scored.push([s + (it.type === 'class' ? 0.5 : 0), it]);
      }
      scored.sort((a, b) => b[0] - a[0] || a[1].text.length - b[1].text.length);
      items = scored.slice(0, 40).map(x => x[1]);
      active = 0;
      paint();
    };
    const paint = () => {
      drop.innerHTML = '';
      items.forEach((it, i) => add(drop, h('div', {
        class: 'dd-item' + (i === active ? ' active' : ''),
        onmousedown: (e) => { e.preventDefault(); pick(it); },
      }, h('span', { class: 'k' }, it.type === 'class' ? 'class' : 'method'),
      h('span', { class: 'dot ' + roleClass(it.role) }),
      h('span', { class: 't' + (it.type === 'method' ? ' mono' : '') }, it.text),
      h('span', { class: 's' }, it.sub))));
      if (!items.length) add(drop, h('div', { class: 'empty' }, 'No matches'));
      drop.hidden = false;
    };
    const pick = (it) => {
      drop.hidden = true; input.value = ''; input.blur();
      if (it.type === 'class') go('classes', { c: it.id });
      else go('flow', { m: it.id, tab: 'tree' });
    };
    input.addEventListener('input', run);
    input.addEventListener('focus', run);
    input.addEventListener('blur', () => setTimeout(() => { drop.hidden = true; }, 150));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); paint(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); paint(); e.preventDefault(); }
      else if (e.key === 'Enter') { if (items[active]) pick(items[active]); }
      else if (e.key === 'Escape') { drop.hidden = true; input.blur(); }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !$('#gsearchWrap').hidden) {
        e.preventDefault(); input.focus();
      }
      if (e.key === 'Escape') closeSource();
    });
  })();

  $('#refreshBtn').onclick = async () => {
    if (!P) return;
    const pid = P.id;
    M = null;
    try { await loadProject(pid, true); toast('Rescanned ' + plural(M.stats.files, 'file')); } catch (e) { return renderError(e); }
    route();
  };

  // auto reload when sources change on disk
  setInterval(async () => {
    if (STATIC || !P || document.hidden || !M) return;
    try {
      const st = await api('/api/state', { project: P.id });
      if (lastState && st.state !== lastState) {
        lastState = st.state;
        const pid = P.id;
        await loadProject(pid);
        toast('Sources changed on disk: model updated');
        route();
      }
    } catch (e) { /* ignore */ }
  }, 4000);

  // ------------------------------------------------------------------ source drawer
  const srcCache = new Map();
  async function getSource(file) {
    if (STATIC) return (STATIC.sources || {})[file];
    if (srcCache.has(file)) return srcCache.get(file);
    const r = await api('/api/source', { project: P.id, file });
    srcCache.set(file, r.text);
    return r.text;
  }
  const JAVA_KW = new Set(('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null var record yield sealed permits').split(' '));
  function highlightJava(text) {
    const re = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|("""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+')|(@[A-Za-z_][\w.]*)|\b(\d[\d_]*\.?[\d_]*[lLfFdD]?|0[xX][0-9a-fA-F_]+)\b|([A-Za-z_$][\w$]*)/g;
    const lines = [[]];
    let last = 0, m;
    const emit = (txt, cls) => {
      const segs = txt.split('\n');
      segs.forEach((sg, i) => {
        if (i > 0) lines.push([]);
        if (sg) lines[lines.length - 1].push(cls ? '<span class="' + cls + '">' + esc(sg) + '</span>' : esc(sg));
      });
    };
    while ((m = re.exec(text))) {
      if (m.index > last) emit(text.slice(last, m.index));
      if (m[1]) emit(m[1], 'cm');
      else if (m[2]) emit(m[2], 'st');
      else if (m[3]) emit(m[3], 'an');
      else if (m[4]) emit(m[4], 'nu');
      else if (m[5]) emit(m[5], JAVA_KW.has(m[5]) ? 'kw' : (/^[A-Z]/.test(m[5]) ? 'ty' : null));
      last = re.lastIndex;
    }
    if (last < text.length) emit(text.slice(last));
    return lines.map(l => l.join(''));
  }
  async function openSource(file, line, from, to) {
    const d = $('#drawer');
    $('#drawerTitle').textContent = file + (line ? ':' + line : '');
    const body = $('#drawerBody');
    body.innerHTML = '';
    d.hidden = false;
    let text;
    try { text = await getSource(file); } catch (e) { add(body, h('div', { class: 'empty' }, e.message)); return; }
    if (text == null) { add(body, h('div', { class: 'empty' }, 'Source not embedded in this export.')); return; }
    const lines = highlightJava(text);
    const code = h('div', { class: 'code' });
    let target = null;
    lines.forEach((html, i) => {
      const n = i + 1;
      const el = h('div', { class: 'l' + (n === line ? ' hl' : (from && n >= from && n <= to ? ' mark' : '')) });
      el.append(h('span', { class: 'n' }, String(n)));
      const c = h('span'); c.innerHTML = html || ' ';
      el.append(c);
      code.append(el);
      if (n === (line || from)) target = el;
    });
    add(body, code);
    if (target) requestAnimationFrame(() => { body.scrollTop = Math.max(0, target.offsetTop - body.clientHeight / 3); });
  }
  function closeSource() { $('#drawer').hidden = true; }
  $('#drawerClose').onclick = closeSource;
  function openMethodSource(m) { openSource(mcls(m).file, m.line, m.line, m.end); }
  function openClassSource(c) { openSource(c.file, c.line, c.line, c.end); }

  // ------------------------------------------------------------------ pan / zoom
  function panZoom(svg, g, opts) {
    let tx = 0, ty = 0, k = 1;
    const apply = () => { g.setAttribute('transform', 'translate(' + tx + ',' + ty + ') scale(' + k + ')'); if (opts && opts.onChange) opts.onChange(k); };
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > Math.abs(e.deltaX) * 0.6 && !e.shiftKey) {
        const nk = clamp(k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)), 0.05, 4);
        tx = mx - (mx - tx) * nk / k; ty = my - (my - ty) * nk / k; k = nk;
      } else { tx -= e.deltaX; ty -= e.deltaY; }
      apply();
    }, { passive: false });
    let drag = null;
    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.node, .mnode')) return;
      drag = { x: e.clientX, y: e.clientY, tx, ty, moved: false };
      svg.setPointerCapture(e.pointerId);
      svg.classList.add('dragging');
    });
    svg.addEventListener('pointermove', (e) => {
      if (!drag) return;
      tx = drag.tx + e.clientX - drag.x; ty = drag.ty + e.clientY - drag.y;
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3) drag.moved = true;
      apply();
    });
    const end = (e) => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null; svg.classList.remove('dragging');
      if (!moved && opts && opts.onBackgroundClick) opts.onBackgroundClick(e);
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    return {
      fit(box, pad) {
        pad = pad == null ? 40 : pad;
        const W = svg.clientWidth || 800, H = svg.clientHeight || 600;
        if (!box || box.w <= 0) return;
        k = clamp(Math.min((W - pad * 2) / box.w, (H - pad * 2) / box.h), 0.08, 1.4);
        tx = W / 2 - (box.x + box.w / 2) * k; ty = H / 2 - (box.y + box.h / 2) * k;
        apply();
      },
      zoom(f) {
        const W = (svg.clientWidth || 800) / 2, H = (svg.clientHeight || 600) / 2;
        const nk = clamp(k * f, 0.05, 4);
        tx = W - (W - tx) * nk / k; ty = H - (H - ty) * nk / k; k = nk; apply();
      },
      center(x, y) {
        const W = svg.clientWidth || 800, H = svg.clientHeight || 600;
        tx = W / 2 - x * k; ty = H / 2 - y * k; apply();
      },
      toLocal(cx, cy) { const r = svg.getBoundingClientRect(); return { x: (cx - r.left - tx) / k, y: (cy - r.top - ty) / k }; },
      get k() { return k; },
    };
  }
  function arrowDefs(svg, names) {
    const defs = sv('defs');
    for (const [id, color] of names) {
      defs.append(sv('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse', markerUnits: 'userSpaceOnUse' },
        sv('path', { d: 'M0,0 L10,5 L0,10 z', style: 'fill:' + color })));
    }
    svg.append(defs);
  }
  function zoomButtons(pz, fitFn) {
    return h('div', { class: 'zoom-ctl' },
      h('button', { title: 'Zoom in', onclick: () => pz.zoom(1.25) }, '+'),
      h('button', { title: 'Zoom out', onclick: () => pz.zoom(0.8) }, '−'),
      h('button', { title: 'Fit to screen', onclick: fitFn }, '⤢'));
  }

  // ------------------------------------------------------------------ overview
  function renderOverview() {
    const s = M.stats;
    const classes = M.classes.filter(c => c.kind !== 'enumconst');
    const prod = classes.filter(c => !isTestCls(c));
    const entries = M.methods.filter(m => m.entry && m.entry.type !== 'test');
    const pct = s.calls ? Math.round(100 * s.resolved / s.calls) : 0;
    const projCalls = M.calls.filter(c => c.t || c.c).length;
    const cards = h('div', { class: 'cards' },
      card(fmt(s.files), 'Java files'), card(fmt(s.lines), 'lines'),
      card(fmt(prod.length), 'classes (' + (classes.length - prod.length) + ' test)'),
      card(fmt(s.methods), 'methods'), card(fmt(s.calls), 'call sites'),
      card(fmt(projCalls), 'calls into project code'),
      card(entries.length, 'entry points'),
      card(IX.pkgs.size, 'packages'));
    function card(v, l) { return h('div', { class: 'card' }, h('div', { class: 'v' }, v), h('div', { class: 'l' }, l)); }

    // packages
    const pkgRows = [...IX.pkgs.entries()].map(([p, cs]) => {
      const vis = cs.filter(c => c.kind !== 'enumconst' && !(prefs.hideTests && isTestCls(c)));
      return [p, vis];
    }).filter(x => x[1].length).sort((a, b) => a[0].localeCompare(b[0]));
    const maxP = Math.max(1, ...pkgRows.map(x => x[1].length));
    const pkgTable = h('table', { class: 't' }, h('tr', null, h('th', null, 'Package'), h('th', null, 'Classes'), h('th', null, 'Roles')),
      pkgRows.map(([p, cs]) => {
        const roles = {};
        cs.forEach(c => { roles[c.role] = (roles[c.role] || 0) + 1; });
        return h('tr', { class: 'click', onclick: () => go('graph', { pkg: '=' + p, level: 'class' }) },
          h('td', { class: 'mono' }, p),
          h('td', null, h('div', { class: 'bar-cell' }, h('div', { class: 'b', style: { width: (60 * cs.length / maxP + 2) + 'px' } }), cs.length)),
          h('td', null, h('div', { class: 'rolebar', title: Object.entries(roles).map(([r, n]) => r + ': ' + n).join(', ') },
            Object.entries(roles).map(([r, n]) => h('span', { class: roleClass(r), style: { flex: n } })))));
      }));

    // most called methods
    const counts = new Map();
    for (const c of M.calls) {
      if (!c.t || c.g) continue;
      const t = meth(c.t);
      if (!t || isAccessor(t) || t.kind === 'init') continue;
      const f = meth(c.f);
      if (prefs.hideTests && f && isTestCls(mcls(f))) continue;
      let set = counts.get(c.t); if (!set) counts.set(c.t, set = new Set());
      set.add(c.f);
    }
    const top = [...counts.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 12);
    const topTable = h('table', { class: 't' }, h('tr', null, h('th', null, 'Method'), h('th', null, 'Callers')),
      top.map(([id, set]) => {
        const m = meth(id);
        return h('tr', { class: 'click', onclick: () => go('flow', { m: id, tab: 'callers' }) },
          h('td', { class: 'sig' }, h('span', { class: 'dot ' + roleClass(mcls(m).role) }), ' ', mLabel(m)),
          h('td', { class: 'num' }, set.size));
      }));

    // most connected classes
    const conn = new Map();
    for (const d of M.deps) {
      if (d.x) continue;
      const a = cls(d.s), b = cls(d.t);
      if (!a || !b || (prefs.hideTests && (isTestCls(a) || isTestCls(b)))) continue;
      const add = (id, k) => { let e = conn.get(id); if (!e) conn.set(id, e = { o: new Set(), i: new Set() }); e[k].add(k === 'o' ? d.t : d.s); };
      add(d.s, 'o'); add(d.t, 'i');
    }
    const hubs = [...conn.entries()].sort((a, b) => (b[1].o.size + b[1].i.size) - (a[1].o.size + a[1].i.size)).slice(0, 12);
    const hubTable = h('table', { class: 't' }, h('tr', null, h('th', null, 'Class'), h('th', null, 'Depends on'), h('th', null, 'Used by')),
      hubs.map(([id, e]) => {
        const c = cls(id);
        return h('tr', { class: 'click', onclick: () => go('classes', { c: id }) },
          h('td', null, h('span', { class: 'dot ' + roleClass(c.role) }), ' ', c.name, ' ', h('span', { class: 'muted small' }, c.role)),
          h('td', { class: 'num' }, e.o.size), h('td', { class: 'num' }, e.i.size));
      }));

    const entryList = h('table', { class: 't' }, entries.slice(0, 12).map(m => h('tr', { class: 'click', onclick: () => go('flow', { m: m.id, tab: 'seq' }) },
      h('td', null, entryBadge(m.entry)), h('td', { class: 'sig' }, mLabel(m)))));

    const errs = M.files.filter(f => f.errors && f.errors.length);
    add(app, h('div', { class: 'view' }, h('div', { class: 'ov' },
      h('h2', { style: { margin: '0 0 4px' } }, M.name),
      h('div', { class: 'muted mono small', style: { marginBottom: '18px' } }, M.root),
      cards,
      h('div', { class: 'ov-grid' },
        h('div', { class: 'section', style: { marginTop: 0 } }, h('h3', null, 'Where requests start'),
          entries.length ? entryList : h('div', { class: 'muted' }, 'No HTTP handlers, listeners, schedulers or main methods found.'),
          entries.length > 12 ? h('p', null, h('a', { href: href('entries') }, 'All ' + entries.length + ' entry points →')) : null),
        h('div', { class: 'section', style: { marginTop: 0 } }, h('h3', null, 'Most called methods'), topTable),
        h('div', { class: 'section', style: { marginTop: 0 } }, h('h3', null, 'Most connected classes'), hubTable),
        h('div', { class: 'section', style: { marginTop: 0 } }, h('h3', null, 'Packages'), pkgTable)),
      h('div', { class: 'section' }, h('h3', null, 'About the analysis'),
        h('p', { class: 'muted', style: { maxWidth: '760px', lineHeight: 1.6 } },
          pct + '% of call sites resolved to a method in this project. The rest are calls into the JDK or libraries, or have a receiver whose type couldn\'t be worked out from source alone (for example, values from a lambda or a library call). ',
          'Calls marked "guess" were matched by a method name that only one project class defines.'),
        errs.length ? h('details', null, h('summary', null, plural(errs.length, 'file') + ' had parse warnings'),
          h('ul', { class: 'small mono' }, errs.map(f => h('li', null, h('a', { onclick: () => openSource(f.path) }, f.path), ': ', f.errors[0])))) : null))));
  }
  function entryBadge(e) {
    if (!e) return null;
    if (e.type === 'http') {
      return h('span', { class: 'badge http' }, h('span', { class: 'verb ' + (e.verb || 'ANY'), style: { width: 'auto', marginRight: '5px' } }, e.verb || ''), e.path || e.label);
    }
    return h('span', { class: 'badge entry' }, e.label);
  }

  // ------------------------------------------------------------------ class dependency graph
  let graphCache = null;   // {sig, pos}
  const GRAPH_NODE_LIMIT = 120;
  const GRAPH_EDGE_LIMIT = 360;
  const EDGE_KINDS = ['calls', 'creates', 'extends', 'implements', 'has', 'uses'];
  const EDGE_PRIO = { extends: 6, implements: 5, calls: 4, creates: 3, has: 2, uses: 1 };
  const EDGE_DESC = { calls: 'calls methods of', creates: 'creates instances of', extends: 'subclass of', implements: 'implements the interface', has: 'has a field of type', uses: 'uses the type' };

  function graphModel(q) {
    const pkgf = (q.pkg || '').trim();
    const eligible = c => c && c.kind !== 'enumconst' && !(prefs.hideTests && isTestCls(c));
    const focus = q.level !== 'package' && eligible(cls(q.focus)) ? q.focus : null;
    const level = q.level || (focus ? 'class' : prefs.level) ||
      (M.classes.length > GRAPH_NODE_LIMIT && !pkgf ? 'package' : 'class');
    const depth = Math.max(1, Math.min(3, Number(q.depth || prefs.graphDepth) || 1));
    const dir = q.dir || prefs.graphDir || 'both';
    const kinds = prefs.edgeKinds;
    const pkgQuery = pkgf.toLowerCase();
    const pkgMatch = pkgf.startsWith('=')
      ? p => (p || '(default)') === (pkgf.slice(1) || '(default)')
      : p => p.toLowerCase().includes(pkgQuery);
    const visible = new Map();
    if (focus) {
      visible.set(focus, cls(focus));
      let frontier = [focus];
      for (let i = 0; i < depth && frontier.length; i++) {
        const next = [];
        const visit = (d, id) => {
          if (d.x || !kinds[d.k] || visible.has(id)) return;
          const c = cls(id);
          if (!eligible(c)) return;
          visible.set(id, c);
          next.push(id);
        };
        for (const id of frontier) {
          if (dir !== 'in') for (const d of IX.depOut.get(id) || []) visit(d, d.t);
          if (dir !== 'out') for (const d of IX.depIn.get(id) || []) visit(d, d.s);
        }
        frontier = next;
      }
    } else {
      for (const c of M.classes) {
        if (eligible(c) && pkgMatch(c.pkg)) visible.set(c.id, c);
      }
    }
    const showExt = prefs.showExt && level === 'class';
    const nodes = new Map(), edges = new Map();
    const nodeFor = (c) => level === 'package' ? 'pkg:' + (c.pkg || '(default)') : c.id;
    for (const c of visible.values()) {
      const id = nodeFor(c);
      if (!nodes.has(id)) {
        if (level === 'package') nodes.set(id, { id, pkg: true, label: shortPkg(c.pkg || '(default)'), full: c.pkg || '(default)', count: 0, group: parentPkg(c.pkg), role: 'class' });
        else nodes.set(id, { id, label: c.name, sub: c.kind === 'interface' ? '«interface»' : c.kind === 'enum' ? '«enum»' : c.kind === 'record' ? '«record»' : (c.mods.includes('abstract') ? '«abstract»' : null), role: c.role, group: c.pkg, cls: c });
      }
      nodes.get(id).count = (nodes.get(id).count || 0) + 1;
    }
    for (const c of visible.values()) {
      const a = nodeFor(c);
      for (const d of IX.depOut.get(c.id) || []) {
        if (!kinds[d.k] || (d.x ? !showExt || (focus && c.id !== focus) : !visible.has(d.t))) continue;
        let b;
        if (d.x) {
          b = 'ext:' + d.t;
          if (!nodes.has(b)) nodes.set(b, { id: b, label: d.t, ext: true, role: 'lib', group: '~ext' });
        } else b = nodeFor(visible.get(d.t));
        if (a === b) continue;
        const key = a + '>' + b;
        let e = edges.get(key);
        if (!e) edges.set(key, e = { s: a, t: b, kinds: {}, n: 0, ext: !!d.x });
        e.kinds[d.k] = (e.kinds[d.k] || 0) + d.n;
        e.n += d.n;
      }
    }
    for (const e of edges.values()) {
      e.kind = Object.keys(e.kinds).sort((x, y) => EDGE_PRIO[y] - EDGE_PRIO[x])[0];
      if (edges.has(e.t + '>' + e.s)) e.bi = true;
    }
    if (prefs.hideIsolated && !focus) {
      const used = new Set();
      for (const e of edges.values()) { used.add(e.s); used.add(e.t); }
      for (const id of [...nodes.keys()]) if (!used.has(id) && nodes.size > 1) nodes.delete(id);
    }
    if (focus && nodes.has(focus)) nodes.get(focus).focus = true;
    return { level, nodes: [...nodes.values()], edges: [...edges.values()], focus, pkgf, depth, dir };
  }

  function graphPreview(gm) {
    if (gm.focus || gm.pkgf.startsWith('=')) {
      return { nodes: gm.nodes, edges: gm.edges, byId: new Map(gm.nodes.map(n => [n.id, n])) };
    }
    let ranked = gm.nodes;
    if (ranked.length > GRAPH_NODE_LIMIT) {
      const degrees = new Map();
      for (const e of gm.edges) {
        degrees.set(e.s, (degrees.get(e.s) || 0) + 1);
        degrees.set(e.t, (degrees.get(e.t) || 0) + 1);
      }
      ranked = [...ranked].sort((a, b) => (degrees.get(b.id) || 0) - (degrees.get(a.id) || 0));
    }
    const nodes = ranked.slice(0, GRAPH_NODE_LIMIT);
    const byId = new Map(nodes.map(n => [n.id, n]));
    let edges = gm.edges.filter(e => byId.has(e.s) && byId.has(e.t));
    if (edges.length > GRAPH_EDGE_LIMIT) {
      edges.sort((a, b) => b.n - a.n);
      edges = edges.slice(0, GRAPH_EDGE_LIMIT);
    }
    const pairs = new Set(edges.map(e => e.s + '>' + e.t));
    edges = edges.map(e => ({ ...e, bi: e.bi && pairs.has(e.t + '>' + e.s) }));
    return { nodes, edges, byId };
  }
  function shortPkg(p) {
    const parts = p.split('.');
    return parts.length > 3 ? '…' + parts.slice(-2).join('.') : p;
  }
  function parentPkg(p) { return (p || '').split('.').slice(0, -1).join('.'); }

  function layoutGraph(nodes, edges) {
    if (nodes.length <= GRAPH_NODE_LIMIT && edges.length <= GRAPH_EDGE_LIMIT) {
      layoutForce(nodes, edges);
      return;
    }
    // Large scopes keep every node and edge. A grid avoids running the
    // pairwise force simulation on them and preserves clearance between labels.
    let maxWidth = 0, maxHeight = 0;
    for (const node of nodes) {
      maxWidth = Math.max(maxWidth, node.w);
      maxHeight = Math.max(maxHeight, node.h);
    }
    const width = maxWidth + 48, height = maxHeight + 36;
    const columns = Math.ceil(Math.sqrt(nodes.length * height / width));
    const rows = Math.ceil(nodes.length / columns);
    const slots = nodes.map((_, i) => ({
      x: (i % columns - (columns - 1) / 2) * width,
      y: (Math.floor(i / columns) - (rows - 1) / 2) * height,
    }));
    if (nodes[0].focus) {
      // Focused nodes arrive in breadth-first order.
      slots.sort((a, b) => (a.x * a.x + a.y * a.y) - (b.x * b.x + b.y * b.y));
    }
    nodes.forEach((node, i) => Object.assign(node, slots[i]));
  }

  function layoutForce(nodes, edges) {
    const n = nodes.length;
    if (!n) return;
    const groups = new Map();
    nodes.forEach(nd => push(groups, nd.group || '', nd));
    const G = [...groups.keys()].sort();
    const R = Math.max(150, Math.sqrt(n) * 75);
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
    G.forEach((g, i) => {
      const a = 2 * Math.PI * i / G.length;
      const cx = G.length > 1 ? Math.cos(a) * R : 0, cy = G.length > 1 ? Math.sin(a) * R : 0;
      const spread = 60 + Math.sqrt(groups.get(g).length) * 40;
      groups.get(g).forEach(nd => { nd.x = cx + rnd() * spread; nd.y = cy + rnd() * spread; });
    });
    const idx = new Map(nodes.map((nd, i) => [nd.id, i]));
    const E = edges.map(e => [idx.get(e.s), idx.get(e.t)]).filter(([a, b]) => a != null && b != null && a !== b);
    const X = new Float64Array(n), Y = new Float64Array(n), W = new Float64Array(n), gi = new Int32Array(n);
    const gIndex = new Map(G.map((g, i) => [g, i]));
    nodes.forEach((nd, i) => { X[i] = nd.x; Y[i] = nd.y; W[i] = nd.w; gi[i] = gIndex.get(nd.group || ''); });
    const iters = n > 80 ? 120 : 240;
    const KR = 22000;
    const springs = E.map(([a, b]) => [a, b, Math.max(210, (W[a] + W[b]) / 2 + 64)]);
    const fx = new Float64Array(n), fy = new Float64Array(n);
    const gx = new Float64Array(G.length), gy = new Float64Array(G.length), gc = new Float64Array(G.length);
    for (let it = 0; it < iters; it++) {
      const alpha = 1 - it / iters;
      fx.fill(0); fy.fill(0);
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          let dx = X[i] - X[j], dy = Y[i] - Y[j];
          let d2 = dx * dx + dy * dy;
          if (d2 < 1) { dx = rnd(); dy = rnd(); d2 = 1; }
          if (d2 > 640000) continue;
          const wi = (W[i] + W[j]) / 260;
          const f = KR * wi / d2;
          const d = Math.sqrt(d2);
          fx[i] += dx / d * f; fy[i] += dy / d * f;
          fx[j] -= dx / d * f; fy[j] -= dy / d * f;
        }
      }
      for (const [a, b, length] of springs) {
        const dx = X[b] - X[a], dy = Y[b] - Y[a];
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const f = (d - length) * 0.04;
        fx[a] += dx / d * f; fy[a] += dy / d * f;
        fx[b] -= dx / d * f; fy[b] -= dy / d * f;
      }
      gx.fill(0); gy.fill(0); gc.fill(0);
      for (let i = 0; i < n; i++) { gx[gi[i]] += X[i]; gy[gi[i]] += Y[i]; gc[gi[i]]++; }
      for (let i = 0; i < n; i++) {
        const g = gi[i];
        fx[i] += (gx[g] / gc[g] - X[i]) * 0.018 - X[i] * 0.003;
        fy[i] += (gy[g] / gc[g] - Y[i]) * 0.018 - Y[i] * 0.003;
      }
      const maxStep = 40 * alpha + 2;
      for (let i = 0; i < n; i++) {
        let dx = fx[i] * 0.4, dy = fy[i] * 0.4;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d > maxStep) { dx *= maxStep / d; dy *= maxStep / d; }
        X[i] += dx; Y[i] += dy;
      }
    }
    nodes.forEach((nd, i) => { nd.x = X[i]; nd.y = Y[i]; });
    spaceGraphNodes(nodes);
  }

  function spaceGraphNodes(nodes) {
    const ordered = [...nodes].sort((a, b) => Number(!!b.focus) - Number(!!a.focus) ||
      (a.x * a.x + a.y * a.y) - (b.x * b.x + b.y * b.y));
    const placed = [];
    for (const node of ordered) {
      // Keep the force layout's horizontal positions and find the nearest free
      // vertical position among boxes with overlapping horizontal clearance.
      const blocked = [];
      for (const other of placed) {
        if (Math.abs(node.x - other.x) >= (node.w + other.w) / 2 + 48) continue;
        const clearance = (node.h + other.h) / 2 + 36;
        blocked.push([other.y - clearance, other.y + clearance]);
      }
      blocked.sort((a, b) => a[0] - b[0]);
      let start = -Infinity, end = -Infinity;
      for (const [low, high] of blocked) {
        if (low >= end) {
          if (node.y > start && node.y < end) break;
          start = low;
        }
        end = Math.max(end, high);
      }
      if (node.y > start && node.y < end) {
        node.y = node.y - start <= end - node.y ? start : end;
      }
      placed.push(node);
    }
  }

  function clipToBox(x1, y1, x2, y2, w, h) {
    const dx = x1 - x2, dy = y1 - y2;
    if (!dx && !dy) return [x2, y2];
    const t = Math.min(dx ? (w / 2 + 3) / Math.abs(dx) : Infinity, dy ? (h / 2 + 3) / Math.abs(dy) : Infinity);
    return [x2 + dx * t, y2 + dy * t];
  }

  function renderGraph(q) {
    const gm = graphModel(q);
    const view = h('div', { class: 'view' });
    const side = h('div', { class: 'side' });
    const canvas = h('div', { class: 'canvas' });
    const panel = h('div', { class: 'panel' });
    view.append(side, canvas, panel);
    add(app, view);

    const upd = (patch) => go('graph', Object.assign({}, q, patch));
    // sidebar controls
    const segBtn = (label, on, fn) => h('button', { class: on ? 'on' : '', onclick: fn }, label);
    const focusInput = h('input', { type: 'search', placeholder: 'Class name…', value: gm.focus ? cls(gm.focus).name : '' });
    const focusDrop = h('div', { class: 'dropdown', hidden: true });
    focusInput.addEventListener('input', () => {
      const v = focusInput.value.trim().toLowerCase();
      focusDrop.innerHTML = '';
      if (!v) { focusDrop.hidden = true; return; }
      const res = M.classes.filter(c => c.kind !== 'enumconst' && !(prefs.hideTests && isTestCls(c)) && c.name.toLowerCase().includes(v)).slice(0, 30);
      res.forEach(c => add(focusDrop, h('div', { class: 'dd-item', onmousedown: (e) => { e.preventDefault(); upd({ focus: c.id, level: 'class' }); } },
        h('span', { class: 'dot ' + roleClass(c.role) }), h('span', { class: 't' }, c.name), h('span', { class: 's' }, c.pkg))));
      focusDrop.hidden = !res.length;
    });
    focusInput.addEventListener('blur', () => setTimeout(() => { focusDrop.hidden = true; }, 150));
    const pkgInput = h('input', { type: 'search', placeholder: 'e.g. service  or  =com.acme.web', value: gm.pkgf });
    pkgInput.addEventListener('change', () => upd({ pkg: pkgInput.value.trim() }));
    const ck = (label, key, fn) => h('label', { class: 'ck' }, h('input', {
      type: 'checkbox', checked: !!prefs[key], onchange: (e) => { prefs[key] = e.target.checked; savePrefs(); graphCache = null; fn ? fn() : route(); },
    }), label);

    add(side, 
      h('div', { class: 'grp' }, h('label', { class: 'h' }, 'Show'), h('div', { class: 'seg' },
        segBtn('Classes', gm.level === 'class', () => { prefs.level = 'class'; savePrefs(); upd({ level: 'class' }); }),
        segBtn('Packages', gm.level === 'package', () => { prefs.level = 'package'; savePrefs(); upd({ level: 'package', focus: null }); }))),
      h('div', { class: 'grp', style: { position: 'relative' } }, h('label', { class: 'h' }, 'Focus on a class'), focusInput, focusDrop,
        gm.focus ? h('div', { class: 'grp' },
          h('div', { class: 'seg' }, [1, 2, 3].map(d => segBtn(d + (d === 1 ? ' hop' : ' hops'), gm.depth === d, () => { prefs.graphDepth = d; savePrefs(); upd({ depth: d }); }))),
          h('div', { class: 'seg' }, [['both', 'Both'], ['out', 'Depends on'], ['in', 'Used by']].map(([k, l]) => segBtn(l, gm.dir === k, () => { prefs.graphDir = k; savePrefs(); upd({ dir: k }); }))),
          h('button', { onclick: () => upd({ focus: null }) }, 'Clear focus')) : null),
      h('div', { class: 'grp' }, h('label', { class: 'h' }, 'Package filter'), pkgInput),
      h('div', { class: 'grp' }, h('label', { class: 'h' }, 'Relationships'),
        EDGE_KINDS.map(k => h('label', { class: 'ck' }, h('input', {
          type: 'checkbox', checked: !!prefs.edgeKinds[k], onchange: (e) => { prefs.edgeKinds[k] = e.target.checked; savePrefs(); graphCache = null; route(); },
        }), h('span', { class: 'ln', style: { borderTop: '2px ' + (k === 'implements' ? 'dashed' : k === 'uses' ? 'dotted' : 'solid') + ' var(--e-' + k + ')', width: '18px', display: 'inline-block' } }), k === 'has' ? 'has (fields)' : k))),
      h('div', { class: 'grp' }, h('label', { class: 'h' }, 'Options'),
        ck('Hide test classes', 'hideTests'),
        ck('Hide unconnected classes', 'hideIsolated'),
        gm.level === 'class' ? ck('Show library types', 'showExt') : null),
      h('div', { class: 'grp' }, h('label', { class: 'h' }, 'Roles'), roleLegend()));

    if (!gm.nodes.length) {
      add(canvas, h('div', { class: 'empty' }, 'Nothing to show with these filters.'));
      add(panel, h('div', { class: 'muted' }, 'Try clearing the package filter or turning on more relationship kinds.'));
      return;
    }

    const { nodes, edges, byId } = graphPreview(gm);
    // sizes
    for (const nd of nodes) {
      const w1 = textW(nd.label, 12, 600);
      const w2 = nd.sub ? textW(nd.sub, 10) : 0;
      nd.w = Math.max(w1, w2) + 26;
      nd.h = nd.sub ? 38 : 28;
      if (nd.pkg) { nd.sub = plural(nd.count, 'class'); nd.h = 38; nd.w = Math.max(nd.w, textW(nd.sub, 10) + 26); }
    }
    const sig = JSON.stringify([gm.level, nodes.map(n => [n.id, n.w, n.h]), edges.map(e => [e.s, e.t])]);
    if (graphCache && graphCache.sig === sig) {
      const pos = graphCache.pos;
      nodes.forEach(n => { const p = pos.get(n.id); n.x = p.x; n.y = p.y; });
    } else {
      layoutGraph(nodes, edges);
      graphCache = { sig, pos: new Map(nodes.map(n => [n.id, { x: n.x, y: n.y }])) };
    }
    const svg = sv('svg', { class: 'pz cg' });
    arrowDefs(svg, EDGE_KINDS.map(k => ['ar-' + k, 'var(--e-' + k + ')']).concat([['ar-ext', 'var(--r-lib)']]));
    const g = sv('g');
    svg.append(g);
    const ge = sv('g'), gn = sv('g');
    g.append(ge, gn);
    add(canvas, svg);

    const incident = new Map();
    const allNodes = new Map(gm.nodes.map(n => [n.id, n]));
    const outgoing = new Map(), incoming = new Map();
    for (const e of gm.edges) {
      push(outgoing, e.s, e);
      push(incoming, e.t, e);
    }
    function edgePath(e) {
      const a = byId.get(e.s), b = byId.get(e.t);
      let [x1, y1] = clipToBox(b.x, b.y, a.x, a.y, a.w, a.h);
      let [x2, y2] = clipToBox(a.x, a.y, b.x, b.y, b.w, b.h);
      if (e.bi) {
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, dx = x2 - x1, dy = y2 - y1, d = Math.sqrt(dx * dx + dy * dy) || 1;
        const off = 18;
        return 'M' + x1 + ',' + y1 + ' Q' + (mx - dy / d * off) + ',' + (my + dx / d * off) + ' ' + x2 + ',' + y2;
      }
      return 'M' + x1 + ',' + y1 + ' L' + x2 + ',' + y2;
    }
    for (const e of edges) {
      const k = e.ext ? 'ext' : e.kind;
      const p = sv('path', { class: 'edge k-' + k, d: edgePath(e), 'marker-end': 'url(#ar-' + k + ')', 'stroke-width': Math.min(4, 1.2 + Math.log2(e.n) * 0.45) });
      p.addEventListener('mousemove', (ev) => {
        const a = byId.get(e.s), b = byId.get(e.t);
        showTip(ev, '<b>' + esc(a.label) + '</b> → <b>' + esc(b.label) + '</b><br>' +
          Object.entries(e.kinds).map(([kk, n]) => esc(EDGE_DESC[kk] || kk) + (n > 1 ? ' <span style="opacity:.7">×' + n + '</span>' : '')).join('<br>'));
      });
      p.addEventListener('mouseleave', hideTip);
      ge.append(p);
      push(incident, e.s, [e, p]);
      push(incident, e.t, [e, p]);
    }
    const nodeEls = new Map();
    let selected = null;
    for (const nd of nodes) {
      const gg = sv('g', { class: 'node ' + roleClass(nd.role) + (nd.ext ? ' ext' : '') + (nd.pkg ? ' pkg' : '') + (nd.focus ? ' focus' : ''), transform: 'translate(' + nd.x + ',' + nd.y + ')' });
      gg.append(sv('rect', { x: -nd.w / 2, y: -nd.h / 2, width: nd.w, height: nd.h, rx: 6 }));
      if (!nd.ext) gg.append(sv('rect', { class: 'bar', x: -nd.w / 2, y: -nd.h / 2 + 4, width: 3.5, height: nd.h - 8, rx: 1.5 }));
      if (nd.sub) {
        gg.append(sv('text', { class: 'sub', x: 0, y: -4, 'text-anchor': 'middle' }, nd.sub));
        gg.append(sv('text', { x: 0, y: 11, 'text-anchor': 'middle' }, nd.label));
      } else {
        gg.append(sv('text', { x: 0, y: 4, 'text-anchor': 'middle' }, nd.label));
      }
      gn.append(gg);
      nodeEls.set(nd.id, gg);
      const links = incident.get(nd.id) || [];
      const highlighted = new Set([gg]);
      gg.addEventListener('mouseenter', () => {
        svg.classList.add('hovering');
        for (const [e, p] of links) {
          highlighted.add(p);
          highlighted.add(nodeEls.get(e.s));
          highlighted.add(nodeEls.get(e.t));
        }
        for (const el of highlighted) el.classList.add('hl');
      });
      gg.addEventListener('mouseleave', () => {
        svg.classList.remove('hovering');
        for (const el of highlighted) el.classList.remove('hl');
        highlighted.clear();
        highlighted.add(gg);
      });
      // drag + click
      let dragging = null;
      gg.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        const p = pz.toLocal(e.clientX, e.clientY);
        dragging = { dx: p.x - nd.x, dy: p.y - nd.y, moved: false, sx: e.clientX, sy: e.clientY };
        gg.setPointerCapture(e.pointerId);
      });
      gg.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        if (Math.abs(e.clientX - dragging.sx) + Math.abs(e.clientY - dragging.sy) > 3) dragging.moved = true;
        if (!dragging.moved) return;
        const p = pz.toLocal(e.clientX, e.clientY);
        nd.x = p.x - dragging.dx; nd.y = p.y - dragging.dy;
        gg.setAttribute('transform', 'translate(' + nd.x + ',' + nd.y + ')');
        graphCache.pos.set(nd.id, { x: nd.x, y: nd.y });
        for (const [ed, path] of links) path.setAttribute('d', edgePath(ed));
      });
      gg.addEventListener('pointerup', () => {
        if (dragging && !dragging.moved) select(nd);
        dragging = null;
      });
      gg.addEventListener('dblclick', () => {
        if (nd.pkg) upd({ level: 'class', pkg: '=' + nd.full, focus: null });
        else if (!nd.ext) upd({ focus: nd.id, level: 'class' });
      });
    }

    const limited = nodes.length < gm.nodes.length || edges.length < gm.edges.length;
    const nodeLabel = gm.level === 'package' ? 'package' : 'node';
    const summary = limited
      ? 'Showing ' + nodes.length + ' of ' + plural(gm.nodes.length, nodeLabel) + ' and ' +
        edges.length + ' of ' + plural(gm.edges.length, 'relationship') + '.'
      : plural(nodes.length, nodeLabel) + ', ' + plural(edges.length, 'relationship') + '.';

    function select(nd) {
      if (selected !== null) {
        nodeEls.get(selected).classList.remove('sel');
        for (const [, path] of incident.get(selected) || []) path.classList.remove('sel');
      }
      selected = nd ? nd.id : null;
      svg.classList.toggle('has-selection', !!nd);
      if (nd) {
        nodeEls.get(nd.id).classList.add('sel');
        for (const [, path] of incident.get(nd.id) || []) path.classList.add('sel');
      }
      renderPanel(nd);
    }
    function renderPanel(nd) {
      panel.innerHTML = '';
      if (!nd) {
        add(panel, h('h4', null, 'Dependency graph'),
          h('p', { class: 'muted' }, summary),
          h('p', { class: 'small', style: { color: 'var(--text-2)', lineHeight: 1.6 } },
            'Click a box to see its relationships. Double-click to ', gm.level === 'package' ? 'open the package' : 'focus on it', '. Drag boxes to rearrange, drag the background to pan, scroll to zoom, or use Fit to screen for the full graph. Hover an arrow to see why two classes are connected.'),
          h('h4', { style: { marginTop: '16px' } }, 'Arrows'), edgeLegend());
        return;
      }
      if (nd.pkg) {
        const cs = (IX.pkgs.get(nd.full) || []).filter(c => c.kind !== 'enumconst' && !(prefs.hideTests && isTestCls(c)));
        add(panel, h('div', { class: 'sub' }, 'package'), h('h2', null, nd.full),
          h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => upd({ level: 'class', pkg: '=' + nd.full, focus: null }) }, 'Show its classes')),
          depGroups(nd.id),
          h('h4', { style: { marginTop: '14px' } }, plural(cs.length, 'class')),
          graphList(cs, c => h('li', null, h('span', { class: 'dot ' + roleClass(c.role) }), h('a', { href: href('classes', { c: c.id }) }, c.name))));
        return;
      }
      if (nd.ext) {
        add(panel, h('div', { class: 'sub' }, 'library type'), h('h2', null, nd.label), depGroups(nd.id));
        return;
      }
      const c = nd.cls;
      const methods = c.methods.map(meth).filter(m => m && m.kind !== 'init' && !m.synthetic && !isAccessor(m));
      add(panel, 
        h('div', { class: 'sub' }, c.pkg), h('h2', null, c.name),
        h('div', { class: 'chips', style: { display: 'flex', gap: '6px', flexWrap: 'wrap', margin: '6px 0' } },
          h('span', { class: 'badge role ' + roleClass(c.role) }, c.role), c.kind !== 'class' ? h('span', { class: 'badge' }, c.kind) : null),
        h('div', { class: 'actions' },
          h('button', { class: 'primary', onclick: () => go('classes', { c: c.id }) }, 'Open class'),
          gm.focus === c.id ? null : h('button', { onclick: () => upd({ focus: c.id, level: 'class' }) }, 'Focus here'),
          h('button', { onclick: () => openClassSource(c) }, 'Source')),
        depGroups(nd.id),
        methods.length ? h('div', { class: 'dep-group' }, h('h4', null, 'Trace a method'),
          h('ul', null, methods.slice(0, 40).map(m => h('li', null, h('a', { class: 'mono small', href: href('flow', { m: m.id, tab: 'seq' }) }, mLabel(m, true)), m.entry ? entryBadge(m.entry) : null)))) : null);
    }
    function depGroups(id) {
      const outs = outgoing.get(id) || [], ins = incoming.get(id) || [];
      const list = (arr, other) => {
        arr.sort((a, b) => b.n - a.n);
        return graphList(arr, e => {
          const o = allNodes.get(e[other]);
          const open = () => {
            if (byId.has(o.id)) {
              select(o);
              pz.center(o.x, o.y);
            } else if (o.pkg) upd({ level: 'class', pkg: '=' + o.full, focus: null });
            else upd({ focus: o.id, level: 'class' });
          };
          return h('li', null, h('span', { class: 'dot ' + roleClass(o.role) }),
            o.ext && !byId.has(o.id) ? h('span', null, o.label) : h('a', { onclick: open }, o.label),
            h('span', { class: 'n' }, Object.keys(e.kinds).join(', ')));
        });
      };
      return h('div', null,
        outs.length ? h('div', { class: 'dep-group' }, h('h4', null, 'Depends on (' + outs.length + ')'), list(outs, 't')) : null,
        ins.length ? h('div', { class: 'dep-group' }, h('h4', null, 'Used by (' + ins.length + ')'), list(ins, 's')) : null,
        !outs.length && !ins.length ? h('p', { class: 'muted' }, 'No relationships with the current filters.') : null);
    }

    const pz = panZoom(svg, g, { onBackgroundClick: () => select(null) });
    const fit = () => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of nodes) { x0 = Math.min(x0, n.x - n.w / 2); x1 = Math.max(x1, n.x + n.w / 2); y0 = Math.min(y0, n.y - n.h / 2); y1 = Math.max(y1, n.y + n.h / 2); }
      pz.fit({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
      return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
    };
    add(canvas, zoomButtons(pz, fit));
    const notices = h('div', { class: 'overlay' });
    if (limited) add(notices, h('div', { class: 'notice' }, summary, ' ',
      'Open a package or focus on a class to see all relationships in that view.'));
    if (gm.focus) add(notices, h('div', { class: 'notice' }, 'Focused on ', h('b', null, cls(gm.focus).name)));
    add(canvas, notices);
    requestAnimationFrame(() => {
      const center = fit();
      const focused = byId.get(gm.focus);
      if (pz.k < 1) {
        // Start at label size and leave the full overview available via Fit.
        const anchor = focused || nodes.reduce((nearest, node) => {
          const distance = n => (n.x - center.x) ** 2 + (n.y - center.y) ** 2;
          return distance(node) < distance(nearest) ? node : nearest;
        });
        pz.zoom(1 / pz.k);
        pz.center(anchor.x, anchor.y);
      }
      if (focused) select(focused); else renderPanel(null);
    });
  }
  function graphList(items, renderItem) {
    const list = h('ul');
    const more = h('button', { type: 'button' }, 'Show more');
    let shown = 0;
    const appendPage = () => {
      const end = Math.min(shown + 30, items.length);
      add(list, items.slice(shown, end).map(renderItem));
      shown = end;
      more.hidden = shown === items.length;
    };
    more.onclick = appendPage;
    appendPage();
    return h('div', null, list, more);
  }

  function roleLegend() {
    const roles = new Map();
    for (const c of M.classes) if (c.kind !== 'enumconst' && !(prefs.hideTests && isTestCls(c))) roles.set(c.role, (roles.get(c.role) || 0) + 1);
    return h('div', { class: 'legend' }, [...roles.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) =>
      h('div', { class: 'li ' + roleClass(r) }, h('span', { class: 'sw', style: { background: 'var(--rc)' } }), r, h('span', { class: 'muted', style: { marginLeft: 'auto' } }, n))));
  }
  function edgeLegend() {
    return h('div', { class: 'legend' }, EDGE_KINDS.map(k => h('div', { class: 'li' },
      h('span', { class: 'ln', style: { borderTop: '2px ' + (k === 'implements' ? 'dashed' : k === 'uses' ? 'dotted' : 'solid') + ' var(--e-' + k + ')' } }),
      h('b', null, k), h('span', { class: 'muted' }, ' ' + EDGE_DESC[k]))));
  }

  // ------------------------------------------------------------------ flow view
  function renderFlow(q) {
    const mid = q.m && meth(q.m) ? q.m : null;
    const tab = q.tab || 'tree';
    const depth = +(q.d || prefs.flowDepth || 4);
    const view = h('div', { class: 'view' });
    const side = h('div', { class: 'side' });
    const main = h('div', { class: 'flow-main' });
    view.append(side, main);
    add(app, view);

    const selectedClass = q.c ? cls(q.c) : mid ? mcls(meth(mid)) : null;
    const input = h('input', { id: 'flow-search', type: 'search' });
    const modes = [['class', 'Classes'], ['method', 'Methods'], ['all', 'All']];
    const scope = h('select', { 'aria-label': 'Search scope' }, modes.map(([value, label]) =>
      h('option', { value, selected: prefs.flowSearch === value }, label)));
    const list = h('div', { class: 'pick-list' });
    const heading = label => h('div', { class: 'pick-heading' }, label);
    const className = c => c.pkg ? c.pkg + '.' + c.name : c.name;
    const pickMethod = (m, inClass) => h('a', {
      class: 'pick' + (m.id === mid ? ' cur' : ''),
      href: href('flow', { m: m.id, tab, d: q.d }),
      title: inClass ? mFullSig(m) : null,
      'aria-current': m.id === mid ? 'true' : null,
    }, h('span', { class: 'a' }, h('span', { class: 'dot ' + roleClass(mcls(m).role) }), ' ', mLabel(m, inClass)),
    h('span', { class: 'b' }, m.entry ? m.entry.label : inClass ? null : mcls(m).pkg));
    const fill = () => {
      const query = input.value.trim().toLowerCase();
      list.replaceChildren();
      if (query) {
        const matches = [];
        for (const item of IX.search) {
          if (scope.value !== 'all' && scope.value !== item.type) continue;
          const c = item.type === 'class' ? cls(item.id) : mcls(meth(item.id));
          if (prefs.hideTests && isTestCls(c)) continue;
          const full = item.type === 'class' ? className(c) : (c.pkg ? c.pkg + '.' : '') + item.text;
          const label = full.toLowerCase();
          if (!item.low.includes(query) && !label.includes(query)) continue;
          const rank = item.low === query ? 0 : item.low.startsWith(query) ? 1 : item.low.includes(query) ? 2 : 3;
          matches.push({ item, c, rank });
        }
        matches.sort((a, b) => a.rank - b.rank || a.item.text.localeCompare(b.item.text) || a.c.pkg.localeCompare(b.c.pkg));
        for (const type of ['class', 'method']) {
          const group = matches.slice(0, 150).filter(match => match.item.type === type);
          if (group.length && scope.value === 'all') add(list, heading(type === 'class' ? 'Classes' : 'Methods'));
          for (const { item, c } of group) {
            if (type === 'method') add(list, pickMethod(meth(item.id), false));
            else add(list, h('a', { class: 'pick', href: href('flow', { c: c.id, tab, d: q.d }) },
              h('span', { class: 'a' }, h('span', { class: 'dot ' + roleClass(c.role) }), ' ', c.name),
              h('span', { class: 'b' }, c.pkg || '(default package)')));
          }
        }
        if (!matches.length) add(list, heading('No matching results'));
        if (matches.length > 150) add(list, heading('Refine your search to see more results'));
      } else if (selectedClass) {
        const methods = selectedClass.methods.map(meth).filter(m => m && m.kind !== 'init' && !m.synthetic);
        add(list, heading(className(selectedClass)));
        if (methods.length) add(list, methods.map(m => pickMethod(m, true)));
        else add(list, heading('No traceable methods'));
      } else {
        const entries = M.methods.filter(m => m.entry && !(prefs.hideTests && m.entry.type === 'test'));
        if (entries.length) add(list, heading('Entry points'), entries.slice(0, 300).map(m => pickMethod(m, false)));
      }
    };
    const updateSearch = () => {
      input.placeholder = scope.value === 'all' ? 'Search classes or methods…' :
        scope.value === 'method' ? 'Search methods…' : 'Search classes…';
      fill();
    };
    input.addEventListener('input', fill);
    scope.addEventListener('change', () => {
      prefs.flowSearch = scope.value;
      savePrefs();
      updateSearch();
    });
    add(side, h('div', { class: 'grp' }, h('label', { class: 'h', for: 'flow-search' }, 'Find a starting point'),
      h('div', { class: 'flow-search' }, input, scope)), list);
    updateSearch();

    if (!mid) {
      add(main, h('div', { class: 'empty', style: { marginTop: '60px', lineHeight: 1.7 } },
        h('h3', { style: { color: 'var(--text)' } }, 'Trace a call flow'),
        selectedClass ? 'Pick a method on the left to trace it.' : 'Search for a class or method, or pick an entry point.', h('br'),
        'You\'ll get its call tree, a sequence diagram, a call graph, and everything that calls it.'));
      return;
    }
    const m = meth(mid);
    const c = mcls(m);
    const optCk = (label, key, title) => h('label', { title: title || '' }, h('input', {
      type: 'checkbox', checked: !!prefs[key], onchange: (e) => { prefs[key] = e.target.checked; savePrefs(); route(); },
    }), label);
    const tabs = [['tree', 'Call tree'], ['seq', 'Sequence'], ['graph', 'Call graph'], ['callers', 'Callers']];
    add(main, h('div', { class: 'flow-head' },
      h('div', { class: 'flow-title' },
        h('span', { class: 't' }, h('span', { class: 'dot ' + roleClass(c.role) }), ' ', mLabel(m)),
        h('span', { class: 's' },
          h('a', { href: href('classes', { c: c.id }) }, c.pkg ? c.pkg + '.' + c.name : c.name), ' · ',
          h('a', { onclick: () => openMethodSource(m) }, c.file.split('/').pop() + ':' + m.line),
          m.entry ? [' · ', entryBadge(m.entry)] : null,
          m.overrides ? [' · overrides ', h('a', { href: href('flow', { m: m.overrides, tab }) }, mLabel(meth(m.overrides)))] : null)),
      h('div', { class: 'seg' }, tabs.map(([k, l]) => h('button', { class: tab === k ? 'on' : '', onclick: () => go('flow', { m: mid, tab: k, d: q.d }) }, l))),
      h('div', { class: 'flow-tools' },
        tab !== 'tree' && tab !== 'callers' ? h('label', null, 'Depth', h('select', {
          onchange: (e) => { prefs.flowDepth = +e.target.value; savePrefs(); go('flow', { m: mid, tab, d: e.target.value }); },
        }, [1, 2, 3, 4, 5, 6, 8, 10].map(d => h('option', { value: d, selected: d === depth }, d)))) : null,
        optCk('Library calls', 'showLib', 'Show calls into the JDK and third-party libraries'),
        optCk('Getters/setters', 'accessors', 'Show trivial accessors and builder calls'),
        optCk('Implementations', 'impls', 'Follow interface / abstract calls into their implementations'),
        optCk('Guesses', 'showGuess', 'Include calls whose receiver type was guessed from a unique method name'),
        tab === 'seq' ? optCk('Collapse repeats', 'collapseRepeats', 'Expand each method only the first time it appears') : null,
        optCk('Hide tests', 'hideTests'))));
    const body = h('div', { class: 'flow-body' });
    add(main, body);
    if (tab === 'tree') renderTreeTab(body, mid, 'out');
    else if (tab === 'callers') renderTreeTab(body, mid, 'in');
    else if (tab === 'seq') renderSeqTab(body, mid, depth);
    else renderCallGraphTab(body, mid, depth);
  }

  // ---- call tree / callers tree
  function renderTreeTab(body, mid, dir) {
    const scroll = h('div', { class: 'scroll' });
    add(body, scroll);
    const tree = h('div', { class: 'tree' });
    const bar = h('div', { style: { display: 'flex', gap: '8px', padding: '10px 14px 0', alignItems: 'center' } },
      h('button', { onclick: () => expandAll(tree, 5) }, 'Expand all'),
      h('button', { onclick: () => collapseAll(tree) }, 'Collapse all'),
      h('span', { class: 'muted small' }, dir === 'out'
        ? 'Everything this method calls, in source order. Click a row to expand, a name to re-center on it, a line number to see the call.'
        : 'Everything that calls this method, walking back toward the entry points. Calls made through an interface the method implements are included.'));
    add(scroll, bar, tree);
    const root = { t: mid, count: 1, lines: [], root: true };
    add(tree, treeNode(root, 0, new Set(), dir, dir === 'out' ? 2 : 3));
    if (dir === 'in' && !inChildren(mid).length) add(tree, h('p', { class: 'muted', style: { marginLeft: '24px' } }, 'No callers found in this project. It may be an entry point, called by a framework, or called reflectively.'));
  }
  function treeNode(node, depth, stack, dir, autoDepth) {
    const wrap = h('div', { class: 'tn' });
    const kids = h('div', { class: 'kids', hidden: true });
    const m = node.t ? meth(node.t) : null;
    const rec = !!(node.t && stack.has(node.t));
    const childStack = new Set(stack);
    if (node.t) childStack.add(node.t);
    let kidList = null;
    const getKids = () => {
      if (kidList) return kidList;
      if (!m || rec) return (kidList = []);
      if (dir === 'out') {
        const impl = dispatchTargets(node.t).map(id => ({ t: id, impl: true, count: 1, lines: [] }));
        kidList = impl.concat(hasBody(m) ? outChildren(node.t) : []);
      } else kidList = inChildren(node.t);
      return kidList;
    };
    let built = false, open = false;
    const toggle = (want) => {
      open = want == null ? !open : want;
      if (open && !built) {
        built = true;
        for (const k of getKids()) kids.append(treeNode(k, depth + 1, childStack, dir, autoDepth));
      }
      kids.hidden = !open;
      wrap.classList.toggle('open', open);
    };
    wrap._toggle = toggle;
    wrap._depth = depth;
    const row = h('div', { class: 'row' + (node.root ? ' root' : '') }, h('span', { class: 'caret', onclick: (e) => { e.stopPropagation(); toggle(); } }));
    add(row, ...treeLabel(node, m, dir, rec));
    const sites = (node.sites || []).filter(call => call.args?.length);
    const details = (sites.length || m?.values?.length) ? h('div', { class: 'flow-values', hidden: true }) : null;
    if (details) {
      const valuesButton = h('button', {
        type: 'button', class: 'flow-values-toggle', 'aria-expanded': 'false',
        onclick: () => {
          details.hidden = !details.hidden;
          valuesButton.setAttribute('aria-expanded', String(!details.hidden));
          if (!details.hidden && !details.hasChildNodes()) fillFlowValues(details, node, sites, m, dir);
        },
      }, 'Values');
      row.append(valuesButton);
    }
    row.addEventListener('click', (e) => { if (!e.target.closest('a, button')) toggle(); });
    add(wrap, row, details, kids);
    if (getKids().length) {
      wrap.classList.add('has');
      if (depth < autoDepth && getKids().length < 60) toggle(true);
    }
    return wrap;
  }
  function fillFlowValues(panel, node, sites, m, dir) {
    const source = (method, line) => STATIC && !M.sources
      ? h('span', { class: 'muted small' }, 'Line ' + line)
      : h('button', { type: 'button', class: 'flow-value-line',
        onclick: () => openSource(mcls(method).file, line, method.line, method.end) }, 'Line ' + line);
    const code = value => h('code', null, value);
    const argumentsList = (args, params = []) => h('ol', null, args.map((arg, i) => h('li', null,
      params[i] ? [' ', h('span', { class: 'muted' }, params[i].type + ' ' + params[i].name), ' = '] : null, code(arg))));
    if (sites.length) {
      const target = dir === 'in' ? meth(node.call.t) : m;
      const constructorFields = target?.constructorFields || [];
      const fieldList = site => {
        if (!constructorFields.length || site.args.length !== target.params.length) return null;
        const overloads = mcls(target).methods.map(meth).filter(other =>
          other?.kind === 'ctor' && other.params.length === site.args.length);
        if (overloads.length !== 1) return null;
        return h('div', { class: 'constructor-fields' },
          h('h5', null, 'Fields set by this constructor'),
          h('ul', { class: 'flow-value-list' }, constructorFields.map(({ field, parameter, line }) =>
            h('li', null, code(field), ' = ', code(site.args[parameter]), ' ', source(target, line)))));
      };
      add(panel, h('h4', null, dir === 'in' ? 'Arguments passed by this caller' : 'Arguments at call sites'),
        h('ul', { class: 'flow-value-list' }, sites.map(site => h('li', null,
          source(meth(site.f), site.l), argumentsList(site.args, target?.params), fieldList(site)))));
    }
    if (m?.values?.length) {
      const labels = { assignment: 'Assignment', return: 'Return', object: 'New object', map: 'Map entry',
        builder: 'Builder call', build: 'Build result', setter: 'Setter call' };
      add(panel, h('h4', null, 'Inside ' + mLabel(m)),
        h('ul', { class: 'flow-value-list' }, m.values.map(value => h('li', null,
          h('div', { class: 'flow-value-header' }, h('span', { class: 'badge' }, labels[value.kind]), source(m, value.line)),
          value.kind === 'map' ? [code(value.label), h('dl', null,
            h('dt', null, 'Key'), h('dd', null, code(value.key)),
            h('dt', null, 'Value'), h('dd', null, code(value.value)))] :
          value.kind === 'assignment' ? code(value.label + ' ' + value.op + ' ' + value.value) :
          value.kind === 'return' ? code(value.value) :
          code(value.label + '(' + value.args.join(', ') + ')' + (value.type ? ' → ' + value.type : ''))))));
    }
    panel.prepend(h('p', { class: 'muted small' }, 'Expressions from source. Branches, loops, and runtime inputs can change the values.'));
  }
  function treeLabel(node, m, dir, rec) {
    const bits = [];
    const call = node.call;
    if (m) {
      const c = mcls(m);
      bits.push(h('span', { class: 'dot ' + roleClass(c.role), title: c.role }));
      const lbl = h('a', { class: 'lbl', href: href('flow', { m: m.id, tab: dir === 'in' ? 'callers' : 'tree' }), title: mFullSig(m) });
      if (m.kind === 'ctor') lbl.append(h('b', null, 'new ' + c.name), h('span', { class: 'pa' }, paramsStr(m)));
      else lbl.append(h('span', { class: 'cn' }, c.name + '.'), h('b', null, mName(m)), h('span', { class: 'pa' }, paramsStr(m)));
      bits.push(lbl);
      if (node.impl) bits.push(h('span', { class: 'badge', title: 'Implementation of the interface / abstract method above' }, '⇢ implementation'));
      if (node.via) bits.push(h('span', { class: 'badge', title: 'Called through ' + mFullSig(node.via) }, 'via ' + mcls(node.via).simple + '.' + node.via.name));
      if (m.entry) bits.push(entryBadge(m.entry));
      if (m.abstract && dir === 'out') {
        const n = dispatchTargets(m.id).length;
        bits.push(h('span', { class: 'badge' }, n ? 'abstract · ' + plural(n, 'implementation') : 'abstract · no implementation found'));
      }
      if (m.synthetic) bits.push(h('span', { class: 'badge lib' }, m.synthetic));
      if (rec) bits.push(h('span', { class: 'badge warn', title: 'Already on this path' }, '↺ recursive'));
    } else if (call) {
      const isProj = !!call.c;
      bits.push(h('span', { class: 'dot ' + (isProj ? roleClass(cls(call.c).role) : 'role-lib') }));
      if (isProj) bits.push(h('a', { class: 'lbl', href: href('classes', { c: call.c }) }, call.x));
      else bits.push(h('span', { class: 'lbl lib' }, call.x));
      bits.push(h('span', { class: 'badge lib' }, isProj ? 'inherited / generated' : 'library'));
    }
    if (call && call.g) bits.push(h('span', { class: 'badge warn', title: 'Receiver type unknown; matched by unique method name' }, 'guess'));
    if (node.count > 1) bits.push(h('span', { class: 'badge' }, '×' + node.count));
    if (node.lines && node.lines.length && call) {
      const host = meth(call.f);
      if (host) {
        bits.push(h('span', { class: 'sp' }));
        bits.push(h('a', {
          class: 'ln', title: 'Show the call in ' + mcls(host).file,
          onclick: (e) => { e.stopPropagation(); openSource(mcls(host).file, node.lines[0], host.line, host.end); },
        }, (dir === 'in' ? mcls(host).file.split('/').pop() + ':' : 'line ') + node.lines[0]));
      }
    } else if (node.root && m) {
      bits.push(h('span', { class: 'sp' }));
      bits.push(h('a', { class: 'ln', onclick: (e) => { e.stopPropagation(); openMethodSource(m); } }, 'source'));
    }
    return bits;
  }
  function expandAll(tree, maxDepth) {
    let budget = 2500, changed = true;
    while (changed && budget > 0) {
      changed = false;
      for (const el of tree.querySelectorAll('.tn.has:not(.open)')) {
        if (el._depth < maxDepth) { el._toggle(true); changed = true; budget -= 10; }
      }
    }
  }
  function collapseAll(tree) {
    for (const el of tree.querySelectorAll('.tn.open')) if (el._depth > 0) el._toggle(false);
  }

  // ---- sequence diagram
  function buildSeq(rootId, maxDepth) {
    const parts = [], pidx = new Map();
    const part = (key, label, role, ext, clsId) => {
      if (!pidx.has(key)) { pidx.set(key, parts.length); parts.push({ key, label, role, ext, clsId }); }
      return pidx.get(key);
    };
    const clsPart = (cid) => { const c = cls(cid); return part(cid, c.name, c.role, false, cid); };
    const msgs = [];
    const LIMIT = 600;
    let truncated = false;
    const expanded = new Set([rootId]);
    const root = meth(rootId);
    const rp = clsPart(root.cls);
    msgs.push({ from: -1, to: rp, label: mLabel(root, true), mid: rootId, depth: 0, kind: 'root', start: 0 });
    const stack = new Set([rootId]);
    const visit = (mid, depth, from) => {
      const m = meth(mid);
      if (!hasBody(m)) return;
      for (const n of outSequence(mid)) {
        if (msgs.length >= LIMIT) { truncated = true; return; }
        let target = n.t, note = null, to;
        if (target) {
          const tm = meth(target);
          const impls = dispatchTargets(target);
          if (impls.length === 1 && !hasBody(tm)) { note = 'via ' + mcls(tm).simple; target = impls[0]; }
          else if (impls.length > 1) note = plural(impls.length, 'implementation');
          to = clsPart(meth(target).cls);
        } else if (n.call.c) to = clsPart(n.call.c);
        else { const o = libOwner(n.call.x); to = part('x:' + o, o, 'lib', true); }
        const label = target ? mLabel(meth(target), true) : (n.call.c ? libMethod(n.call.x) : libMethod(n.call.x));
        const msg = { from, to, label, mid: target, depth, kind: n.call.k, lib: !target && !n.call.c, guess: !!n.call.g, note, line: n.call.l, caller: mid, count: n.count };
        msgs.push(msg);
        msg.start = msgs.length - 1;
        if (target) {
          const tm = meth(target);
          if (stack.has(target)) msg.note = (msg.note ? msg.note + ' · ' : '') + '↺ recursive';
          else if (!hasBody(tm) || !(IX.out.get(target) || []).length) { /* leaf */ }
          else if (depth >= maxDepth) msg.more = true;
          else if (prefs.collapseRepeats && expanded.has(target)) msg.repeat = true;
          else {
            expanded.add(target); stack.add(target);
            visit(target, depth + 1, to);
            stack.delete(target);
          }
        }
        msg.end = msgs.length - 1;
      }
    };
    visit(rootId, 1, rp);
    msgs[0].end = msgs.length - 1;
    return { parts, msgs, truncated };
  }
  function renderSeqTab(body, mid, depth) {
    const data = buildSeq(mid, depth);
    const { parts, msgs } = data;
    const scroll = h('div', { class: 'scroll seq-scroll' });
    add(body, scroll);
    const LEFT = 40, ROW = 30, HEAD = 52;
    const colW = parts.map(p => Math.max(130, textW(p.label, 12, 600) + 34));
    // gaps between participant centers must fit the message labels
    const gap = parts.map((p, i) => i === 0 ? 0 : (colW[i - 1] + colW[i]) / 2);
    for (const msg of msgs) {
      if (msg.from < 0 || msg.from === msg.to) continue;
      const a = Math.min(msg.from, msg.to), b = Math.max(msg.from, msg.to);
      const need = textW(msg.label + (msg.count > 1 ? ' ×' + msg.count : ''), 11.5, 400, true) + 40;
      let have = 0;
      for (let i = a + 1; i <= b; i++) have += gap[i];
      if (have < need) gap[b] += need - have;
    }
    const xs = [];
    let x = LEFT + colW[0] / 2 + 40;
    parts.forEach((p, i) => { x += i === 0 ? 0 : gap[i]; xs.push(x); });
    let maxSelf = 0;
    msgs.forEach(msg => { if (msg.from === msg.to) maxSelf = Math.max(maxSelf, textW(msg.label, 11.5, 400, true) + 60); });
    const W = (xs[xs.length - 1] || 0) + colW[colW.length - 1] / 2 + Math.max(60, maxSelf) + 20;
    const H = msgs.length * ROW + 50;
    const rowY = i => 24 + i * ROW;

    // header
    const head = h('div', { class: 'seq-head' });
    const hs = sv('svg', { class: 'seq', width: W, height: HEAD });
    parts.forEach((p, i) => {
      const g = sv('g', { class: 'pbox ' + roleClass(p.role) + (p.ext ? ' lib' : '') });
      g.append(sv('rect', { x: xs[i] - colW[i] / 2 + 4, y: 8, width: colW[i] - 8, height: 36, rx: 6 }));
      const kind = p.ext ? 'library' : (cls(p.clsId).kind === 'class' ? cls(p.clsId).role : cls(p.clsId).kind);
      g.append(sv('text', { class: 'k', x: xs[i], y: 22, 'text-anchor': 'middle' }, kind));
      g.append(sv('text', { x: xs[i], y: 37, 'text-anchor': 'middle' }, p.label));
      if (!p.ext) g.addEventListener('click', () => go('classes', { c: p.clsId }));
      hs.append(g);
    });
    head.append(hs);
    add(scroll, head);

    const svg = sv('svg', { class: 'seq', width: W, height: H });
    arrowDefs(svg, [['sq-ar', 'var(--text-2)'], ['sq-ar-lib', 'var(--r-lib)'], ['sq-ar-new', 'var(--e-creates)']]);
    parts.forEach((p, i) => svg.append(sv('line', { class: 'life', x1: xs[i], y1: 0, x2: xs[i], y2: H })));

    // activation bars with nesting offsets
    const bars = [];
    msgs.forEach((msg, i) => bars.push({ part: msg.to, s: i, e: msg.end != null ? msg.end : i, role: parts[msg.to].role }));
    const open = new Map();
    const level = [];
    bars.forEach((b, i) => {
      const lst = (open.get(b.part) || []).filter(o => bars[o].e >= b.s);
      level[i] = lst.length;
      lst.push(i);
      open.set(b.part, lst);
    });
    const barX = (bi) => xs[bars[bi].part] - 5 + level[bi] * 6;
    bars.forEach((b, i) => {
      svg.append(sv('rect', { class: 'act ' + roleClass(b.role), x: barX(i), y: rowY(b.s), width: 10, height: rowY(b.e) - rowY(b.s) + ROW * 0.6, rx: 2 }));
    });
    // messages
    msgs.forEach((msg, i) => {
      const y = rowY(i);
      const g = sv('g', { class: 'msg' + (msg.lib ? ' lib' : '') + (msg.kind === 'new' ? ' new' : '') + (msg.guess ? ' guess' : '') + (msg.mid ? ' go' : '') });
      g.append(sv('rect', { class: 'rowbg', x: 0, y: y - ROW / 2 - 2, width: W, height: ROW }));
      const marker = msg.lib ? 'url(#sq-ar-lib)' : msg.kind === 'new' ? 'url(#sq-ar-new)' : 'url(#sq-ar)';
      const lab = msg.label + (msg.count > 1 ? ' ×' + msg.count : '');
      let callerBar = -1;
      if (msg.from >= 0) {
        for (let j = i - 1; j >= 0; j--) if (bars[j].part === msg.from && bars[j].s <= i && bars[j].e >= i) { callerBar = j; break; }
      }
      const fromX = msg.from < 0 ? 8 : (callerBar >= 0 ? barX(callerBar) + 10 : xs[msg.from]);
      let labelEnd;
      if (msg.from === msg.to) {
        const x0 = fromX, x1 = barX(i) + 10;
        g.append(sv('path', { d: 'M' + x0 + ',' + (y - 8) + ' h26 v14 H' + (x1 + 2), 'marker-end': marker }));
        g.append(sv('text', { x: x0 + 32, y: y - 1 }, lab));
        labelEnd = x0 + 32 + textW(lab, 11.5, 400, true);
      } else {
        const toX = msg.to > msg.from ? barX(i) : barX(i) + 10;
        const x1 = msg.from < 0 ? fromX : (msg.to > msg.from ? fromX : (callerBar >= 0 ? barX(callerBar) : xs[msg.from]));
        g.append(sv('line', { x1, y1: y, x2: toX, y2: y, 'marker-end': marker }));
        const mx = Math.min(x1, toX) + 12;
        g.append(sv('text', { x: mx, y: y - 5 }, lab));
        labelEnd = mx + textW(lab, 11.5, 400, true);
      }
      if (msg.note) g.append(sv('text', { class: 'note', x: labelEnd + 8, y: msg.from === msg.to ? y - 1 : y - 5 }, msg.note));
      if (msg.more || msg.repeat) {
        const t = sv('text', { class: 'more', x: labelEnd + 8 + (msg.note ? textW(msg.note, 10.5) + 8 : 0), y: msg.from === msg.to ? y - 1 : y - 5 }, msg.more ? '▸ more' : '↻ shown above');
        g.append(t);
      }
      if (msg.mid) {
        g.addEventListener('click', () => go('flow', { m: msg.mid, tab: 'seq' }));
        g.addEventListener('mousemove', (e) => {
          const t = meth(msg.mid);
          showTip(e, '<div class="mono">' + esc(mFullSig(t)) + '</div>' +
            (msg.caller ? '<div style="opacity:.75;margin-top:3px">called at ' + esc(mcls(meth(msg.caller)).file.split('/').pop()) + ':' + msg.line + '</div>' : '') +
            '<div style="opacity:.75">click to re-center the diagram here</div>');
        });
        g.addEventListener('mouseleave', hideTip);
      }
      svg.append(g);
    });
    add(scroll, svg);
    const info = h('div', { class: 'muted small', style: { padding: '8px 14px 30px' } },
      plural(msgs.length - 1, 'call') + ' to depth ' + depth + '. ',
      data.truncated ? h('b', null, 'Truncated at ' + msgs.length + ' messages. Lower the depth or start from a deeper method. ') : null,
      '"▸ more" means the depth limit stopped there; "↻ shown above" means the method was already expanded earlier. Click any message to re-center on it.');
    add(scroll, info);
  }

  // ---- method call graph
  function buildCallGraph(rootId, maxDepth) {
    const nodes = new Map(), edges = new Map();
    const LIMIT = 260;
    let truncated = false;
    nodes.set(rootId, { id: rootId, mid: rootId, depth: 0, root: true });
    const q = [rootId];
    while (q.length) {
      const id = q.shift();
      const node = nodes.get(id);
      if (!node.mid || node.depth >= maxDepth) continue;
      const m = meth(node.mid);
      const kids = dispatchTargets(node.mid).map(t => ({ t, impl: true, count: 1 })).concat(hasBody(m) ? outChildren(node.mid) : []);
      for (const k of kids) {
        let tid, info;
        if (k.t) { tid = k.t; info = { mid: k.t }; }
        else if (k.call.c) { tid = 'c:' + k.call.c + ':' + k.call.x; info = { lib: true, label: k.call.x, cls: k.call.c }; }
        else { tid = 'x:' + k.call.x; info = { lib: true, label: k.call.x }; }
        if (!nodes.has(tid)) {
          if (nodes.size >= LIMIT) { truncated = true; continue; }
          nodes.set(tid, Object.assign({ id: tid, depth: node.depth + 1 }, info));
          if (info.mid) q.push(tid);
        }
        const ek = id + '>' + tid;
        if (!edges.has(ek)) edges.set(ek, { s: id, t: tid, impl: !!k.impl, guess: !!(k.call && k.call.g), count: k.count || 1 });
      }
    }
    return { nodes: [...nodes.values()], edges: [...edges.values()], truncated };
  }
  function renderCallGraphTab(body, mid, depth) {
    const data = buildCallGraph(mid, depth);
    const canvas = h('div', { class: 'canvas' });
    add(body, canvas);
    const layers = [];
    for (const n of data.nodes) {
      if (n.mid) {
        const m = meth(n.mid), c = mcls(m);
        n.top = m.kind === 'ctor' ? c.pkg : c.name;
        n.text = m.kind === 'ctor' ? 'new ' + c.name + paramsStr(m) : mName(m) + paramsStr(m);
        n.role = c.role;
      } else {
        n.top = n.cls ? cls(n.cls).name + (/[Bb]uilder\b|Builder\./.test(n.label) ? ' (Lombok builder)' : ' (inherited)') : 'library';
        n.text = n.label;
        n.role = n.cls ? cls(n.cls).role : 'lib';
      }
      n.w = Math.max(textW(n.text, 12, 600, true), textW(n.top, 10.5)) + 30;
      n.h = 40;
      (layers[n.depth] = layers[n.depth] || []).push(n);
    }
    // order layers by barycenter of parents
    const parents = new Map();
    for (const e of data.edges) push(parents, e.t, e.s);
    const pos = new Map();
    layers.forEach((L, li) => {
      if (li > 0) {
        L.forEach(n => {
          const ps = (parents.get(n.id) || []).filter(p => pos.has(p));
          n.bary = ps.length ? ps.reduce((a, p) => a + pos.get(p), 0) / ps.length : 0;
        });
        L.sort((a, b) => a.bary - b.bary);
      }
      L.forEach((n, i) => pos.set(n.id, i));
    });
    let x = 0;
    const GAPX = 90, GAPY = 14;
    const layerH = layers.map(L => L.reduce((a, n) => a + n.h + GAPY, -GAPY));
    const maxH = Math.max(...layerH);
    layers.forEach((L, li) => {
      const w = Math.max(...L.map(n => n.w));
      let y = (maxH - layerH[li]) / 2;
      // try to align single children with their parent
      L.forEach(n => { n.x = x; n.y = y; y += n.h + GAPY; n.lw = w; });
      x += w + GAPX;
    });
    const byId = new Map(data.nodes.map(n => [n.id, n]));
    const svg = sv('svg', { class: 'pz mg' });
    arrowDefs(svg, [['mg-ar', 'var(--text-3)'], ['mg-ar-impl', 'var(--e-implements)']]);
    const g = sv('g');
    svg.append(g);
    const ge = sv('g'), gn = sv('g');
    g.append(ge, gn);
    const edgeEls = [];
    for (const e of data.edges) {
      const a = byId.get(e.s), b = byId.get(e.t);
      let d;
      if (b.depth > a.depth) {
        const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x - 2, y2 = b.y + b.h / 2;
        const cx = (x1 + x2) / 2;
        d = 'M' + x1 + ',' + y1 + ' C' + cx + ',' + y1 + ' ' + cx + ',' + y2 + ' ' + x2 + ',' + y2;
      } else {
        const x1 = a.x + a.w / 2, y1 = a.y + a.h, x2 = b.x + b.w / 2, y2 = b.y + b.h + 2;
        const dy = 40 + Math.abs(x1 - x2) * 0.15;
        d = 'M' + x1 + ',' + y1 + ' C' + x1 + ',' + (y1 + dy) + ' ' + x2 + ',' + (y2 + dy) + ' ' + x2 + ',' + y2;
      }
      const p = sv('path', { class: 'medge' + (e.impl ? ' impl' : '') + (e.guess ? ' guess' : ''), d, 'marker-end': e.impl ? 'url(#mg-ar-impl)' : 'url(#mg-ar)' });
      ge.append(p);
      edgeEls.push([e, p]);
    }
    const nodeEls = new Map();
    for (const n of data.nodes) {
      const gg = sv('g', { class: 'mnode ' + roleClass(n.role) + (n.root ? ' root' : '') + (n.lib ? ' lib' : ''), transform: 'translate(' + n.x + ',' + n.y + ')' });
      gg.append(sv('rect', { class: 'box', width: n.w, height: n.h, rx: 6 }));
      gg.append(sv('rect', { class: 'stripe', x: 0, y: 0, width: 4, height: n.h, rx: 2 }));
      gg.append(sv('text', { class: 'c', x: 13, y: 15 }, n.top));
      gg.append(sv('text', { class: 'm', x: 13, y: 31 }, n.text));
      gn.append(gg);
      nodeEls.set(n.id, gg);
      gg.addEventListener('mouseenter', (ev) => {
        svg.classList.add('hovering');
        gg.classList.add('hl');
        for (const [e, p] of edgeEls) if (e.s === n.id || e.t === n.id) { p.classList.add('hl'); nodeEls.get(e.s).classList.add('hl'); nodeEls.get(e.t).classList.add('hl'); }
        if (n.mid) showTip(ev, '<div class="mono">' + esc(mFullSig(meth(n.mid))) + '</div>' + (n.root ? '' : '<div style="opacity:.75">click to re-center here</div>'));
      });
      gg.addEventListener('mouseleave', () => { svg.classList.remove('hovering'); for (const el of svg.querySelectorAll('.hl')) el.classList.remove('hl'); hideTip(); });
      gg.addEventListener('click', () => {
        if (n.mid && !n.root) go('flow', { m: n.mid, tab: 'graph' });
        else if (n.cls) go('classes', { c: n.cls });
      });
    }
    add(canvas, svg);
    const pz = panZoom(svg, g);
    const totalW = x - GAPX;
    const fit = () => pz.fit({ x: -10, y: -10, w: totalW + 20, h: maxH + 80 });
    add(canvas, zoomButtons(pz, fit));
    const ov = h('div', { class: 'overlay' }, h('div', { class: 'notice' },
      plural(data.nodes.length, 'method') + ', depth ' + depth + '. Dashed purple arrows lead to implementations.',
      data.truncated ? h('b', null, ' Truncated: lower the depth.') : null));
    add(canvas, ov);
    requestAnimationFrame(() => {
      fit();
      if (pz.k < 0.55) { pz.zoom(0.55 / pz.k); pz.center(totalW * 0.0 + (svg.clientWidth / 2 - 30) / pz.k, maxH / 2); }
    });
  }

  // ------------------------------------------------------------------ classes view
  function renderClasses(q) {
    const view = h('div', { class: 'view' });
    const side = h('div', { class: 'side' });
    const detail = h('div', { class: 'detail' });
    view.append(side, detail);
    add(app, view);
    const cur = q.c && cls(q.c) ? q.c : null;
    const filter = h('input', { type: 'search', placeholder: 'Filter classes…', value: q.f || '' });
    const treeBox = h('div', { class: 'pkg-tree' });
    const collapsed = new Set();
    const paint = () => {
      treeBox.innerHTML = '';
      const v = filter.value.trim().toLowerCase();
      const pkgs = [...IX.pkgs.keys()].sort();
      for (const p of pkgs) {
        const cs = IX.pkgs.get(p).filter(c => c.kind !== 'enumconst' && !(prefs.hideTests && isTestCls(c)) &&
          (!v || c.name.toLowerCase().includes(v) || p.toLowerCase().includes(v))).sort((a, b) => a.name.localeCompare(b.name));
        if (!cs.length) continue;
        const isCol = collapsed.has(p) && !v;
        const box = h('div', { class: 'pkg' },
          h('div', { class: 'pkg-h', onclick: () => { if (collapsed.has(p)) collapsed.delete(p); else collapsed.add(p); paint(); } },
            h('span', null, isCol ? '▸' : '▾'), h('span', null, p), h('span', { class: 'c' }, cs.length)));
        if (!isCol) {
          for (const c of cs) {
            add(box, h('div', { class: 'cls' + (c.id === cur ? ' cur' : ''), onclick: () => go('classes', { c: c.id, f: filter.value || null }) },
              h('span', { class: 'dot ' + roleClass(c.role) }), h('span', { class: 'nm' }, c.name),
              c.kind !== 'class' ? h('span', { class: 'muted small', style: { marginLeft: 'auto' } }, c.kind === 'interface' ? 'I' : c.kind === 'enum' ? 'E' : c.kind === 'record' ? 'R' : '@') : null));
          }
        }
        add(treeBox, box);
      }
    };
    filter.addEventListener('input', paint);
    add(side, filter, h('label', { class: 'ck' }, h('input', { type: 'checkbox', checked: prefs.hideTests, onchange: (e) => { prefs.hideTests = e.target.checked; savePrefs(); paint(); } }), 'Hide test classes'), treeBox);
    paint();
    const curEl = treeBox.querySelector('.cls.cur');
    if (curEl) requestAnimationFrame(() => curEl.scrollIntoView({ block: 'center' }));

    if (!cur) {
      add(detail, h('div', { class: 'empty', style: { marginTop: '60px' } }, 'Pick a class on the left to see its fields, methods and relationships.'));
      return;
    }
    const c = cls(cur);
    const methods = c.methods.map(meth).filter(Boolean);
    const outDeps = (IX.depOut.get(c.id) || []).filter(d => !d.x);
    const extDeps = (IX.depOut.get(c.id) || []).filter(d => d.x);
    const inDeps = IX.depIn.get(c.id) || [];
    const subs = (IX.subs.get(c.id) || []).map(cls);
    const nested = M.classes.filter(x => x.outer === c.id);

    const supLinks = c.supers.map(s => s.id ? h('a', { href: href('classes', { c: s.id }) }, cls(s.id).name) : h('span', { class: 'mono' }, s.x));
    const ext = c.supers.filter(s => s.k === 'extends'), impl = c.supers.filter(s => s.k === 'implements');
    add(detail, 
      h('div', { class: 'pkgline' }, c.pkg || '(default package)'),
      h('h1', null, h('span', { class: 'dot ' + roleClass(c.role), style: { width: '12px', height: '12px' } }), c.name,
        h('span', { class: 'badge role ' + roleClass(c.role) }, c.role),
        c.kind !== 'class' ? h('span', { class: 'badge' }, c.kind) : null,
        c.mods.filter(x => x !== 'public').map(x => h('span', { class: 'badge' }, x))),
      (ext.length || impl.length) ? h('div', { class: 'sup' },
        ext.length ? ['extends ', ext.map((s, i) => [i ? ', ' : '', supLinks[c.supers.indexOf(s)]])] : null,
        ext.length && impl.length ? '  ·  ' : null,
        impl.length ? ['implements ', impl.map((s, i) => [i ? ', ' : '', supLinks[c.supers.indexOf(s)]])] : null) : null,
      c.ann.length ? h('div', { class: 'chips' }, c.ann.map(a => h('span', { class: 'badge mono' }, '@' + a.name + (a.args.length ? '("' + a.args[0] + '")' : '')))) : null,
      h('div', { class: 'actions' },
        h('button', { class: 'primary', onclick: () => go('graph', { focus: c.id, level: 'class' }) }, 'Show in dependency graph'),
        h('button', { onclick: () => openClassSource(c) }, 'View source'),
        h('span', { class: 'muted small mono', style: { alignSelf: 'center' } }, c.file + ':' + c.line)));

    // methods
    const mrows = methods.filter(m => m.kind !== 'init' || (IX.out.get(m.id) || []).length).sort((a, b) => a.line - b.line);
    add(detail, h('div', { class: 'section' }, h('h3', null, 'Methods (' + mrows.length + ')'),
      h('table', { class: 't' },
        h('tr', null, h('th', null, 'Signature'), h('th', null, ''), h('th', null, 'Calls'), h('th', null, 'Callers'), h('th', null, 'Line')),
        mrows.map(m => {
          const outs = (IX.out.get(m.id) || []).filter(x => x.t || x.c).length;
          const ins = callerCount(m.id);
          return h('tr', { class: 'click', onclick: () => go('flow', { m: m.id, tab: 'tree' }) },
            h('td', { class: 'sig' }, m.mods.includes('static') ? h('span', { class: 'muted' }, 'static ') : null,
              m.ret ? h('span', { class: 'muted' }, shortType(m.ret) + ' ') : null, h('b', null, mName(m)),
              h('span', { class: 'muted' }, '(' + m.params.map(p => shortType(p.type) + ' ' + p.name).join(', ') + ')')),
            h('td', null, m.entry ? entryBadge(m.entry) : null, m.abstract ? h('span', { class: 'badge' }, 'abstract') : null,
              m.synthetic ? h('span', { class: 'badge lib' }, m.synthetic) : null,
              m.overrides ? h('span', { class: 'badge', title: mFullSig(meth(m.overrides)) }, '↑ overrides ' + mcls(meth(m.overrides)).simple) : null),
            h('td', { class: 'num' }, outs || ''), h('td', { class: 'num' }, ins || ''),
            h('td', { class: 'num' }, h('a', { onclick: (e) => { e.stopPropagation(); openMethodSource(m); } }, m.line)));
        }))));

    // fields
    const fields = c.fields.filter(f => !f.synthetic);
    if (fields.length) {
      add(detail, h('div', { class: 'section' }, h('h3', null, (c.kind === 'enum' ? 'Constants & fields' : 'Fields') + ' (' + fields.length + ')'),
        h('table', { class: 't' }, fields.map(f => h('tr', null,
          h('td', { class: 'sig' }, h('b', null, f.name)),
          h('td', { class: 'sig' }, f.enumConst ? h('span', { class: 'muted' }, 'enum constant') : (f.ref ? h('a', { href: href('classes', { c: f.ref }) }, f.type) : h('span', { class: 'muted' }, f.type))),
          h('td', null, f.ann.map(a => h('span', { class: 'badge mono', style: { marginRight: '4px' } }, '@' + a)), f.mods.includes('static') ? h('span', { class: 'badge' }, 'static') : null),
          h('td', { class: 'num' }, h('a', { onclick: () => openSource(c.file, f.line) }, f.line)))))));
    }

    const depList = (arr, key) => {
      const by = new Map();
      for (const d of arr) { let e = by.get(d[key]); if (!e) by.set(d[key], e = []); e.push(d.k); }
      return h('ul', { class: 'dep-list' }, [...by.entries()].sort((a, b) => cls(a[0]).name.localeCompare(cls(b[0]).name)).map(([id, ks]) =>
        h('li', null, h('span', { class: 'dot ' + roleClass(cls(id).role) }), h('a', { href: href('classes', { c: id }) }, cls(id).name),
          h('span', { class: 'k' }, [...new Set(ks)].join(', ')))));
    };
    const visibleIn = inDeps.filter(d => !(prefs.hideTests && isTestCls(cls(d.s))));
    add(detail, h('div', { class: 'section cols2' },
      h('div', null, h('h3', null, 'Depends on (' + new Set(outDeps.map(d => d.t)).size + ')'), outDeps.length ? depList(outDeps, 't') : h('div', { class: 'muted' }, 'Nothing in this project.'),
        extDeps.length ? h('p', { class: 'muted small' }, 'Library types: ', [...new Set(extDeps.map(d => d.t))].slice(0, 30).join(', ')) : null),
      h('div', null, h('h3', null, 'Used by (' + new Set(visibleIn.map(d => d.s)).size + ')'), visibleIn.length ? depList(visibleIn, 's') : h('div', { class: 'muted' }, 'Nothing in this project uses it.'))));
    if (subs.length || nested.length) {
      add(detail, h('div', { class: 'section cols2' },
        subs.length ? h('div', null, h('h3', null, (c.kind === 'interface' ? 'Implementations' : 'Subclasses') + ' (' + subs.length + ')'),
          h('ul', { class: 'dep-list' }, subs.map(s => h('li', null, h('span', { class: 'dot ' + roleClass(s.role) }), h('a', { href: href('classes', { c: s.id }) }, s.name))))) : h('div'),
        nested.length ? h('div', null, h('h3', null, 'Nested types (' + nested.length + ')'),
          h('ul', { class: 'dep-list' }, nested.map(s => h('li', null, h('span', { class: 'dot ' + roleClass(s.role) }), h('a', { href: href('classes', { c: s.id }) }, s.name), h('span', { class: 'k' }, s.kind))))) : h('div')));
    }
  }

  // ------------------------------------------------------------------ entry points
  function renderEntries() {
    const groups = [
      ['http', 'HTTP endpoints'], ['listener', 'Message & event listeners'], ['scheduled', 'Scheduled jobs'],
      ['main', 'Main methods & runners'], ['test', 'Tests'],
    ];
    const all = M.methods.filter(m => m.entry);
    const box = h('div', { class: 'entries' }, h('h2', { style: { marginTop: 0 } }, 'Entry points'),
      h('p', { class: 'muted', style: { maxWidth: '720px' } }, 'Places where execution starts: HTTP handlers (Spring MVC, JAX-RS, servlets), message listeners, scheduled jobs and main methods. Click one to trace everything it calls.'));
    let any = false;
    for (const [type, title] of groups) {
      if (type === 'test' && prefs.hideTests) continue;
      const ms = all.filter(m => m.entry.type === type);
      if (!ms.length) continue;
      any = true;
      if (type === 'http') ms.sort((a, b) => (a.entry.path || '').localeCompare(b.entry.path || '') || (a.entry.verb || '').localeCompare(b.entry.verb || ''));
      add(box, h('div', { class: 'section' }, h('h3', null, title + ' (' + ms.length + ')'),
        h('table', { class: 't' }, ms.map(m => {
          const c = mcls(m);
          const outs = (IX.out.get(m.id) || []).filter(x => x.t || x.c).length;
          return h('tr', { class: 'click', onclick: () => go('flow', { m: m.id, tab: 'seq' }) },
            type === 'http' ? h('td', { style: { width: '40%' } }, h('span', { class: 'verb ' + (m.entry.verb || 'ANY') }, m.entry.verb || '?'), h('span', { class: 'mono' }, m.entry.path || m.entry.label))
              : h('td', { style: { width: '30%' } }, h('span', { class: 'mono small' }, m.entry.label)),
            h('td', { class: 'sig' }, h('span', { class: 'dot ' + roleClass(c.role) }), ' ', mLabel(m)),
            h('td', { class: 'num', title: 'project calls made directly' }, outs ? outs + ' calls' : ''),
            h('td', null, h('a', { href: href('flow', { m: m.id, tab: 'tree' }), onclick: (e) => e.stopPropagation() }, 'tree'), ' · ',
              h('a', { href: href('flow', { m: m.id, tab: 'seq' }), onclick: (e) => e.stopPropagation() }, 'sequence')));
        }))));
    }
    if (!any) add(box, h('div', { class: 'empty' }, 'No entry points detected. Use the Call flow tab to start from any method.'));
    if (prefs.hideTests && all.some(m => m.entry.type === 'test')) {
      add(box, h('p', { class: 'muted small' }, all.filter(m => m.entry.type === 'test').length + ' test methods hidden. ',
        h('a', { onclick: () => { prefs.hideTests = false; savePrefs(); route(); } }, 'Show them')));
    }
    add(app, h('div', { class: 'view' }, box));
  }

  // ------------------------------------------------------------------ boot
  if (STATIC) {
    $('#brand').setAttribute('href', '#/overview');
  }
  routing = routing.then(route);
})();
