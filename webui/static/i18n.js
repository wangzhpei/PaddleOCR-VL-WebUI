/* PaddleOCR-VL WebUI —— 界面三语切换（English / 简体中文 / 繁體中文）
 *
 * 设计：
 *   - 界面源码里的文案是简体中文，这里不改任何业务代码，只在渲染层做一次"翻译"。
 *   - 字典 i18n.json 里只有英文（en）与繁体的字/词映射；简体直接原样显示。
 *   - 带数字或变量的句子在字典里写成 {0}、{1}，运行时按正则匹配后再填回去，
 *     所以「第 3 页」「已选 5 项」这类动态文字也能翻。
 *   - 用 MutationObserver 盯着 DOM：新增节点、改过的文字节点都会被补翻，
 *     因此列表、弹窗、toast 这些运行时生成的界面同样有效。
 *   - 语言存在后端 settings.json（ui_lang），换浏览器/换机器也保持一致；
 *     localStorage 只用来避免首屏闪一下中文。
 */
(function () {
  'use strict';

  var LANGS = ['en', 'zh', 'zh-TW'];
  var DEFAULT_LANG = 'en';
  var LS_KEY = 'pocrvl_ui_lang';

  var lang = DEFAULT_LANG;
  var dict = { en: {}, tw: { phrases: [], chars: {} } };
  var ready = false;
  var enExact = null;      // Map: 原文 -> 译文
  var enNorm = null;       // Map: 归一化原文 -> 译文
  var enPatterns = [];     // [{re, tpl, order}]
  var twPhrases = [];      // [[简体词组, 繁体词组]]，按长度倒序
  var twChars = null;      // Map: 单字

  /* ------------------------------------------------------------------ 载入 */

  // 归一化：折叠连续空白、去首尾空白、解 HTML 实体。
  // 源码里的文案常被换行/缩进切成多段，或带着拼接用的首尾空格，
  // 归一化后仍能查到同一条译文（原文用 WeakMap 记住，不会二次翻译）。
  function normKey(s) {
    if (!s) return '';
    var out = s.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ').replace(/&#10;/g, ' ').replace(/&#xa;/g, ' ')
      .replace(/&amp;/g, '&');
    return out.replace(/\s+/g, ' ').trim();
  }

  function buildIndexes() {
    enExact = new Map();
    enPatterns = [];
    enNorm = new Map();
    var src = dict.en || {};
    Object.keys(src).forEach(function (k) {
      var v = src[k];
      var nk = normKey(k);
      if (nk && nk !== k && !enNorm.has(nk)) enNorm.set(nk, v);
      if (k.indexOf('{') === -1) {
        enExact.set(k, v);
        if (nk !== k) enExact.set(nk, v);
      } else {
        // 把 {0} {1} 变成一个捕获组
        var parts = k.split(/\{\d+\}/);
        var esc = parts.map(function (p) { return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); });
        enPatterns.push({ re: new RegExp('^' + esc.join('(.*?)') + '$'), tpl: v });
      }
    });
    // 长的优先，避免短模板抢先匹配
    enPatterns.sort(function (a, b) { return b.re.source.length - a.re.source.length; });

    twChars = new Map();
    var chars = (dict.tw && dict.tw.chars) || {};
    Object.keys(chars).forEach(function (k) { twChars.set(k, chars[k]); });
    twPhrases = ((dict.tw && dict.tw.phrases) || []).slice().sort(function (a, b) {
      return b[0].length - a[0].length;
    });
  }

  function toTw(s) {
    if (!s) return s;
    var out = s;
    // 词组优先（软体、程式…这类逐字换不出来的）
    for (var i = 0; i < twPhrases.length; i++) {
      var p = twPhrases[i];
      if (out.indexOf(p[0]) !== -1) out = out.split(p[0]).join(p[1]);
    }
    // 再逐字换
    var buf = '';
    for (var j = 0; j < out.length; j++) {
      var c = out[j];
      buf += twChars.has(c) ? twChars.get(c) : c;
    }
    return buf;
  }

  function fill(tpl, groups) {
    return tpl.replace(/\{(\d+)\}/g, function (_m, n) {
      var v = groups[+n];
      return v === undefined ? '' : v;
    });
  }

  // 文案末尾常挂装饰：✓ 表示已开启、☐ 表示未开启、★ 星标、计数「（3）」…
  // 这些符号不参与翻译，摘掉它们再查一次，查到了原样拼回去。
  var DECO = /[\s\u2713\u2714\u2610\u2611\u00d7\u2715\u2716\u2605\u2606\u2022\u00b7\u25cf\u25cb\u2026\u2192\u2191\u2193\u2190]+$/;
  var DECO_HEAD = /^[\s\u2605\u2606\u2022\u00b7\u25cf\u2192\u2191\u2193\u2713\u2714\u00d7]+/;

  function toEnCore(s, depth) {
    var hit = enExact.get(s);
    if (hit !== undefined) return hit;
    var n = normKey(s);
    if (n !== s) {
      hit = enExact.get(n);
      if (hit !== undefined) return hit;
    }
    depth = depth || 0;
    for (var i = 0; i < enPatterns.length; i++) {
      var m = enPatterns[i].re.exec(s) || (n !== s ? enPatterns[i].re.exec(n) : null);
      if (m) {
        var caps = m.slice(1);
        // 变量本身也可能是中文（「还能撤 70 步：最近一步是「本页图片全部「需要」」」），
        // 先各自翻一遍再填回模板；限深，避免模板互相套下去。
        if (depth < 3) {
          caps = caps.map(function (g) { return toEn(String(g), depth + 1); });
        }
        return fill(enPatterns[i].tpl, caps);
      }
    }
    return s;
  }

  function toEn(s, depth) {
    if (!s) return s;
    var out = toEnCore(s, depth);
    if (out !== s) return out;

    // 末尾装饰： 「取消可信 ✓」→「取消可信」查到译文后再把 ✓ 接回去
    var dm = DECO.exec(s);
    if (dm && dm.index > 0) {
      var tail = dm[0];
      var core = s.slice(0, dm.index);
      var t1 = toEnCore(core, depth);
      if (t1 !== core) return t1 + tail;
    }
    // 行首装饰： 「★ 星标」「· 未译 3」这类
    var hm = DECO_HEAD.exec(s);
    if (hm && hm[0].length < s.length) {
      var head = hm[0];
      var rest = s.slice(head.length);
      var t2 = toEnCore(rest, depth);
      if (t2 !== rest) return head + t2;
    }
    // 两头都有： 「· 已确认 ✓」
    if (hm && dm && dm.index > hm[0].length) {
      var h2 = hm[0], inner = s.slice(h2.length, dm.index), t3 = toEnCore(inner, depth);
      if (t3 !== inner) return h2 + t3 + dm[0];
    }
    return s;
  }

  function translate(s) {
    if (!ready || lang === 'zh' || !s) return s;
    return lang === 'zh-TW' ? toTw(s) : toEn(s);
  }

  /* -------------------------------------------------------- DOM 翻译与记忆 */

  var ORIG = new WeakMap();     // textNode -> {src, out}
  var ATTR_ORIG = new WeakMap(); // element -> {attr: {src, out}}

  function hasCJK(s) {
    return /[\u3400-\u9fff]/.test(s);
  }

  /* 审计模式（地址栏加 ?i18n_audit=1）：把「没翻出来」的原文收集到一个隐藏节点里，
   * 方便一次性核对还有哪些按钮/提示没进字典。平时完全不起作用。 */
  var MISS = null;
  function auditOn() {
    return typeof location !== 'undefined' && /(^|[?&])i18n_audit=1/.test(location.search);
  }
  function recordMiss(s) {
    if (!auditOn() || lang === 'zh' || !s) return;
    if (!MISS) {
      MISS = { set: Object.create(null), box: document.createElement('div') };
      MISS.box.id = '__i18n_miss';
      MISS.box.hidden = true;
      (document.body || document.documentElement).appendChild(MISS.box);
    }
    if (MISS.set[s]) return;
    MISS.set[s] = 1;
    var p = document.createElement('p');
    p.textContent = s;
    MISS.box.appendChild(p);
  }

  function translateTextNode(node) {
    var cur = node.nodeValue;
    if (!cur) return;
    var rec = ORIG.get(node);
    if (!rec || cur !== rec.out) {
      rec = { src: cur, out: cur };
      ORIG.set(node, rec);
    }
    var s = rec.src;
    var trimmed = s.trim();
    if (!trimmed || !hasCJK(trimmed)) {
      rec.out = s;
      return;
    }
    if (node.parentNode && node.parentNode.id === '__i18n_miss') { rec.out = s; return; }
    var tr = translate(trimmed);
    if (tr === trimmed) recordMiss(trimmed);
    var next = tr === trimmed ? s : s.replace(trimmed, tr);
    if (next !== node.nodeValue) node.nodeValue = next;
    rec.out = next;
  }

  var ATTRS = ['placeholder', 'title', 'aria-label', 'alt', 'data-tip'];

  function translateAttrs(el) {
    var store = ATTR_ORIG.get(el);
    if (!store) { store = {}; ATTR_ORIG.set(el, store); }
    for (var i = 0; i < ATTRS.length; i++) {
      var a = ATTRS[i];
      if (!el.hasAttribute || !el.hasAttribute(a)) continue;
      var cur = el.getAttribute(a);
      var rec = store[a];
      if (!rec || cur !== rec.out) { rec = { src: cur, out: cur }; store[a] = rec; }
      if (!hasCJK(rec.src)) { rec.out = cur; continue; }
      var trim = rec.src.trim();
      var tr = translate(trim);
      if (tr === trim) recordMiss(trim);
      // 始终从「记住的原文」重新算，再整段写回：这样 en→繁→简 来回切也不会叠错
      var next = (rec.src === trim) ? tr : (cur === rec.out ? rec.src.replace(trim, tr) : tr);
      if (next !== cur) el.setAttribute(a, next);
      rec.out = next;
    }
  }

  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { translateTextNode(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) {
      translateAttrs(root);
      // 输入框里的 value 不动，避免打断用户输入
    }
    var child = root.firstChild;
    while (child) {
      var next = child.nextSibling;
      if (child.nodeType === 3) translateTextNode(child);
      else if (child.nodeType === 1) walk(child);
      child = next;
    }
  }

  var origTitle = null;        // <title> 的简体原文，切换语言时从它重新翻
  function applyAll() {
    ready = Boolean(lang);
    walk(document.body);
    if (document.title) {
      if (origTitle === null) origTitle = document.title;
      var t1 = translate(origTitle.trim());
      if (t1 !== origTitle.trim()) document.title = t1;
      else document.title = origTitle;
    }
    document.documentElement.setAttribute('lang', lang === 'zh' ? 'zh-CN' : (lang === 'zh-TW' ? 'zh-TW' : 'en'));
    document.body.classList.toggle('i18n-tw', lang === 'zh-TW');
    document.documentElement.classList.remove('i18n-wait');
    markButtons();
  }

  var seenNodes = typeof WeakSet === 'function' ? new WeakSet() : null;

  function translateSubtree(node) {
    if (!node) return;
    if (node.nodeType === 3) { translateTextNode(node); return; }
    if (node.nodeType !== 1) return;
    walk(node);
  }

  var pending = [];
  var scheduled = false;

  function schedule(records) {
    for (var i = 0; i < records.length; i++) pending.push(records[i]);
    if (scheduled) return;
    scheduled = true;
    var run = function () {
      scheduled = false;
      var batch = pending;
      pending = [];
      for (var k = 0; k < batch.length; k++) {
        var r = batch[k];
        if (r.type === 'characterData') translateTextNode(r.target);
        else if (r.type === 'attributes') translateAttrs(r.target);
        else {
          for (var n = 0; n < r.addedNodes.length; n++) translateSubtree(r.addedNodes[n]);
        }
      }
    };
    /* 用 setTimeout 而不是 rAF：后台标签页里 rAF 会被挂起，新弹出的窗口就不翻译了 */
    setTimeout(run, 16);
  }

  var mo = null;
  function startObserver() {
    if (mo || !document.body) return;
    mo = new MutationObserver(schedule);
    mo.observe(document.body, {
      childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ATTRS
    });
  }

  /* -------------------------------------------------------------- 语言切换 */

  function markButtons() {
    var box = document.getElementById('langSwitch');
    if (!box) return;
    var btns = box.querySelectorAll('button[data-lang]');
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-lang') === lang;
      btns[i].classList.toggle('active', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function setLang(next, opts) {
    if (LANGS.indexOf(next) === -1) next = DEFAULT_LANG;
    lang = next;
    try { localStorage.setItem(LS_KEY, next); } catch (e) {}
    ready = true;
    applyAll();
    if (!opts || opts.save !== false) {
      try {
        fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ui_lang: next })
        });
      } catch (e) {}
    }
    if (window.console && console.debug) console.debug('[i18n] lang =', next);
  }

  window.I18N = {
    lang: function () { return lang; },
    setLang: function (l) { setLang(l); },
    t: function (s) { return translate(s); },
    apply: applyAll,
    ready: function () { return ready; }
  };

  /* ------------------------------------------------------------------ 启动 */

  function boot() {
    var stored = null;
    try { stored = localStorage.getItem(LS_KEY); } catch (e) {}
    lang = LANGS.indexOf(stored) !== -1 ? stored : DEFAULT_LANG;

    var dictUrl = '/static/i18n.json?v=20270101z472';
    fetch(dictUrl, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (d) { dict = d || {}; })
      .catch(function () { dict = {}; })
      .then(function () {
        buildIndexes();
        // 以服务端设置为准（同一个浏览器多开时保持一致）
        return fetch('/api/settings', { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; });
      })
      .then(function (s) {
        var server = s && s.ui_lang;
        if (LANGS.indexOf(server) !== -1) lang = server;
        ready = true;
        applyAll();
        startObserver();
        // 页面还在持续渲染，隔一小会儿再补两遍，防止早于脚本生成的文字漏翻
        setTimeout(function () { applyAll(); }, 120);
        setTimeout(function () { applyAll(); }, 600);
      });

    // 兜底：字典拿不到也不能让界面永远藏着
    setTimeout(function () {
      if (!ready) { ready = true; buildIndexes(); applyAll(); startObserver(); }
    }, 2500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 语言按钮（写在 index.html 顶栏，事件在这里统一绑）
  document.addEventListener('click', function (ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest('#langSwitch button[data-lang]') : null;
    if (!b) return;
    ev.preventDefault();
    setLang(b.getAttribute('data-lang'));
  }, true);
})();
