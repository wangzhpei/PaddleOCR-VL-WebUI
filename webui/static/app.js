/* PaddleOCR-VL local WebUI - front end */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
let LOW_CONF = 0.8;   /* 存疑（低置信）阈值：低于这个分数才算待确认，可在校对中心里 0.5–0.8 之间调（0.8 为上限） */
const CONF_MIN = 0.5, CONF_MAX = 0.8;
try {
  const saved = parseFloat(localStorage.getItem('lowConf'));
  if (saved === saved) LOW_CONF = Math.min(CONF_MAX, Math.max(CONF_MIN, saved));
} catch (e) { }
function confSet(v) {                     /* 改阈值：存本地 + 立刻重算红框与清单 */
  const n = parseFloat(v);
  if (n !== n) return;
  LOW_CONF = Math.min(CONF_MAX, Math.max(CONF_MIN, n));
  try { localStorage.setItem('lowConf', String(LOW_CONF)); } catch (e) { }
  const sel = $('#rvConf'); if (sel) sel.value = LOW_CONF.toFixed(2);
  renderAll();
  return LOW_CONF;
}

/* 跨页续接的可信度阈值（证据分 score/8）：达到阈值的那几处不必逐处确认，可一键自动接上 */
let XL_CONF = 0.75;
try {
  const s = parseFloat(localStorage.getItem('xlConf'));
  if (s === s) XL_CONF = Math.min(1, Math.max(0.5, s));
} catch (e) { }
function xlConfSet(v) {
  const n = parseFloat(v);
  if (n !== n) return XL_CONF;
  XL_CONF = Math.min(1, Math.max(0.5, Math.round(n * 100) / 100));
  try { localStorage.setItem('xlConf', String(XL_CONF)); } catch (e) { }
  const inp = $('#tgXlConf'); if (inp) inp.value = XL_CONF.toFixed(2);
  const tip = $('#tgXlConfTip'), lv = xlLevel(XL_CONF);
  if (tip) tip.textContent = `阈值 ${XL_CONF.toFixed(2)} ＝ 证据达到 ${lv} 分（满分 8）才算「够强」`;
  if (typeof xlLoadPending === 'function') xlLoadPending(true);   /* 「跨页待定」的数目跟着变 */
  return XL_CONF;
}
/* 主页面要不要显示「跨页待定」这个按钮：默认显示，可在「校对工具 → 跨页续接」里关掉（觉得复杂的人可以藏起来） */
let XL_CHIP_SHOW = true;
try { XL_CHIP_SHOW = localStorage.getItem('xlChipShow') !== '0'; } catch (e) { }
function xlChipShowSet(on) {
  XL_CHIP_SHOW = !!on;
  try { localStorage.setItem('xlChipShow', XL_CHIP_SHOW ? '1' : '0'); } catch (e) { }
  const cb = $('#tgXlChipShow'); if (cb) cb.checked = XL_CHIP_SHOW;
  const tip = $('#tgXlChipTip');
  if (tip) tip.textContent = XL_CHIP_SHOW
    ? '主页面标签行里保留「跨页待定」按钮，随时能看到还有几处要定'
    : '已隐藏：主页面不再出现「跨页待定」按钮，页面提示条、一键接上、跨页修正一并停用（勾上就恢复）';
  if (!XL_CHIP_SHOW && XL_PEND.active && typeof xlSetMode === 'function') xlSetMode(false);
  if (typeof renderChips === 'function') renderChips();
  if (typeof xlRender === 'function') xlRender();   /* 关掉时把已经在页面上的提示条撤掉 */
  const xlp = $('.tg-pane[data-p="xl"]');
  if (xlp && !xlp.hidden && typeof tgLoadXl === 'function') tgLoadXl();
  return XL_CHIP_SHOW;
}
/* 阈值换算成 8 分制里最小的「够强」分数（证据分只有 4 / 6 / 8 三档） */
function xlLevel(conf) {
  const lv = [4, 6, 8].find(x => x / 8 >= conf - 1e-9);
  return lv || 8;
}

const GROUPS = [
  { key: 'title', name: '标题', labels: ['doc_title', 'paragraph_title', 'title', 'abstract_title', 'table_title', 'figure_title', 'chart_title'] },
  { key: 'text', name: '正文', labels: ['text', 'content', 'vertical_text', 'vertical_text_with_wrap', 'abstract', 'reference', 'footnote', 'header', 'footer', 'number', 'aside_text', 'text_block'] },
  { key: 'table', name: '表格', labels: ['table', 'table_caption'] },
  { key: 'image', name: '图片', labels: ['image', 'figure', 'chart', 'figure_caption', 'chart_caption', 'header_image', 'footer_image'] },
  { key: 'formula', name: '公式', labels: ['formula', 'equation', 'formula_number', 'inline_formula'] },
  { key: 'seal', name: '印章', labels: ['seal'] },
  { key: 'other', name: '其他', labels: [] },
];

const state = {
  files: [], folders: [], foldOpen: null, current: null, result: null, page: 0, zoom: 1,
  settings: {}, tab: 'render', showBoxes: true,
  groups: new Set(GROUPS.map(g => g.key)), lowOnly: false,
  query: '', dmQuery: '', sel: new Set(),
  previewFor: null, jobs: [], hits: [], hitIdx: -1, lastQuery: '', hitPage: 0,
  lastJobStatus: {}, thumbsOpen: false, mdPage: 0, tickBusy: false,
  verified: {},            /* {pageIndex: Set(bboxKey)} 人工确认可信 */
  pick: new Set(),         /* 正文区多选待合并的区块 id */
  pickMode: false,         /* 选择模式：开启后点块体任意位置即加选 */
  strip: true,             /* 原图区连续滚动模式（左栏勾选框，只管原图） */
  resZoom: 1,              /* 解析结果区缩放（和左边原图一样能放大缩小） */
  trZoom: 1,               /* 译文栏缩放：独立一套，Ctrl+滚轮只动这一栏 */
  syncScroll: true,        /* 解析结果 ↔ 原图 同步滚动 */
  stripTops: [], stripFor: '', stripScrolling: false, hl: null,
  noiseKeys: new Set(),    /* "page:bid" 已标噪声，用于主视图显示/取消 */
  stars: new Set(),        /* "page:bid" 已星标（重点内容，可导出星标 PDF） */
  trDone: new Set(),       /* "page:bid" 已译过，块上常驻「已译」小标 */
  trv: {},                 /* 页码 → Set(bbox 键)：译文已人工核实（块会变绿） */
  words: [], wordPat: null, wordsLoaded: 0,   /* 术语库+术语表的词，用于结果里加粗命中 */
  editLock: false,         /* 结果区默认「可编辑」：双击就能改字；怕误改的人自己切「已锁定」 */
};

/* ---------------- 排查用：把内部状态摊到 window 上 ----------------
   window.state    → 一份能看懂的摘要（控制台输入 state 回车即可）
   window.__state  → 原始对象，Sets 是活的，深挖用
   window.__lastErr→ 最近一次接口失败 {url,status,msg,ts}
   只暴露，不改任何逻辑；页面里没有任何东西依赖它。 */
window.__state = state;
window.__lastErr = null;
Object.defineProperty(window, 'state', {
  configurable: true,
  get() {
    const s = state;
    const pages = (s.result && s.result.pages) ? s.result.pages : [];
    const cur = (s.files || []).find(f => f.id === s.current) || {};
    return {
      当前文件: s.current || '(未打开)',
      文件名: cur.name || '',
      第几页: s.page + 1,
      总页数: pages.length,
      缩放: Math.round((s.zoom || 1) * 100) + '%',
      原图区: s.strip ? '连续滚动' : '单页',
      结果区: s.editLock ? '已锁定' : '可编辑',
      结果页签: s.tab,
      正在等服务器: !!s.tickBusy,
      后台任务数: (s.jobs || []).length,
      已检查页数: Object.keys(s.verified || {}).length,
      星标条数: s.stars.size,
      已译条数: s.trDone.size,
      噪声条数: s.noiseKeys.size,
      术语词数: s.words.length,
      引擎: (s.settings || {}).ocr_backend || '',
      模型: (s.settings || {}).pipeline_version || '',
      翻译引擎: (s.settings || {}).translate_engine || '',
      最近一次接口失败: window.__lastErr,
    };
  },
});

/* 挂载自检标记：启动时把一次 state 快照的键名写到 <html data-state-keys>。
   页面正常时它就有值；若哪天 state 挂了或 defineProperty 抛错，这里立刻能看出来
   （data-state-error 会记下异常）。 */
try {
  document.documentElement.dataset.stateKeys = Object.keys(window.state).join(',');
} catch (e) {
  document.documentElement.dataset.stateError = String(e && e.message || e);
}

/* 锁定时要拦下的「改内容」接口；翻译、名词库、设置、确认可信、撤销记录之外的不算 */
const EDIT_GUARD = [
  /^\/api\/noise\//, /^\/api\/blocks\//, /^\/api\/cleanup\//,
  /^\/api\/page_markdown/, /^\/api\/table\//, /^\/api\/correct/,
  /^\/api\/undo\//, /^\/api\/redo\//, /^\/api\/history\//,
  /^\/api\/images\//,
];
/* 锁定态下一律不执行的块内动作（合并=选择、拆分、标为噪声/取消噪声）；复制/翻译/确认是只读或标记，不禁 */
const LOCK_MUT_ACTS = { pick: 1, noise: 1, unnoise: 1, unmerge: 1 };

async function api(url, opts) {
  const m = String((opts && opts.method) || 'GET').toUpperCase();
  /* 编辑开关锁定时，所有改内容的接口一律拦下（翻译、名词库、设置这类不算改内容） */
  if (m !== 'GET' && state.editLock && EDIT_GUARD.some(re => re.test(String(url)))) {
    lockTip('结果已锁定：先点红色「已锁定」切成「可编辑」，再做修改', 3200);
    throw new Error('结果已锁定，未执行修改');
  }
  const r = await fetch(url, opts).catch(e => {
    window.__lastErr = { url: String(url), status: 0, msg: String((e && e.message) || e), ts: new Date().toLocaleTimeString() };
    throw e;
  });
  let d;
  try { d = await r.json(); } catch (e) { d = {}; }
  if (!r.ok) {
    window.__lastErr = { url: String(url), status: r.status, msg: d.error || ('HTTP ' + r.status), ts: new Date().toLocaleTimeString() };
    /* 404＝这台机上的 WebUI 还是旧进程（内存里没有新接口），重启一次就好。别让人猜 */
    if (r.status === 404) {
      throw new Error('服务端还是旧版（没有 ' + String(url).replace(/\?.*$/, '') + ' 这个接口）—— 把 WebUI 窗口关掉、重新「一键启动」一次即可');
    }
    /* 把服务端给的代码/细节带出来：缺模型（no_model）这类要分情况处理，别都压成一句红字 */
    const err = new Error(d.error || ('HTTP ' + r.status));
    err.code = d.code || '';
    err.status = r.status;
    err.payload = d;
    throw err;
  }
  /* 任何写操作做完都顺手刷新「撤销」步数（undo/redo 自己会刷，跳过免得重复打接口） */
  if (m !== 'GET' && (String(url).indexOf('/api/terms') === 0 || String(url).indexOf('/api/glossary') === 0)) {
    if (typeof refreshWords === 'function') { try { refreshWords(); } catch (e) { } }
  }
  /* 改过字 / 改过整页 Markdown / 撤销重做：Markdown 页那份排好的稿子作废，下次进去重排 */
  if (m !== 'GET' && /^\/api\/(page_markdown|correct|block|blocks|merge|repage|undo|redo)/.test(String(url))) {
    if (typeof mdBookReset === 'function') { try { mdBookReset(); } catch (e) { } }
  }
  if (m !== 'GET' && String(url).indexOf('/api/undo') !== 0 && typeof undoState === 'function') {
    try { undoState(); } catch (e) { }
  }
  /* 本地翻译模型刚挂到显存：提醒一句，不然第一次翻译等十几秒会以为卡死了。
     延后一点，好让调用方自己的「已重新翻译」之类先说完，别把这条顶掉。 */
  if (d && d.hymt_mounted) {
    setTimeout(() => toast('本地翻译模型已挂载：' + (d.engine_name || 'Hy-MT3') + '（首次要十几秒，之后就快了）', 5200), 900);
  }
  return d;
}
function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(t._t); t._t = setTimeout(() => t.hidden = true, ms);
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* 锁定相关提示：贴「已锁定」按钮下方的小气泡，不再用居中大 toast（那个会压在正文上） */
function lockTip(msg, ms = 3000) {
  const btn = $('#btnEditLock');
  if (!btn || btn.offsetParent === null) return toast(msg, ms);   /* 按钮不在（窄屏/校对中心）就退回 toast */
  let el = $('#lockTip');
  if (!el) {
    el = document.createElement('div');
    el.className = 'lock-tip';
    el.id = 'lockTip';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.hidden = false;
  el.style.left = '0px'; el.style.top = '0px';
  const w = el.offsetWidth, h = el.offsetHeight;
  const r = btn.getBoundingClientRect();
  /* 优先贴在按钮右边的空白处（那一行只有「已锁定」和「下载」，中间是空的，压不到正文） */
  let left = r.right + 10;
  if (left + w > window.innerWidth - 8) left = Math.max(8, r.left - w - 10);   /* 右边放不下就翻到左边 */
  const top = Math.max(8, Math.round(r.top + r.height / 2 - h / 2));
  el.style.left = Math.round(left) + 'px';
  el.style.top = top + 'px';
  clearTimeout(el._t);
  el._t = setTimeout(function () { el.hidden = true; }, ms);
  return undefined;
}

/* ---------------- 停止 / 重新启动飞桨 ----------------
   停的是真正吃资源的东西（解析队列、识别模型、本地翻译进程、局域网共享），
   WebUI 这个服务自己留着，否则页面就没人应答、也就没法点「重新启动」了。 */
const POWER = { paused: false, busy: false, hideT: null };

function pwBox(cls) {
  const b = $('#powerMask .power-box');
  if (b) b.className = 'power-box' + (cls ? ' ' + cls : '');
}
function pwSteps(steps, emptyTxt) {
  const el = $('#pwSteps');
  if (!el) return;
  if (!steps || !steps.length) { el.textContent = emptyTxt || ''; return; }
  el.innerHTML = steps.map(s => `<div><span class="${s.ok ? 'pw-ok' : 'pw-warn'}">${s.ok ? '✓' : '!'}</span> ${esc(s.name)}：${esc(s.detail || '')}</div>`).join('');
}
function pwShowOff(d) {
  const m = $('#powerMask'); if (!m) return;
  m.hidden = false;
  pwBox('done');
  $('#pwTitle').textContent = '飞桨已停止运行';
  pwSteps(d && d.steps);
  $('#pwNote').textContent = '识别模型、本地翻译、解析队列、局域网共享都已退出，显存已释放。要干活就点下面这个按钮。';
  $('#pwStart').hidden = false;
  $('#pwStart').disabled = false;
}
async function powerSync() {
  /* 页面是停着的时候重新打开的：直接回到「已停止」这一态，别让人以为界面卡死了 */
  try {
    const d = await api('/api/power/state');
    POWER.paused = !!d.paused;
    if (POWER.paused) pwShowOff(d);
    return POWER.paused;
  } catch (e) { return false; }
}
async function powerAskStop() {
  if (POWER.busy) return;
  if (POWER.paused) { $('#powerMask').hidden = false; return; }
  const ok = await askConfirm({
    title: '停掉正在跑的飞桨？',
    text: '识别队列里没跑完的页会中断（下次要重跑），本地翻译模型会从显存卸载。<br>停住后整个界面变灰不能点，只有「重新启动飞桨」能按。',
    ok: '停止飞桨', danger: true
  });
  if (ok) powerStop();
}
async function powerStop() {
  if (POWER.busy) return;
  POWER.busy = true;
  $('#powerMask').hidden = false;
  pwBox('');
  $('#pwTitle').textContent = '正在关闭所有运行组件…';
  $('#pwSteps').textContent = '正在停解析队列、退出本地翻译进程、释放显存…';
  $('#pwNote').textContent = '这期间界面是灰的、点不动，属正常。一般 2–6 秒。';
  $('#pwStart').hidden = true;
  $('#btnPower').disabled = true;
  let d = null, err = '';
  try { d = await api('/api/power/stop', { method: 'POST' }); }
  catch (e) { err = e.message || String(e); }
  POWER.busy = false;
  $('#pwStart').disabled = false;
  if (err) {
    pwBox('done');
    $('#pwTitle').textContent = '停止没走完';
    pwSteps(null, '后台返回：' + err);
    $('#pwNote').textContent = '可以再点一次「停止飞桨」重试；也可能还有任务在收尾。';
    $('#pwStart').hidden = false;
    $('#btnPower').disabled = false;
    return;
  }
  POWER.paused = true;
  pwShowOff(d);
}
async function powerStart() {
  if (POWER.busy) return;
  POWER.busy = true;
  pwBox('live');
  $('#pwTitle').textContent = '正在启动飞桨…';
  $('#pwSteps').textContent = '正在拉起解析队列、检查识别服务…';
  $('#pwNote').textContent = '本地翻译模型不预载：第一次点翻译、而且引擎选的是本地 Hy-MT3 时，才挂到显存。';
  $('#pwStart').hidden = true;
  let d = null, err = '';
  try { d = await api('/api/power/start', { method: 'POST' }); }
  catch (e) { err = e.message || String(e); }
  POWER.busy = false;
  if (err) {
    pwBox('done');
    $('#pwTitle').textContent = '启动没成功';
    pwSteps(null, '后台返回：' + err);
    $('#pwNote').textContent = '可以再点一次「重新启动飞桨」重试。';
    $('#pwStart').hidden = false;
    return;
  }
  POWER.paused = false;
  pwBox('live');
  $('#pwTitle').textContent = '飞桨启动完毕，已经可用 ✓';
  pwSteps(d.steps);
  $('#pwNote').textContent = '5 秒后这个窗口自动关掉，界面恢复可点。';
  $('#btnPower').disabled = false;
  await powerResumeUI();
  /* 如果是「停着的时候刷新/重开页面」，init 那一轮没跑到这里，补上状态轮询 */
  if (!POWER.ticking) { setInterval(tick, 1200); POWER.ticking = true; }
  clearTimeout(POWER.hideT);
  POWER.hideT = setTimeout(() => { $('#powerMask').hidden = true; }, 5000);
}
async function powerResumeUI() {
  /* 停住期间主界面的初始化被跳过了，这里补上，省得让人刷新页面 */
  try {
    state.settings = await api('/api/settings');
    setCapability(state.settings);
    fillSettings();
    const h = await api('/api/health');
    state.health = h;
    paintGpuBadge();
  } catch (e) { }
  try { await loadFiles(); } catch (e) { }
  try { loadStats(); refreshLan(); } catch (e) { }
  try { if (state.files.length && !state.current) await selectFile(state.files[0].id, false); } catch (e) { }
}
function fmtBytes(n) {
  n = n || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + ' MB';
  if (n <= 0) return '0 KB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}
function copyText(txt) {
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(txt).then(() => toast('已复制到剪贴板')).catch(() => fallback());
  } else fallback();
  function fallback() {
    const ta = document.createElement('textarea'); ta.value = txt;
    ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta);
    ta.select(); try { document.execCommand('copy'); toast('已复制到剪贴板'); } catch (e) { toast('复制失败'); }
    ta.remove();
  }
}
function groupOf(label) {
  const l = String(label || '').toLowerCase();
  for (const g of GROUPS) {
    if (g.labels.includes(l)) return g.key;
  }
  return 'other';
}

/* ---------------- modals ---------------- */
function askConfirm({ title, text, ok = '确定', danger = true }) {
  return new Promise(resolve => {
    const mask = $('#confirmMask');
    $('#cfTitle').textContent = title;
    $('#cfText').innerHTML = text;
    const btn = $('#cfOk');
    btn.textContent = ok;
    btn.classList.toggle('danger', !!danger);
    btn.classList.toggle('primary', !danger);
    mask.hidden = false;
    const done = (v) => { mask.hidden = true; cleanup(); resolve(v); };
    const onOk = () => done(true);
    const onCancel = () => done(false);
    const onMask = (e) => { if (e.target === mask) done(false); };
    function cleanup() {
      btn.removeEventListener('click', onOk);
      $('#cfCancel').removeEventListener('click', onCancel);
      mask.removeEventListener('click', onMask);
    }
    btn.addEventListener('click', onOk);
    $('#cfCancel').addEventListener('click', onCancel);
    mask.addEventListener('click', onMask);
  });
}
/* 多选一确认框：2–3 个按钮，返回选中项的 key；点遮罩/取消返回 null。
   复用 #confirmMask 的壳，按钮临时生成，关掉就删。 */
function askChoose({ title, text, choices = [] }) {
  return new Promise(resolve => {
    const mask = $('#confirmMask');
    const foot = mask.querySelector('.confirm-foot');
    $('#cfTitle').textContent = title;
    $('#cfText').innerHTML = text;
    const okBtn = $('#cfOk'), cancelBtn = $('#cfCancel');
    /* 上一次没关掉的选项按钮先清掉：连开两次不能把两套按钮叠在一起 */
    foot.querySelectorAll('button:not(#cfOk):not(#cfCancel)').forEach(b => b.remove());
    okBtn.style.display = 'none';
    cancelBtn.style.display = 'none';
    const made = choices.map(c => {
      const b = document.createElement('button');
      b.className = 'mini-btn ' + (c.cls || '');
      b.textContent = c.label;
      if (c.disabled) { b.disabled = true; b.title = c.title || ''; }
      b.addEventListener('click', () => done(c.key));
      foot.appendChild(b);
      return b;
    });
    mask.hidden = false;
    const onMask = (e) => { if (e.target === mask) done(null); };
    mask.addEventListener('click', onMask);
    function done(v) {
      mask.hidden = true;
      mask.removeEventListener('click', onMask);
      made.forEach(b => b.remove());
      okBtn.style.display = '';
      cancelBtn.style.display = '';
      resolve(v);
    }
  });
}
function askInput({ title, text = '', value = '' }) {
  return new Promise(resolve => {
    const mask = $('#promptMask');
    $('#pmTitle').textContent = title;
    $('#pmText').innerHTML = text;
    const input = $('#pmInput');
    input.value = value;
    mask.hidden = false;
    setTimeout(() => { input.focus(); input.select(); }, 30);
    const done = (v) => { mask.hidden = true; cleanup(); resolve(v); };
    const onOk = () => done(input.value.trim());
    const onCancel = () => done(null);
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); onOk(); }
      if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    };
    function cleanup() {
      $('#pmOk').removeEventListener('click', onOk);
      $('#pmCancel').removeEventListener('click', onCancel);
      input.removeEventListener('keydown', onKey);
    }
    $('#pmOk').addEventListener('click', onOk);
    $('#pmCancel').addEventListener('click', onCancel);
    input.addEventListener('keydown', onKey);
  });
}

/* ---------------- files ---------------- */
async function loadFiles() {
  state.files = await api('/api/files');
  try { state.folders = (await api('/api/folders')) || []; } catch (e) { state.folders = []; }
  state.sel.forEach(id => { if (!state.files.some(f => f.id === id)) state.sel.delete(id); });
  renderFiles(); updateCounts();
  if (!$('#dataMask').hidden) { renderData(); }
}
function updateCounts() {
  const n = state.files.length, p = state.files.filter(f => f.parsed).length;
  const a = state.files.filter(isArchived).length;
  $('#cntRecent').textContent = n - a;      /* 只数没归档的 */
  $('#cntData').textContent = n;
  $('#sideFoot').textContent = `共 ${n} 个文件 · 已解析 ${p}` + (a ? ` · 归档 ${a}` : '');
}
function jobFor(id) { return state.jobs.find(j => j.id === id) || null; }
function fileItemHTML(f, tag) {
  const active = f.id === state.current ? ' active' : '';
  const badge = f.ext === '.pdf' ? 'PDF' : 'IMG';
  const meta = [f.time, fmtBytes(f.size)].join(' · ') + (f.pages ? ` · ${f.pages} 页` : '');
  const job = jobFor(f.id);
  const dot = job && job.status === 'running' ? '<span class="fi-dot run" title="解析中"></span>'
    : job && job.status === 'queued' ? '<span class="fi-dot wait" title="排队中"></span>'
      : (f.parsed ? '<span class="fi-dot" title="已解析"></span>' : '');
  return `<div class="file-item${active}" data-id="${f.id}" draggable="true" title="${esc(f.name)}（可拖到文件夹图标上移入）">
      <span class="fi-icon ${f.ext === '.pdf' ? 'pdf' : 'img'}">${badge}</span>
      <div class="fi-main">
        <div class="fi-name" title="${esc(f.name)}">${esc(f.name)}</div>
        <div class="fi-meta" data-orig="${esc(meta)}">${meta}${f.parsed ? ' · 已解析' : ''}</div>${tag || ''}
        <div class="fi-prog" hidden><i></i></div>
      </div>
      <div class="fi-tools">
        <button class="fi-btn" data-act="menu" title="更多操作">⋯</button>
        <button class="fi-btn del" data-act="del" title="删除">✕</button>
      </div>
      ${dot}
    </div>`;
}
/* ---------------- 文件夹 / 归档 ---------------- */
const FOLD_OPEN_KEY = 'pocr.foldOpen.v1';
function foldOpenState() {
  if (state.foldOpen) return state.foldOpen;
  try { state.foldOpen = JSON.parse(localStorage.getItem(FOLD_OPEN_KEY) || '{}') || {}; } catch (e) { state.foldOpen = {}; }
  return state.foldOpen;
}
function isOpen(key, def) {
  const m = foldOpenState();
  return m[key] === undefined ? !!def : !!m[key];
}
function setOpen(key, on) {
  const m = foldOpenState(); m[key] = !!on;
  try { localStorage.setItem(FOLD_OPEN_KEY, JSON.stringify(m)); } catch (e) { }
}
function archFolderSet() { return new Set(state.folders.filter(x => x.archived).map(x => x.id)); }
function isArchived(f) { return !!f.archived || archFolderSet().has(f.folder || ''); }
function folderName(id) { const f = state.folders.find(x => x.id === id); return f ? f.name : ''; }
function folderOf(id) { return state.folders.find(x => x.id === id) || null; }

/* ---------------- 文件夹：图标网格 + 点进去看文件 + 拖文件入库 ---------------- */
const FOLD_VIEW_KEY = 'pocr.foldView.v1';
function foldViewId() {
  if (state.foldView === undefined) {
    try { state.foldView = localStorage.getItem(FOLD_VIEW_KEY) || ''; } catch (e) { state.foldView = ''; }
  }
  return state.foldView || '';
}
function openFolder(id) {
  state.foldView = String(id || '');
  try { localStorage.setItem(FOLD_VIEW_KEY, state.foldView); } catch (e) { }
  state.query = '';
  if ($('#fileSearch')) $('#fileSearch').value = '';
  renderFiles();
}
function folderBack() {
  state.foldView = '';
  try { localStorage.setItem(FOLD_VIEW_KEY, ''); } catch (e) { }
  renderFiles();
}
function folderTileHTML(fo, n, cur) {
  return `<div class="fold-tile${cur ? ' cur' : ''}" data-fold-id="${fo.id}" title="${esc(fo.name)} · ${n} 个文件（可把文件拖进来）">
      <button class="fg-more fold-more" data-fact="menu" data-fid="${fo.id}" title="文件夹操作">⋯</button>
      <span class="fold-ico">📁</span>
      <span class="fold-name">${esc(fo.name)}</span>
      <span class="fold-sub">${n} 个</span>
    </div>`;
}
/* 每个文件夹里有多少个「没归档」的文件 */
function liveCounts() {
  const m = {};
  state.files.forEach(f => {
    if (isArchived(f) || !f.folder) return;
    m[f.folder] = (m[f.folder] || 0) + 1;
  });
  return m;
}
/* 底部文件夹条：图标网格 ＋ 新建 */
function paintFoldStrip(folds, counts, curId) {
  const strip = $('#foldStrip');
  if (!strip) return;
  folds = folds || [];
  if (!folds.length) { strip.hidden = true; strip.innerHTML = ''; return; }
  strip.hidden = false;
  strip.innerHTML = '<div class="fold-strip-head">文件夹 <b>' + folds.length + '</b>'
    + '<span class="fold-strip-tip">拖文件到图标上即移入</span></div>'
    + '<div class="fold-grid">'
    + folds.map(fo => folderTileHTML(fo, (counts && counts[fo.id]) || 0, fo.id === curId)).join('')
    + '<div class="fold-tile fold-new" data-newfold="1" title="新建文件夹">'
    + '<span class="fold-ico">＋</span><span class="fold-name">新建</span><span class="fold-sub">&nbsp;</span></div>'
    + '</div>';
}
function looseSecHTML(n) {
  return `<div class="file-sec" data-dropfolder="1" title="把文件拖到这里＝移出文件夹">
      <span class="file-sec-t">未分类</span><b class="file-sec-n">${n}</b>
      <span class="file-sec-hint">可拖文件到此移出</span>
    </div>`;
}
function fgHeadHTML(key, name, n, o) {
  o = o || {};
  const open = isOpen(key, !o.arch);
  const more = o.fid ? '<button class="fg-more" data-fact="menu" title="文件夹操作">⋯</button>'
    : (o.arch && !o.sub ? '<button class="fg-more wide" data-fact="unarchAll" title="把所有归档恢复出来">全部取消归档</button>' : '');
  return `<div class="fg-head${o.arch ? ' fg-arch' : ''}${o.sub ? ' fg-sub' : ''}" data-fkey="${key}"${o.fid ? ` data-fid="${o.fid}"` : ''}>
      <span class="fg-caret">${open ? '▾' : '▸'}</span>
      <span class="fg-name${o.plain ? ' plain' : ''}">${esc(name)}</span><b class="fg-n">${n}</b>${more}
    </div>`;
}
function fgBodyHTML(key, inner, openDef) {
  return `<div class="fg-body" data-fbody="${key}"${isOpen(key, openDef === undefined ? true : openDef) ? '' : ' hidden'}>${inner}</div>`;
}
function renderFiles() {
  const el = $('#fileList');
  const strip = $('#foldStrip');
  const q = state.query.trim().toLowerCase();
  if (!state.files.length && !state.folders.length) {
    el.innerHTML = '<div class="list-empty">暂无上传文件<br><small>拖入文件或点「新建解析」</small></div>';
    if (strip) strip.innerHTML = '';
    return;
  }
  /* 搜索时平铺，命中文件夹名的也一并列出 */
  if (q) {
    const hit = state.files.filter(f => f.name.toLowerCase().includes(q)
      || folderName(f.folder || '').toLowerCase().includes(q));
    el.innerHTML = hit.length
      ? hit.map(f => {
        const fn = folderName(f.folder || '');
        const tag = fn ? `<span class="fi-tag">${esc(fn)}</span>`
          : (isArchived(f) ? '<span class="fi-tag">已归档</span>' : '');
        return fileItemHTML(f, tag);
      }).join('')
      : '<div class="list-empty">没有匹配的文件</div>';
    paintFoldStrip(state.folders.filter(x => !x.archived), liveCounts(), '');
    updateFileProgress();
    return;
  }
  const live = state.files.filter(f => !isArchived(f));
  const arch = state.files.filter(isArchived);
  const liveFolds = state.folders.filter(x => !x.archived);
  const counts = liveCounts();
  /* 点进某个文件夹：上面一条返回栏，下面只列这个文件夹里的文件 */
  const cur = foldViewId();
  if (cur && folderOf(cur) && !state.query.trim()) {
    const fo = folderOf(cur);
    const list = live.filter(f => (f.folder || '') === cur);
    el.innerHTML = `<div class="fold-bar" data-dropup="1" title="把文件拖到这一行＝移到上一层（未分类）">
        <button class="mini-btn fold-back" id="foldBack">← 返回上一层</button>
        <span class="fold-up-hint">拖文件到此处可移出本文件夹</span>
      </div>
      <div class="fold-crumb"><span class="fold-ico sm">📁</span><span class="fg-name">${esc(fo.name)}</span>
        <b class="fg-n">${list.length}</b>
        <button class="fg-more" data-fact="menu" data-fid="${fo.id}" title="文件夹操作">⋯</button>
      </div>`
      + (list.length
        ? list.map(f => fileItemHTML(f)).join('')
        : '<div class="list-empty">这个文件夹还是空的<br><small>点「← 返回上一层」，把文件拖到文件夹图标上就能移进来</small></div>');
    paintFoldStrip(liveFolds, counts, cur);
    updateFileProgress();
    return;
  }
  if (cur && !folderOf(cur)) { state.foldView = ''; }   /* 文件夹没了就回到上一层 */
  const loose = live.filter(f => !f.folder || !folderOf(f.folder));
  let html = '';
  html += looseSecHTML(loose.length);
  html += loose.length
    ? loose.map(f => fileItemHTML(f)).join('')
    : '<div class="list-empty">未分类里没有文件<br><small>拖入文件或点「新建解析」</small></div>';
  /* 已归档 */
  const archFolders = state.folders.filter(x => x.archived);
  if (arch.length || archFolders.length) {
    let inner = '';
    archFolders.forEach(fo => {
      const list = arch.filter(f => f.folder === fo.id);
      const key = 'A:' + fo.id;
      inner += fgHeadHTML(key, fo.name, list.length, { arch: true, fid: fo.id, sub: true, plain: true });
      inner += fgBodyHTML(key, list.map(f => fileItemHTML(f)).join('') || '<div class="fg-empty">空</div>', true);
    });
    const rest = arch.filter(f => !archFolderSet().has(f.folder || ''));
    if (rest.length) {
      inner += fgHeadHTML('__archLoose', '未分类文件', rest.length, { arch: true, sub: true, plain: true });
      inner += fgBodyHTML('__archLoose', rest.map(f => fileItemHTML(f)).join(''), true);
    }
    html += fgHeadHTML('__arch', '已归档', arch.length, { arch: true });
    html += fgBodyHTML('__arch', inner, false);
  }
  el.innerHTML = html;
  paintFoldStrip(liveFolds, counts, '');
  updateFileProgress();
}
async function folderAction(act, fid) {
  const fo = folderOf(fid);
  if (!fo) return;
  if (act === 'rename') {
    const val = await askInput({ title: '重命名文件夹', text: `当前：${esc(fo.name)}`, value: fo.name });
    if (val == null || !val.trim()) return;
    try {
      await api('/api/folders/' + fid, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: val.trim() })
      });
      await loadFiles(); toast('文件夹已重命名');
    } catch (e) { toast('重命名失败：' + e.message); }
    return;
  }
  if (act === 'archive' || act === 'unarch') {
    try {
      await api('/api/folders/' + fid, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: act === 'archive' })
      });
      await loadFiles();
      toast(act === 'archive' ? '文件夹已归档（文件与解析结果都还在）' : '文件夹已取消归档');
    } catch (e) { toast('操作失败：' + e.message); }
    return;
  }
  if (act === 'del') {
    const ok = await askConfirm({
      title: '删除文件夹「' + fo.name + '」',
      text: `只删这个文件夹，里面 ${fo.count || 0} 个文件会回到「未分类」，文件本身和解析结果都不删。`,
      ok: '删除文件夹'
    });
    if (!ok) return;
    try {
      const d = await api('/api/folders/' + fid, { method: 'DELETE' });
      await loadFiles();
      toast(`文件夹已删除${d.files ? '，' + d.files + ' 个文件回到未分类' : ''}`);
    } catch (e) { toast('删除失败：' + e.message); }
    return;
  }
}
function folderMenu(anchor, fid) {
  const fo = folderOf(fid);
  if (!fo) return;
  const menu = $('#fileMenu');
  const items = [
    { act: 'rename', text: '重命名文件夹' },
    fo.archived ? { act: 'unarch', text: '取消归档' } : { act: 'archive', text: '归档文件夹' },
    { sep: true },
    { act: 'del', text: '删除文件夹（保留文件）', danger: true },
  ];
  menu.innerHTML = `<div class="fm-title">${esc(fo.name)} · ${fo.count || 0} 个文件</div>`
    + items.map(it => it.sep ? '<div class="fm-sep"></div>'
      : `<div class="fm-item${it.danger ? ' danger' : ''}" data-fact="${it.act}">${it.text}</div>`).join('');
  menu.hidden = false;
  placeMenu(menu, anchor);
  menu.onclick = async (e) => {
    const it = e.target.closest('.fm-item');
    if (!it) return;
    menu.hidden = true;
    await folderAction(it.dataset.fact, fid);
  };
}
async function fileMeta(fid, patch) {
  try {
    await api('/api/files/' + fid + '/meta', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch)
    });
    await loadFiles();
  } catch (e) { toast('操作失败：' + e.message); }
}
function pickFolder(fid, anchor) {
  const menu = $('#fileMenu');
  const rows = [{ id: '', name: '未分类' }].concat(state.folders.filter(x => !x.archived));
  menu.innerHTML = '<div class="fm-title">移到文件夹</div>'
    + rows.map(r => `<div class="fm-item" data-folder="${r.id}">${esc(r.name)}</div>`).join('')
    + '<div class="fm-sep"></div><div class="fm-item" data-newfolder="1">＋ 新建文件夹并移入…</div>';
  menu.hidden = false;
  placeMenu(menu, anchor);
  menu.onclick = async (e) => {
    const it = e.target.closest('.fm-item');
    if (!it) return;
    menu.hidden = true;
    if (it.dataset.newfolder) {
      const val = await askInput({ title: '新建文件夹', text: '输入文件夹名，创建后这个文件会直接放进去', value: '' });
      if (val == null || !val.trim()) return;
      try {
        const rec = await api('/api/folders', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: val.trim() })
        });
        setOpen('F:' + rec.id, true);
        await fileMeta(fid, { folder: rec.id });
        toast('已新建文件夹并移入');
      } catch (e2) { toast('新建失败：' + e2.message); }
      return;
    }
    const to = it.dataset.folder || '';
    await fileMeta(fid, { folder: to });
    if (to) setOpen('F:' + to, true);
    renderFiles();
    toast(to ? '已移动到文件夹' : '已移回未分类');
  };
}
async function newFolder() {
  const val = await askInput({ title: '新建文件夹', text: '给文件夹起个名字，之后可以把文件「移到文件夹」放进来', value: '' });
  if (val == null || !val.trim()) return;
  try {
    const rec = await api('/api/folders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: val.trim() })
    });
    setOpen('F:' + rec.id, true);
    await loadFiles();
    toast('已新建文件夹');
  } catch (e) { toast('新建失败：' + e.message); }
}
async function unarchiveAll() {
  const fs1 = state.folders.filter(x => x.archived);
  const files = state.files.filter(f => f.archived);
  if (!fs1.length && !files.length) return toast('没有归档内容');
  toast('正在恢复…', 2000);
  for (const fo of fs1) {
    try { await api('/api/folders/' + fo.id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: false }) }); } catch (e) { }
  }
  if (files.length) {
    try {
      await api('/api/files/meta_batch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: files.map(f => f.id), archived: false })
      });
    } catch (e) { }
  }
  await loadFiles(); toast('已全部取消归档');
}
/* 菜单定位：贴着触发按钮下方，越界就翻到上方 */
function placeMenu(menu, anchor) {
  const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { right: 240, bottom: 120, top: 100 };
  const w = menu.offsetWidth, h = menu.offsetHeight;
  let left = r.right - w, top = r.bottom + 4;
  if (left < 8) left = 8;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
  menu.style.left = left + 'px'; menu.style.top = top + 'px';
}
function updateFileProgress() {
  $$('.file-item').forEach(el => {
    const job = jobFor(el.dataset.id);
    const box = el.querySelector('.fi-prog');
    const meta = el.querySelector('.fi-meta');
    const active = job && (job.status === 'running' || job.status === 'queued');
    if (!box || !meta) return;
    box.hidden = !active;
    if (active) {
      box.querySelector('i').style.width = (job.status === 'queued' ? 0 : job.percent) + '%';
      meta.textContent = job.status === 'queued'
        ? `排队中 · 第 ${job.position || '?'} 位`
        : `解析中 ${job.percent}% · ${job.page || 0}/${job.total || '?'} 页`;
    } else if (meta.dataset.orig) {
      meta.textContent = meta.dataset.orig;
    }
  });
}
async function uploadFiles(files) {
  const list = Array.from(files).filter(f => /\.(png|jpe?g|bmp|webp|tif?f|pdf)$/i.test(f.name));
  if (!list.length) { toast('仅支持图片与 PDF'); return; }
  const fd = new FormData(); list.forEach(f => fd.append('files', f));
  toast(`上传中…（${list.length} 个文件）`, 4000);
  try {
    const d = await api('/api/upload', { method: 'POST', body: fd });
    await loadFiles();
    if (d.added && d.added.length) {
      await selectFile(d.added[0].id, false);
      state.lastJobStatus[d.added[0].id] = 'queued';
      tick();
      toast(`已加入 ${d.added.length} 个文件，正在排队解析`, 2600);
    } else { toast('没有可用的文件格式'); }
  } catch (e) { toast('上传失败：' + e.message, 3600); }
}
/* ---------------- 每个文件各自记住「上次看到第几页」 ---------------- */
const PAGE_MEM_KEY = 'pocr.pageMem.v1';
function loadPageMem() {
  try { return JSON.parse(localStorage.getItem(PAGE_MEM_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function memGetPage(id) {
  const m = loadPageMem();
  const v = m[id];
  return (Number.isInteger(v) && v >= 0) ? v : 0;
}
function memSetPage(id, idx) {
  if (!id || !Number.isInteger(idx) || idx < 0) return;
  try {
    const m = loadPageMem();
    if (m[id] === idx) return;
    m[id] = idx;
    localStorage.setItem(PAGE_MEM_KEY, JSON.stringify(m));
  } catch (e) { }
}
async function selectFile(id, autoStart = true) {
  const changed = state.current !== id;
  /* 切换前先把当前文件停在哪一页记下来，切回来时自动恢复 */
  if (changed && state.current && state.result && state.result.pages) {
    memSetPage(state.current, state.page);
  }
  state.current = id; state.result = null;
  undoState();              /* 换文件先把可撤销步数刷成这个文件的 */
  state.page = changed ? memGetPage(id) : state.page;
  state.lowOnly = false;   /* 换文件时退出「只看待确认」，否则新文件可能整页空白 */
  state.previewFor = null; state.hits = []; state.hitIdx = -1; state.lastQuery = '';
  const sh = $('#searchHits'); if (sh) sh.hidden = true;
  const f = state.files.find(x => x.id === id);
  $('#topFileName').textContent = f ? f.name : '未选择文件';
  $('#pageInput').value = 1;
  $('#pageTotal').textContent = '/ 1';
  $('#pageWrap').style.display = 'none';
  $('#pageImg').removeAttribute('src');
  $('#pageStrip').hidden = true;          /* 换文件先清空连续滚动视图，避免残留上一份文档 */
  $('#pageStrip').innerHTML = '';
  $('#pageStrip').dataset.for = '';
  $('#boxLayer').innerHTML = '';
  $('#viewerEmpty').hidden = false;
  $('#viewerEmpty').innerHTML = '<div class="empty-icon">▤</div><p>正在加载…</p><small>页面预览稍后显示</small>';
  $('#resultDoc').hidden = true;
  $('#mdBook').hidden = true;
  $('#triBook').hidden = true;
  $('#codeView').hidden = true;
  $('#resultEmpty').hidden = false;
  $('#resultEmpty').innerHTML = '<div class="empty-icon">✦</div><p>正在加载解析结果…</p><small></small>';
  $('#chips').hidden = true;
  renderFiles();
  if (!f) return;
  const job = jobFor(id) || { status: f.job_status, percent: f.percent };
  state.lastJobStatus[id] = job.status || 'idle';
  if (job.status === 'running' || job.status === 'queued') {
    updateRunCard(job); maybeLoadPreview();
    return;
  }
  if (changed) updateRunCard(null);
  try {
    const r = await api('/api/result/' + id);
    const np = (r && r.pages && r.pages.length) || 0;
    if (np) state.page = Math.min(np - 1, Math.max(0, state.page | 0));
    setResult(r); renderAll();
    await loadNoiseKeys();            /* 噪声标记：让右侧区块能显示/取消 */
    await loadStarKeys();             /* 星标：块上显示 ★/☆，与「下载」按钮上的条数 */
    renderChips();                    /* 噪声键到位后再算一次「待确认」，否则噪声块会被算进去 */
    renderResultTab();
    xlLoadPending();                  /* 跨页待定：全书还有几处没定接不接 */
    undoState();                      /* 换文件后刷新可撤销步数 */
    if (changed && state.page > 0) toast(`已回到上次看到的第 ${state.page + 1} 页`, 2000);
  } catch (e) {
    updateRunCard(null);
    if (job.status === 'error') { showParseError(job.error || '上次解析失败'); return; }
    if (autoStart) { await startParse(id, false); return; }
    $('#resultEmpty').innerHTML = '<div class="empty-icon">✦</div><p>这个文件还没有解析结果</p><button class="mini-btn primary" id="btnStartParse">开始解析</button>';
    $('#resultEmpty').hidden = false;
    state.result = null;                    /* 没解析的文档：收起「锁定/可编辑」，别装作能改 */
    try { syncLockBtn(); } catch (e) { }
    const b = $('#btnStartParse');
    if (b) b.onclick = () => startParse(id, false);
  }
}
function resetView() {
  state.result = null; state.current = null; state.previewFor = null;
  state.hits = []; state.hitIdx = -1;
  $('#topFileName').textContent = '未选择文件';
  $('#pageImg').removeAttribute('src');
  $('#boxLayer').innerHTML = '';
  $('#pageWrap').style.display = 'none';
  $('#viewerEmpty').hidden = false;
  $('#viewerEmpty').innerHTML = '<div class="empty-icon">▤</div><p>上传图片或 PDF，开始解析</p><small>支持拖拽文件到窗口任意位置，也支持 Ctrl+V 粘贴图片</small>';
  $('#resultDoc').hidden = true; $('#mdBook').hidden = true; $('#triBook').hidden = true; $('#codeView').hidden = true;
  $('#resultEmpty').hidden = false;
  $('#resultEmpty').innerHTML = '<div class="empty-icon">✦</div><p>解析结果会显示在这里</p><small>点击右侧文本块可定位到左侧原图对应区域</small>';
  $('#runCard').hidden = true;
  $('#pageInput').value = 1; $('#pageTotal').textContent = '/ 1'; $('#zoomLabel').textContent = '100%';
  syncPager();
  $('#footInfo').textContent = '就绪'; $('#tabStatus').textContent = '';
  $('#chips').hidden = true; $('#thumbs').hidden = true;
  try { syncLockBtn(); } catch (e) { }
  renderFiles();
}
function showParseError(err) {
  $('#runCard').hidden = true;
  $('#resultDoc').hidden = true; $('#mdBook').hidden = true; $('#triBook').hidden = true; $('#codeView').hidden = true;
  $('#resultEmpty').hidden = false;
  $('#resultEmpty').innerHTML = `<div class="empty-icon">!</div><p>解析失败</p><small>${esc(err || '未知错误')}</small>`;
  state.result = null;                      /* 失败就别留着上一个文件的结果，锁定开关也跟着收起来 */
  try { syncLockBtn(); } catch (e) { }
  $('#viewerEmpty').innerHTML = '<div class="empty-icon">▤</div><p>上传图片或 PDF，开始解析</p><small>支持拖拽文件到窗口任意位置，也支持 Ctrl+V 粘贴图片</small>';
  $('#tabStatus').textContent = '失败';
}

/* ---------------- progress / queue ---------------- */
function updateRunCard(job) {
  const card = $('#runCard');
  if (!job || (job.status !== 'running' && job.status !== 'queued')) { card.hidden = true; $('#runBar').classList.remove('stalled'); return; }
  card.hidden = false;
  if (!state.result) $('#resultEmpty').hidden = true;
  const pct = job.status === 'queued' ? 0 : (job.percent || 0);
  $('#runBar').style.width = pct + '%';
  if (state.pctAt == null || state.pctVal !== pct) { state.pctVal = pct; state.pctAt = Date.now(); }
  const idle = Date.now() - state.pctAt;
  $('#runBar').classList.toggle('stalled', job.status === 'running' && idle > 5000);
  $('#runPct').textContent = job.status === 'queued' ? '排队中' : pct + '%';
  $('#runTitle').textContent = job.status === 'queued'
    ? `排队等待（第 ${job.position || '?'} 位）` : '正在解析';
  const bits = [job.stage];
  if (job.status === 'running' && job.total > 1) bits.push(`第 ${job.page || 0} / ${job.total} 页`);
  if (job.elapsed) bits.push(`${job.elapsed}s`);
  $('#runStage').textContent = bits.filter(Boolean).join(' · ');
  $('#btnStop').hidden = false;
}
function updateQueueBadge() {
  const n = state.jobs.filter(j => j.status === 'running' || j.status === 'queued').length;
  const b = $('#queueBadge');
  b.hidden = !n; b.textContent = n;
  $('#btnQueue').classList.toggle('active', !!n);
}
async function tick() {
  if (state.tickBusy) return;
  state.tickBusy = true;
  try {
    const d = await api('/api/jobs');
    state.jobs = d.items || [];
  } catch (e) {
    state.tickBusy = false;
    return;
  }
  updateQueueBadge();
  updateFileProgress();
  if (!$('#queueMask').hidden) renderQueue();

  const cur = state.current ? jobFor(state.current) : null;
  if (cur) {
    if (cur.status !== 'done') updateRunCard(cur);
    if (cur.status === 'running') maybeLoadPreview();
    const prev = state.lastJobStatus[cur.id];
    if (prev && prev !== cur.status) {
      if (cur.status === 'done') {
        updateRunCard(null);
        await loadFiles();
        try { setResult(await api('/api/result/' + cur.id)); renderAll(); } catch (e) { }
        toast(`解析完成${cur.elapsed ? ' · ' + cur.elapsed + 's' : ''}`);
      } else if (cur.status === 'error') {
        showParseError(cur.error); await loadFiles();
        toast('解析失败：' + (cur.error || '未知错误'), 3600);
      } else if (cur.status === 'cancelled') {
        updateRunCard(null); await loadFiles(); showParseError('已停止解析');
        $('#tabStatus').textContent = '已停止';
      }
    }
    state.lastJobStatus[cur.id] = cur.status;
  } else if (state.current) {
    updateRunCard(null);

  }
  /* 首屏偶尔会赶上服务刚启动、/api/files 尚未就绪，列表空着又不会自愈 —— 这里每 6s 兜底重取一次 */
  if (!state.files.length) {
    state.emptyTicks = (state.emptyTicks || 0) + 1;
    if (state.emptyTicks % 5 === 1) { loadFiles().catch(() => { }); }
  } else { state.emptyTicks = 0; }
  state.tickBusy = false;
}
function renderQueue() {
  const box = $('#queueList');
  const items = state.jobs || [];
  const running = items.filter(j => j.status === 'running').length;
  const queued = items.filter(j => j.status === 'queued').length;
  $('#queueSummary').textContent = items.length ? `进行中 ${running} · 排队 ${queued} · 共 ${items.length}` : '';
  if (!items.length) {
    box.innerHTML = '<div class="list-empty">暂无任务<br><small>上传文件或点「解析」后会出现在这里</small></div>';
    return;
  }
  const label = { running: '解析中', queued: '排队中', done: '已完成', error: '失败', cancelled: '已取消', idle: '待处理' };
  box.innerHTML = items.map(j => {
    const pct = j.status === 'queued' ? 0 : (j.percent || 0);
    const sub = j.status === 'running' ? `${j.stage} · ${j.page}/${j.total || '?'} 页 · ${pct}%`
      : j.status === 'queued' ? `排队第 ${j.position || '?'} 位`
        : j.status === 'error' ? esc(j.error || '失败')
          : j.status === 'done' ? `完成 · ${j.elapsed || 0}s`
            : j.stage || label[j.status] || '';
    return `<div class="q-row" data-id="${j.id}">
      <span class="q-dot ${j.status}"></span>
      <div class="q-main">
        <div class="q-name" title="${esc(j.name)}">${esc(j.name)}</div>
        <div class="q-meta">${sub}</div>
        <div class="q-bar"><i style="width:${pct}%"></i></div>
      </div>
      <div class="q-acts">
        ${j.status === 'running' || j.status === 'queued' ? '<button data-act="cancel">取消</button>' : ''}
        ${j.status === 'error' || j.status === 'cancelled' ? '<button data-act="retry">重试</button>' : ''}
        <button data-act="open">查看</button>
        ${j.status === 'running' || j.status === 'queued' ? '' : '<button data-act="forget">移除</button>'}
      </div>
    </div>`;
  }).join('');
}
async function queueAction(act, id) {
  if (act === 'open') { $('#queueMask').hidden = true; return selectFile(id); }
  try {
    if (act === 'cancel') { await api(`/api/jobs/${id}/cancel`, { method: 'POST' }); toast('已请求停止'); }
    if (act === 'retry') { await api(`/api/jobs/${id}/retry`, { method: 'POST' }); toast('已重新排队'); }
    if (act === 'forget') { await api(`/api/jobs/${id}`, { method: 'DELETE' }); }
    const d = await api('/api/jobs'); state.jobs = d.items || [];
    updateQueueBadge(); renderQueue();
  } catch (e) { toast(e.message); }
}

/* ---------------- parsing ---------------- */
async function startParse(id, force) {
  const j = jobFor(id);
  if (j && (j.status === 'running' || j.status === 'queued')) { toast('该文件已在队列中'); return; }
  try {
    const r = await api('/api/parse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, force: !!force })
    });
    if (r.status === 'done') { await loadResult(true); toast('已载入缓存结果'); return; }
    if (state.current === id) {
      state.lastJobStatus[id] = 'queued';
      updateRunCard({ status: 'queued', position: r.position, stage: '排队中' });
    }
    toast(r.position ? `已加入队列（第 ${r.position} 位）` : '已开始解析');
    tick();
  } catch (e) { toast('启动失败：' + e.message); }
}
async function loadResult(silent) {
  if (!state.current) return;
  try {
    setResult(await api('/api/result/' + state.current));
    renderAll();
  } catch (e) { if (!silent) toast('结果读取失败'); }
}
function maybeLoadPreview() {
  const id = state.current;
  if (!id || state.previewFor === id) return;
  const probe = new Image();
  probe.onload = () => {
    if (state.current !== id) return;
    state.previewFor = id;
    $('#pageImg').src = probe.src;
    $('#viewerEmpty').hidden = true;
    $('#pageWrap').style.display = 'block';
    applyZoom();
  };
  probe.onerror = () => { };
  probe.src = `/api/page/${id}/0`;
}

/* ---------------- rendering ---------------- */
function currentPage() { return state.result && state.result.pages ? state.result.pages[state.page] : null; }
/* 首页/上一页/下一页/末页 在到边界时置灰，避免点了没反应还以为坏了 */
function syncPager() {
  const n = state.result && state.result.pages ? state.result.pages.length : 0;
  const atFirst = !n || state.page <= 0;
  const atLast = !n || state.page >= n - 1;
  $('#btnFirst').disabled = atFirst;
  $('#btnPrev').disabled = atFirst;
  $('#btnNext').disabled = atLast;
  $('#btnLast').disabled = atLast;
}
function renderAll() {
  if (!state.result) return;
  const p = currentPage();
  $('#pageInput').value = state.page + 1;
  $('#pageTotal').textContent = '/ ' + state.result.pages.length;
  syncPager();
  const rf = p && p.repeat_fixed ? ` · 已折叠 ${p.repeat_fixed} 处重复字` : '';
  $('#footInfo').textContent = `${state.result.pages.length} 页 · ${p ? p.blocks.length : 0} 个区块 · ${p ? p.boxes.length : 0} 个版面框${rf}`;
  if (rf) $('#footInfo').title = '该页有连续重复字被自动折叠（原文另存为 page_N.raw.md）';
  const _cr = String(state.result.created || '');
  const _crShort = _cr.replace(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2}).*$/, '$2-$3 $4');
  $('#tabStatus').textContent = _cr ? `解析完成 ${_crShort}` : '解析完成';
  $('#tabStatus').title = _cr ? `解析完成 · ${_cr}` : '解析完成';
  renderImage(); renderChips(); renderBoxes(); renderThumbs(); renderResultTab();
  try { paintPageRot(); } catch (e) { }      /* 换文件 / 换页时，让「旋转当前页」按钮跟上这一页的角度 */
}
function renderImage() {
  const img = $('#pageImg'), p = currentPage();
  if (!state.result || !p) return;
  if (state.strip) { stripShow(); return; }          /* 连续滚动模式 */
  img.onerror = () => {
    $('#pageWrap').style.display = 'none';
    $('#viewerEmpty').hidden = false;
    $('#viewerEmpty').innerHTML = '<div class="empty-icon">▤</div><p>本页预览生成中…</p><small>稍后切换一次页面即可看到</small>';
  };
  img.src = `/api/page/${state.current}/${state.page}`;
  $('#viewerEmpty').hidden = true;
  $('#pageWrap').style.display = 'block';
  img.onload = () => { try { applyZoom(); } catch (e) { } };   /* 图加载完再按尺寸算旋转布局 */
  applyZoom();
  state.previewFor = state.current;
}

/* ---------------- 原图连续滚动 ---------------- */
const STRIP_AHEAD = 2;
function buildStrip() {
  const strip = $('#pageStrip');
  if (!strip || !state.result) return;
  const n = state.result.pages.length;
  const html = [];
  for (let i = 0; i < n; i++) {
    const p = state.result.pages[i];
    const ar = (p && p.width && p.height) ? `${p.width}/${p.height}` : '1123/1521';
    html.push(`<div class="strip-page" data-i="${i}" style="aspect-ratio:${ar}">`
      + `<div class="strip-ph">第 ${i + 1} 页</div>`
      + `<img alt="P${i + 1}" data-i="${i}">`
      + `<div class="strip-box"></div><span class="strip-no">${i + 1}</span></div>`);
  }
  strip.innerHTML = html.join('');
  strip.dataset.for = state.current;
  strip.hidden = false;
  stripMeasure();
}
function stripLoad(idx) {
  const strip = $('#pageStrip');
  if (!strip || !state.result) return;
  const n = state.result.pages.length;
  const from = Math.max(0, idx - STRIP_AHEAD), to = Math.min(n - 1, idx + STRIP_AHEAD);
  strip.querySelectorAll('.strip-page').forEach(el => {
    const i = +el.dataset.i;
    if (i < from || i > to) return;
    const im = el.querySelector('img');
    if (im.dataset.src) return;
    im.dataset.src = '1';
    im.src = `/api/page/${state.current}/${i}`;
    im.onload = () => { const ph = el.querySelector('.strip-ph'); if (ph) ph.remove(); };
  });
}
function stripMeasure() {
  const strip = $('#pageStrip');
  if (!strip) return;
  const tops = [];
  strip.querySelectorAll('.strip-page').forEach(el => tops.push(el.offsetTop));
  state.stripTops = tops;
}
function stripMark() {
  const strip = $('#pageStrip');
  if (!strip) return;
  strip.querySelectorAll('.strip-page').forEach(el => el.classList.toggle('cur', +el.dataset.i === state.page));
}
function stripScrollTo(idx) {
  const strip = $('#pageStrip'), c = $('#viewerScroll');
  if (!strip || !c || !strip.children.length) return;
  const top = (state.stripTops[idx] || 0) - 6;
  if (Math.abs(c.scrollTop - top) < 10) return;
  state.stripScrolling = true;
  c.scrollTo({ top, behavior: 'auto' });
  setTimeout(() => { state.stripScrolling = false; }, 60);
}
function stripShow() {
  const strip = $('#pageStrip');
  if (!strip) return;
  if (!state.result) return;
  if (strip.dataset.for !== state.current || !strip.children.length) buildStrip();
  strip.hidden = false;
  $('#pageWrap').style.display = 'none';
  $('#viewerEmpty').hidden = true;
  strip.style.width = (state.zoom * 100) + '%';
  stripLoad(state.page);
  stripMark();
  stripMeasure();
  stripScrollTo(state.page);
  renderBoxes();
  $('#zoomLabel').textContent = Math.round(state.zoom * 100) + '%';
  state.previewFor = state.current;
}
/* 滚动时判定当前页：选「在视口里露出面积最大」的那一页（实时量 rect，
   不依赖缓存的 offsetTop）。整页图一旦占据画面主体，页码/解析结果立刻跟上，
   不会因为上一页剩个尾巴就停在上一页。 */
function stripOnScroll() {
  if (!state.strip || !state.result) return;
  const strip = $('#pageStrip'), c = $('#viewerScroll');
  if (!strip || strip.hidden) return;
  const els = strip.querySelectorAll('.strip-page');
  if (!els.length) return;
  const cr = c.getBoundingClientRect();
  const vTop = cr.top, vBot = cr.top + c.clientHeight;
  let idx = 0, best = -1;
  for (let i = 0; i < els.length; i++) {
    const r = els[i].getBoundingClientRect();
    if (r.top > vBot) break;                       /* 后面的页还没进视口 */
    const ov = Math.min(r.bottom, vBot) - Math.max(r.top, vTop);
    if (ov > best) { best = ov; idx = i; }          /* 露出最多的页胜出 */
  }
  if (idx === state.page) return;
  state.page = idx;
  memSetPage(state.current, idx);
  state.hl = null;
  $('#pageInput').value = idx + 1;
  const p = state.result.pages[idx];
  const rf = p && p.repeat_fixed ? ` · 已折叠 ${p.repeat_fixed} 处重复字` : '';
  $('#footInfo').textContent = `${state.result.pages.length} 页 · ${p ? p.blocks.length : 0} 个区块 · ${p ? p.boxes.length : 0} 个版面框${rf}`;
  stripMeasure();                          /* 顺手刷新缓存的位置，供定位/点击跳页使用 */
  stripLoad(idx);
  stripMark();
  if (state.tab === 'md') {                /* Markdown 页：左边翻到哪，右边就滚到哪 */
    try { mdMarkPage(); mdScrollToPage(idx); } catch (e) { }
  } else if (state.tab === 'tri') {         /* 三栏对照：两栏都滚到这一页 */
    try { triMark(); triScrollToPage(idx); triPlan(idx); } catch (e) { }
  } else {
    $('#resultScroll').scrollTop = 0;
  }
  renderChips(); renderBoxes(); renderResultTab(); renderThumbs();
  try { paintPageRot(); } catch (e) { }   /* 连续滚动翻页时，「旋转当前页」按钮也要跟着更新 */
}
function applyZoom() {
  const w = $('#pageWrap'), img = $('#pageImg'), bl = $('#boxLayer');
  const s = $('#pageStrip');
  $('#zoomLabel').textContent = Math.round(state.zoom * 100) + '%';
  try { paintPageRot(); } catch (e) { }
  if (s) { s.style.width = (state.zoom * 100) + '%'; }
  if (!w) return;
  const deg = pageRotGet();
  if (!deg) {                                  /* 0°：完全走原来的百分比布局 */
    w.style.width = (state.zoom * 100) + '%';
    w.style.height = '';
    if (img) { img.style.width = ''; img.style.height = ''; img.style.transform = ''; img.style.transformOrigin = ''; }
    if (bl) {
      bl.style.transform = ''; bl.style.transformOrigin = '';
      bl.style.width = ''; bl.style.height = '';
      bl.style.left = ''; bl.style.top = ''; bl.style.right = ''; bl.style.bottom = '';
    }
    if (state.strip && s && !s.hidden) { try { stripMeasure(); stripScrollTo(state.page); } catch (e) { } }
    return;
  }
  const sc = $('#viewerScroll');
  if (!sc || !img || !img.naturalWidth) return;
  const availW = Math.max(80, sc.clientWidth - 36);
  const availH = Math.max(80, sc.clientHeight - 36);
  const a = img.naturalWidth / img.naturalHeight;
  const swap = (deg % 180) !== 0;               /* 90 / 270：长宽互换 */
  let uW;
  if (swap) uW = Math.min(availH, availW * a) * state.zoom;
  else uW = Math.min(availW, availH * a) * state.zoom;
  const uH = uW / a;
  w.style.width = (swap ? uH : uW) + 'px';
  w.style.height = (swap ? uW : uH) + 'px';
  img.style.width = uW + 'px'; img.style.height = uH + 'px';
  img.style.transformOrigin = '50% 50%';
  if (bl) {
    bl.style.left = '0'; bl.style.top = '0'; bl.style.right = 'auto'; bl.style.bottom = 'auto';
    bl.style.width = uW + 'px'; bl.style.height = uH + 'px';
    bl.style.transformOrigin = '50% 50%';
  }
  const t = swap ? `translate(${(uH - uW) / 2}px,${(uW - uH) / 2}px) rotate(${deg}deg)` : `rotate(${deg}deg)`;
  img.style.transform = t;
  if (bl) bl.style.transform = t;
  if (state.strip && s && !s.hidden) { try { stripMeasure(); stripScrollTo(state.page); } catch (e) { } }
}
/* ---------- 解析结果「放大缩小」：和左边原图一个手感 ---------- */
function applyResZoom() {
  const z = Math.max(0.7, Math.min(2.2, +(state.resZoom || 1)));
  state.resZoom = z;
  const doc = $('#resultDoc'), code = $('#codeView'), mb = $('#mdBook');
  if (doc) doc.style.zoom = (z === 1 ? '' : z);
  if (code) code.style.zoom = (z === 1 ? '' : z);
  if (mb) mb.style.zoom = (z === 1 ? '' : z);
  const tb = $('#triBook');
  if (tb) tb.style.zoom = (z === 1 ? '' : z);
  /* 译文栏有自己独立的一套缩放（state.trZoom），这里不再管 #trBook */
  const lb = $('#resZoomLabel');
  if (lb) lb.textContent = Math.round(z * 100) + '%';
  try { localStorage.setItem('reszoom', String(z)); } catch (e) { }
}
function resZoomStep(d) {
  state.resZoom = Math.round(((state.resZoom || 1) + d) * 100) / 100;
  applyResZoom();
}
/* ---------- 译文栏自己的放大缩小：Ctrl+滚轮只缩这一栏，不动原图和解析结果 ---------- */
function applyTrZoom() {
  const z = Math.max(0.7, Math.min(2.2, +(state.trZoom || 1)));
  state.trZoom = z;
  const b = $('#trBook');
  if (b) b.style.zoom = (z === 1 ? '' : z);
  const lb = $('#trZoomLabel');
  if (lb) lb.textContent = Math.round(z * 100) + '%';
  try { localStorage.setItem('trzoom', String(z)); } catch (e) { }
}
function trZoomStep(d) {
  state.trZoom = Math.round(((state.trZoom || 1) + d) * 100) / 100;
  applyTrZoom();
}
/* ---------- 解析结果 ↔ 原图 同步滚动 ----------
   结果区显示的是「当前页」的全部块，块上带 data-bbox，所以能算准：
   滚结果 → 原图把这一段挪到视口 1/3 处；滚原图 → 结果把这一段挪到顶部。
   两个方向互相驱动时要防打架，用一个短锁（谁发起的就锁 140ms）。 */
const RSS = { lock: '', timer: 0, pageAt: 0, lastPage: -1 };
const SYNC_ANCHOR = 0.22;      /* 同步时把「这一段」放在视口靠上的位置，读起来不跳 */
function rssPageEl() {
  if (state.strip) return $('#pageStrip .strip-page[data-i="' + state.page + '"]');
  const w = $('#pageWrap');
  return (w && w.style.display !== 'none') ? w : null;
}
function rssLock(src) {
  RSS.lock = src;
  clearTimeout(RSS.timer);
  RSS.timer = setTimeout(function () { RSS.lock = ''; }, 140);
}
function rssBlockTop(el, p) {
  const bb = String(el.getAttribute('data-bbox') || '').split(',').map(Number);
  if (bb.length < 4 || !isFinite(bb[1])) return null;
  return Math.min(1, Math.max(0, bb[1] / p.height));
}
function rssResToViewer() {
  if (!state.syncScroll || !state.result) return;
  if (RSS.lock === 'viewer') return;
  if (Date.now() - RSS.pageAt < 260) return;         /* 刚换页、结果区被归零，别把原图拽回去 */
  try { if (pageRotGet() !== 0) return; } catch (e) { }   /* 转正的页面 1:1 对不上，跳过 */
  const rs = $('#resultScroll'), vc = $('#viewerScroll');
  const p = currentPage();
  if (!rs || !vc || !p || !(p.height > 0)) return;
  const els = $$('#resultDoc .rblock');
  if (!els.length) return;
  /* 用视口坐标找「顶上第一个还没滚过去的块」：块里 offsetParent 不一定是结果容器 */
  const rsTop = rs.getBoundingClientRect().top;
  let cur = null;
  for (let i = 0; i < els.length; i++) {
    const r0 = els[i].getBoundingClientRect();
    if (r0.bottom > rsTop + 12) { cur = els[i]; break; }
  }
  if (!cur) cur = els[els.length - 1];
  const frac = rssBlockTop(cur, p);
  if (frac === null) return;
  const el = rssPageEl();
  if (!el) return;
  const r = el.getBoundingClientRect(), vr = vc.getBoundingClientRect();
  if (!r.height || r.height <= vc.clientHeight) return;    /* 整页放得下就不用滚 */
  const wantY = r.top + r.height * frac;
  const cand = vc.scrollTop + (wantY - (vr.top + vc.clientHeight * SYNC_ANCHOR));
  const a = vc.scrollTop + (r.top - vr.top), b = vc.scrollTop + (r.bottom - vr.bottom);
  const lo = Math.min(a, b), hi = Math.max(a, b);
  const val = Math.max(lo, Math.min(hi, cand));
  if (Math.abs(val - vc.scrollTop) < 2) return;
  rssLock('res');
  vc.scrollTop = val;
}
function rssViewerToRes() {
  if (!state.syncScroll || !state.result || state.strip) return;   /* 连续滚动下翻页本来就跟着走 */
  if (RSS.lock === 'res') return;
  if (Date.now() - RSS.pageAt < 260) return;
  try { if (pageRotGet() !== 0) return; } catch (e) { }
  const rs = $('#resultScroll'), vc = $('#viewerScroll');
  const p = currentPage();
  if (!rs || !vc || !p || !(p.height > 0)) return;
  const el = rssPageEl();
  if (!el) return;
  const r = el.getBoundingClientRect(), vr = vc.getBoundingClientRect();
  if (!r.height || r.height <= vc.clientHeight) return;
  /* 原图视口「靠上那一行」的页面坐标 → 找盖住它的那一段（找不到就取最近的一段） */
  const frac = Math.min(1, Math.max(0, (vr.top + vc.clientHeight * SYNC_ANCHOR - r.top) / r.height));
  const y = frac * p.height;
  let best = null, bestD = Infinity;
  $$('#resultDoc .rblock').forEach(function (e) {
    const bb = String(e.getAttribute('data-bbox') || '').split(',').map(Number);
    if (bb.length < 4 || !isFinite(bb[1]) || !isFinite(bb[3])) return;
    const d = (y >= bb[1] && y <= bb[3]) ? -1 : Math.min(Math.abs(bb[1] - y), Math.abs(bb[3] - y));
    if (d < bestD) { bestD = d; best = e; }
  });
  if (!best) return;
  const br = best.getBoundingClientRect(), rsr = rs.getBoundingClientRect();
  const want = rs.scrollTop + (br.top - rsr.top) - rs.clientHeight * 0.15;
  const val = Math.max(0, Math.min(rs.scrollHeight - rs.clientHeight, want));
  if (Math.abs(val - rs.scrollTop) < 6) return;
  rssLock('viewer');
  rs.scrollTop = val;
}

/* ---------- 旋转当前页（只看图：不改识别文字、不动导出；主视图与校对中心共用一份设置） ---------- */
function pageRotGet(page) {
  if (page === undefined || page === null) page = state.page;
  try {
    const d = parseInt(localStorage.getItem('pagerot:' + state.current + ':' + page), 10) || 0;
    return ((d % 360) + 360) % 360;
  } catch (e) { return 0; }
}
function pageRotSet(deg, page) {
  if (page === undefined || page === null) page = state.page;
  const d = ((parseInt(deg, 10) || 0) % 360 + 360) % 360;
  try {
    if (d) localStorage.setItem('pagerot:' + state.current + ':' + page, d);
    else localStorage.removeItem('pagerot:' + state.current + ':' + page);
  } catch (e) { }
  let switched = false;
  if (d && state.strip) {                       /* 连续滚动里铺着 288 张图，转不好看：先切回单页 */
    const c = $('#chkScroll');
    if (c) { c.checked = false; c.dispatchEvent(new Event('change')); switched = true; }
  }
  paintPageRot();
  try { applyZoom(); } catch (e) { }
  try { rvFitImg(); } catch (e) { }             /* 校对中心开着就一起转 */
  const msg = d ? `第 ${page + 1} 页已转到 ${d}°（只影响看图，识别文字和导出都不变）` : `第 ${page + 1} 页已转回原样`;
  toast(switched ? msg + '；连续滚动不便旋转，已切到单页看' : msg, switched ? 3400 : 2600);
}
function paintPageRot(page) {
  const d = pageRotGet(page);
  const m = $('#pageRotMenu');
  if (m) Array.from(m.querySelectorAll('.rot-item')).forEach(x => x.classList.toggle('on', +x.dataset.rot === d && !!d));
  ['#btnPageRot', '#rvBtnRot'].forEach(sel => {
    const b = $(sel); if (!b) return;
    const short = sel === '#rvBtnRot';
    b.textContent = d ? (short ? `⟳ ${d}°` : `⟳ 当前页 ${d}°`) : (short ? '⟳ 旋转' : '⟳ 旋转当前页');
    b.classList.toggle('on', !!d);
  });
}
function bindPageRot() {
  const menu = $('#pageRotMenu');
  if (!menu) return;
  let anchor = null;
  const close = () => { menu.hidden = true; anchor = null; };
  const open = btn => {
    anchor = btn;
    paintPageRot();
    menu.hidden = false;
    
    const r = btn.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, r.left)) + 'px';
    menu.style.top = Math.max(8, Math.min(innerHeight - menu.offsetHeight - 8, r.bottom + 6)) + 'px';
  };
  ['#btnPageRot'].forEach(sel => {
    const b = $(sel); if (!b) return;
    /* 点一下＝就地转 90°（连点 90→180→270→0），角度立刻存下来，下次打开还是这个方向 */
    b.onclick = e => {
      e.stopPropagation();
      if (!state.current) return toast('先选一个文件');
      menu.hidden = true;
      const pg = state.page;
      pageRotSet(pageRotGet(pg) + 90, pg);
    };
    b.oncontextmenu = e => {                 /* 右键＝回到 0° */
      e.preventDefault();
      if (!state.current) return toast('先选一个文件');
      menu.hidden = true;
      if (!pageRotGet(state.page)) return toast(`第 ${state.page + 1} 页本来就是正的`);
      pageRotSet(0, state.page);
    };
  });
  /* 校对中心的旋转按钮仍用菜单（可以填任意角度 / 重置） */
  const rvb = $('#rvBtnRot');
  if (rvb) rvb.onclick = e => {
    e.stopPropagation();
    if (!menu.hidden && anchor === rvb) return close();
    open(rvb);
  };
  Array.from(menu.querySelectorAll('.rot-item')).forEach(it => it.onclick = async e => {
    e.stopPropagation();
    const v = it.dataset.rot;
    close();
    if (!state.current) return toast('先选一个文件');
    /* 在校对中心里点，就转「左边选中的那一条」所在的页；在主视图里点，就转当前页 */
    const rvOpen = !!($('#reviewMask') && !$('#reviewMask').hidden);
    const pg = (rvOpen && RV.items[RV.cur]) ? RV.items[RV.cur].page : state.page;
    if (v === 'reset') return pageRotSet(0, pg);        /* 重置旋转：这一页回到 0° */
    if (v === 'ask') {
      const ans = await askInput({
        title: `旋转第 ${pg + 1} 页`,
        text: '填角度（度数，可以填负的）：90 / 180 / 270 / 45 …；<b>填 0 就是转回原样</b>',
        value: String(pageRotGet(pg)),
      });
      if (ans === null || ans === undefined || String(ans).trim() === '') return;
      if (!/^-?\d{1,3}(\.\d+)?$/.test(String(ans).trim())) return toast('角度要填数字，比如 180 或 -90', 3000);
      return pageRotSet(Math.round(+ans), pg);
    }
    pageRotSet(+v, pg);
  });
  document.addEventListener('click', e => {
    if (menu.hidden) return;
    if (e.target.closest('#pageRotMenu') || e.target.closest('#btnPageRot') || e.target.closest('#rvBtnRot')) return;
    close();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menu.hidden) close(); });
  paintPageRot();
}
function renderChips() {
  const el = $('#chips'), p = currentPage();
  if (!p) { el.hidden = true; return; }
  el.hidden = false;
  const vset = getVerified();
  const counts = {};
  let low = 0, okN = 0;
  /* 噪声块不算待确认，也不占已确认的名额 */
  const _blkMap = new Map();
  (p.blocks || []).forEach(b => { if (b && b.bbox) _blkMap.set(bboxKey(b.bbox), b); });
  const noisy = b => {
    const blk = _blkMap.get(bboxKey(b.coordinate)) || blkOfBox(p, b.coordinate, _blkMap);
    return !!(blk && state.noiseKeys && state.noiseKeys.has(state.page + ':' + String(blk.id)));
  };
  p.boxes.forEach(b => {
    const g = groupOf(b.label); counts[g] = (counts[g] || 0) + 1;
    if ((b.score || 0) < LOW_CONF && !noisy(b)) {
      /* 合并块的确认记录记在块的并集 bbox 上，所以两套 key 都要认 */
      const blk = _blkMap.get(bboxKey(b.coordinate)) || blkOfBox(p, b.coordinate, _blkMap);
      const bkey = blk && blk.bbox ? bboxKey(blk.bbox) : '';
      if (vset.has(bboxKey(b.coordinate)) || (bkey && vset.has(bkey))) okN++; else low++;
    }
  });
  let html = GROUPS.filter(g => counts[g.key]).map(g =>
    `<button class="chip${state.groups.has(g.key) ? ' on' : ''}" data-g="${g.key}">${g.name}<b>${counts[g.key]}</b></button>`
  ).join('') + `<button class="chip low${low ? '' : ' ghost'}${state.lowOnly ? ' on' : ''}" data-g="__low" data-tip="只看本页识别不太确定、还没确认的区块；再点一下回到全部">待确认<b>${low}</b></button>`;
  if (okN) html += `<button class="chip okchip" data-g="__okreset" title="点击清空本页的检查记录">已检查<b>${okN}</b></button>`;
  if (state.lowOnly && low) html += `<button class="chip ghost" data-g="__okall" title="把本页所有待确认区块记成「已检查」">本页全部检查</button>`;
  /* 跨页待定：全书还有几处「上一页没写完、下一页接着写」没定接不接（可在校对工具里关掉这个按钮） */
  let _xp = 0, _xa = 0;   /* 提到 if 外面：下面 chip 的点击回调要用到 */
  if (XL_CHIP_SHOW) {
  const _xs = (XL_PEND.file === state.current) ? (XL_PEND.stat || {}) : {};
  _xp = _xs.count || 0;
  _xa = _xs.auto || 0;
  const _xact = XL_PEND.active && _xp > 0;
  html += `<button class="chip xl${_xp ? '' : ' ghost'}${_xact ? ' on' : ''}" data-g="__xl" data-tip="${_xact
    ? '正在跨页修正：看提示条选「接上」或「不是一段」，用工具条上的「上一个／下一个」往下走；再点这个按钮就退出'
    : _xp
      ? `全书 ${_xp} 处跨页证据不够强、需要你看一眼（另有 ${_xa} 处证据够强，已在「校对工具 → 跨页续接」里可一键接上）。点一下进入跨页修正，再点一下退出`
      : (_xa
        ? `需要你确认的跨页已经没了；还有 ${_xa} 处证据够强，想自动接上去「校对工具 → 跨页续接」点一下`
        : '跨页续接都定完了：想回头改，翻到那一页点提示条上的「断开」')}">跨页待定<b>${_xp}</b></button>`;
  }
  el.innerHTML = html;
  el.querySelectorAll('.chip').forEach(c => c.onclick = async () => {
    const g = c.dataset.g;
    if (g === '__low') {
      state.lowOnly = !state.lowOnly;
    } else if (g === '__xl') {
      if (XL_PEND.active) {            /* 已经在跨页修正里：再点一下就退出 */
        xlSetMode(false);
        toast('已退出跨页修正：重新解析此页、合段回到原位', 3000);
        return;
      }
      if (!_xp) { return toast('跨页续接都定完了：想回头改，翻到那一页点提示条上的「断开」', 3800); }
      xlSetMode(true);                 /* 点一下进入跨页修正，跳到第一处 */
      await xlGoNext(1);
      return;
    } else if (g === '__okreset') {
      const keys = Array.from(getVerified());
      if (keys.length) await markVerified(keys, false);
      return;
    } else if (g === '__okall') {
      const keys = p.boxes.filter(b => (b.score || 0) < LOW_CONF && !vset.has(bboxKey(b.coordinate))
        && !noisy(b))
        .map(b => bboxKey(b.coordinate));
      if (keys.length) await markVerified(keys, true);
      return;
    } else {
      if (state.groups.has(g)) state.groups.delete(g); else state.groups.add(g);
    }
    renderChips(); renderBoxes(); applyBlockFilter();
  });
}
function bboxCover(p, coord) {
  /* 框中心点落在哪个块里 —— 合并块之后 layout 框还是旧的，靠这个把框和块对上 */
  const bb = (coord || []).map(Number);
  if (bb.length < 4) return null;
  const cx = (bb[0] + bb[2]) / 2, cy = (bb[1] + bb[3]) / 2;
  let best = null, area = Infinity;
  (p.blocks || []).forEach(b => {
    if (!((b.merged_orig || []).length > 1)) return;   /* 只给合并块兜底，别把没有归属的框吞进普通块 */
    const q = (b.bbox || []).map(Number);
    if (q.length < 4 || (q[2] - q[0]) < 1 || (q[3] - q[1]) < 1) return;   // 退化 bbox（合成块）不参与
    if (cx < q[0] || cx > q[2] || cy < q[1] || cy > q[3]) return;
    const a = Math.abs((q[2] - q[0]) * (q[3] - q[1]));
    if (a < area) { area = a; best = b; }
  });
  return best;
}
function renderBoxes() {
  const p = currentPage();
  const boxesInStrip = state.strip ? $$('#pageStrip .strip-box') : [];
  boxesInStrip.forEach(b => { b.innerHTML = ''; });
  let layer = $('#boxLayer');
  if (state.strip) {
    const cur = $('#pageStrip .strip-page.cur');
    layer = cur ? cur.querySelector('.strip-box') : null;
    if (layer) layer.innerHTML = '';
  }
  if (layer) layer.innerHTML = '';
  if (!p || !state.showBoxes || !layer) return;
  const W = p.width || 1, H = p.height || 1;
  const vset = getVerified();
  const blkMap = new Map();
  (p.blocks || []).forEach(bb => { if (bb && bb.bbox) blkMap.set(bboxKey(bb.bbox), bb); });
  /* 一个块一个框：合并过的块里会落着多个旧 layout 框，把它们合成一个并集框，
     这样原图上的框和右侧结果块仍是一一对应，点哪边都能互相高亮 */
  const groups = new Map();
  (p.boxes || []).forEach((b, i) => {
    const blk = blkMap.get(bboxKey(b.coordinate)) || bboxCover(p, b.coordinate);
    const gk = blk ? 'b:' + blk.id : 'x:' + i;
    const g = groups.get(gk) || { blk, list: [] };
    g.list.push(b);
    groups.set(gk, g);
  });
  groups.forEach((g) => {
    const blk = g.blk;
    const cs = g.list.map(x => (x.coordinate || []).map(Number)).filter(c => c.length >= 4);
    if (!cs.length) return;
    const coord = [Math.min(...cs.map(c => c[0])), Math.min(...cs.map(c => c[1])),
                   Math.max(...cs.map(c => c[2])), Math.max(...cs.map(c => c[3]))];
    const label = g.list[0].label || '';
    const score = Math.max(...g.list.map(x => x.score || 0));
    const gkey = groupOf(label);
    const raw = score < LOW_CONF;
    const key = bboxKey(coord);
    const blkKey = blk && blk.bbox ? bboxKey(blk.bbox) : key;    /* 确认记录跟着块的真实 bbox 走 */
    const ok = vset.has(key) || vset.has(blkKey);
    const noise = !!(blk && state.noiseKeys && state.noiseKeys.has(state.page + ':' + blk.id));
    const low = raw && !ok && !noise;
    if (state.lowOnly && !low) return;      /* 待确认视图里噪声块不占位 */
    if (!state.groups.has(gkey)) return;
    const [x1, y1, x2, y2] = coord;
    const d = document.createElement('div');
    // 噪声优先：既是噪声又是已确认，也按噪声灰框显示
    d.className = 'lbox' + (noise ? ' noise' : (low ? ' low' : (raw && ok ? ' ok' : '')));
    if (y1 / H < 0.035) d.classList.add('ok-below');
    if (x2 / W > 0.975) d.classList.add('ok-left');
    d.dataset.bbox = coord.join(',');
    d.dataset.bid = blk ? String(blk.id) : '';
    d.title = `${label} · ${score.toFixed(3)}` +
      (noise ? ' · 噪声块' : (raw && ok ? ' · 已记成已检查' : '')) +
      (g.list.length > 1 ? ` · ${g.list.length} 个框已合并` : '');
    d.style.left = (x1 / W * 100) + '%'; d.style.top = (y1 / H * 100) + '%';
    d.style.width = ((x2 - x1) / W * 100) + '%'; d.style.height = ((y2 - y1) / H * 100) + '%';
    d.innerHTML = `<span class="lbox-tag">${esc(label)} ${score.toFixed(2)}${noise ? ' · 噪声' : ''}</span>` +
      (raw ? `<span class="lbox-ok" title="${ok ? '原文已检查，再点一下撤回' : '点一下记成已检查'}">${ok ? '✓' : '☐'}</span>` : '');
    d.onclick = () => highlightByBbox(coord.join(','), true, blk ? blk.id : undefined,
                                      blk ? String(blk.content || '').slice(0, 80) : '');
    const okBtn = d.querySelector('.lbox-ok');
    if (okBtn) okBtn.onclick = ev => { ev.stopPropagation(); markVerified([blkKey], !ok); };
    layer.appendChild(d);
  });
}
function renderThumbs() {
  const rail = $('#thumbs'), list = $('#thList');
  if (!state.result || !state.thumbsOpen) { rail.hidden = true; return; }
  rail.hidden = false;
  const n = state.result.pages.length;
  if (list.dataset.id !== state.current || list.children.length !== n) {
    list.dataset.id = state.current;
    list.innerHTML = Array.from({ length: n }, (_, i) =>
      `<div class="th-item" data-idx="${i}"><img loading="lazy" src="/api/thumb/${state.current}/${i}" alt="p${i + 1}"><span>${i + 1}</span></div>`).join('');
  }
  list.querySelectorAll('.th-item').forEach(x => {
    x.classList.toggle('active', +x.dataset.idx === state.page);
    x.onclick = () => gotoPage(+x.dataset.idx);
  });
  const act = list.querySelector('.th-item.active');
  if (act) {
    const item = act;
    item.scrollIntoView({ block: 'center' });
    setTimeout(() => { if (item.isConnected) item.scrollIntoView({ block: 'center' }); }, 250);
  }
}
/* ---------------- Markdown 页：整本连着排 + 和原图双向同步 ----------------
   后端 /api/markdown/<id> 把整本 Markdown 一次渲染好、按页切成一节一节；
   滚 Markdown → 页码和左边原图跟过去；左边翻页（连续滚动 / 缩略图 / 页码框）→ Markdown 滚到那一页。
   两边互相驱动用一个短锁（谁发起的就锁 220ms），免得来回拽。 */
const MDB = { forId: '', pages: [], loading: false, raw: false };
const MDL = { lock: '', timer: 0 };
try { MDB.raw = localStorage.getItem('mdRaw') === '1'; } catch (e) { }
/* 顶部那个「噪声已隐藏 / 显示噪声」按钮：只在 Markdown 页出现 */
function mdRawSync() {
  const b = $('#btnMdRaw');
  if (!b) return;
  b.hidden = state.tab !== 'md';
  b.classList.toggle('on', !MDB.raw);   /* 文字不动（只换 ✓ / ✕），免得翻英文时变不回去 */
}
function mdLock(src) {
  MDL.lock = src;
  clearTimeout(MDL.timer);
  MDL.timer = setTimeout(function () { MDL.lock = ''; }, 220);
}
function mdBookReset() {
  MDB.forId = ''; MDB.pages = []; MDB.loading = false;
  const b = $('#mdBook');
  if (b) { b.innerHTML = ''; b.dataset.for = ''; }
}
function mdSection(idx) {
  const b = $('#mdBook');
  return b ? b.querySelector('.md-page[data-page="' + (idx + 1) + '"]') : null;
}
function mdMarkPage() {
  const b = $('#mdBook');
  if (!b) return;
  b.querySelectorAll('.md-page').forEach(function (s) {
    s.classList.toggle('cur', +s.dataset.page === state.page + 1);
  });
}
/* Markdown 区滚到某一页：把那一页的页码条贴到顶部 */
function mdScrollToPage(idx) {
  const sec = mdSection(idx), rs = $('#resultScroll');
  if (!sec || !rs) return;
  const want = rs.scrollTop + (sec.getBoundingClientRect().top - rs.getBoundingClientRect().top);
  if (Math.abs(want - rs.scrollTop) < 8) return;
  mdLock('md');
  rs.scrollTop = Math.max(0, want);
}
/* 只换页：重画左边原图 / 框 / 小图，但不碰 Markdown 与结果区的滚动位置 */
function mdSetPage(idx) {
  if (!state.result) return;
  const n = state.result.pages.length;
  idx = Math.min(n - 1, Math.max(0, idx));
  if (idx === state.page) return;
  state.page = idx;
  memSetPage(state.current, idx);
  state.hl = null;
  $('#pageInput').value = idx + 1;
  const p = state.result.pages[idx];
  const rf = p && p.repeat_fixed ? ` · 已折叠 ${p.repeat_fixed} 处重复字` : '';
  $('#footInfo').textContent = `${n} 页 · ${p ? p.blocks.length : 0} 个区块 · ${p ? p.boxes.length : 0} 个版面框${rf}`;
  renderImage(); renderChips(); renderBoxes(); renderThumbs();
  try { paintPageRot(); } catch (e) { }
  mdMarkPage();
}
/* 滚 Markdown → 判断现在读到哪一页 */
function mdOnScroll() {
  if (state.tab !== 'md' || MDL.lock === 'md') return;
  const rs = $('#resultScroll'), book = $('#mdBook');
  if (!rs || !book || book.hidden || !book.children.length) return;
  const secs = book.querySelectorAll('.md-page');
  if (!secs.length) return;
  const line = rs.getBoundingClientRect().top + Math.min(140, Math.max(56, rs.clientHeight * 0.16));
  let idx = 0;
  for (let i = 0; i < secs.length; i++) {
    const r = secs[i].getBoundingClientRect();
    if (r.bottom > line) { idx = i; break; }
    idx = i;
  }
  if (idx === state.page) { mdMarkPage(); return; }
  mdLock('md');
  mdMarkPage();
  mdSetPage(idx);
}
/* 把整本书的 Markdown 排出来（同一本书只排一次；改过字之后会重置） */
function mdBookBuild(cb) {
  const book = $('#mdBook');
  if (!book || !state.current || !state.result) { if (cb) cb(); return; }
  if (MDB.forId === state.current && book.children.length) { mdMarkPage(); if (cb) cb(); return; }
  if (MDB.loading) { if (cb) MDB.after = cb; return; }   /* 正在排：排完再执行这次的回调，别丢掉「滚到这一页」 */
  MDB.loading = true;
  book.innerHTML = '<div class="md-loading">正在把整本 Markdown 排版出来…</div>';
  api('/api/markdown/' + state.current + (MDB.raw ? '?raw=1' : '')).then(function (d) {
    MDB.loading = false;
    MDB.forId = state.current;
    MDB.pages = d.pages || [];
    book.dataset.for = state.current;
    book.innerHTML = MDB.pages.map(function (x) {
      return '<section class="md-page" data-page="' + x.page + '">'
        + '<div class="md-sep"><span>P' + x.page + '</span></div>'
        + (x.html || '<p class="md-blank">（本页没有文字）</p>')
        + '</section>';
    }).join('') || '<div class="md-loading">这本书还没有 Markdown。</div>';
    mdMarkPage();
    try { markWordsInDom('#mdBook .md-page'); } catch (e) { }   /* 命中的术语照样加粗 */
    const after = MDB.after; MDB.after = null;
    if (cb) cb();
    if (after) { try { after(); } catch (e) { } }
  }).catch(function (e) {
    MDB.loading = false;
    MDB.after = null;
    book.innerHTML = '<div class="md-loading err">Markdown 读取失败：' + esc(e.message) + '</div>';
    if (cb) cb();
  });
}

/* ================= 全文翻译：原材料 / 解析结果 / 译文 三栏对照 =================
   打开只排版不翻译；滚到哪一页、在那一页停满 1 秒，才去翻那一页（一段一段译），
   翻完把英文换成中文。不想等就点「强制全文翻译」整本一次翻完（会先弹窗讲清代价）。 */
const TRI = {
  forId: '', pages: 0, tr: {}, pending: {}, queue: [], busy: false,
  lock: 0, off: false, job: '', poll: 0, dwell: 1000, fix: 0,
};
function triReset() {
  Object.keys(TRI.pending).forEach(function (k) { clearTimeout(TRI.pending[k]); });
  TRI.forId = ''; TRI.pages = 0; TRI.tr = {}; TRI.pending = {}; TRI.queue = [];
  TRI.busy = false; TRI.lock = 0; TRI.done = 0;
  const m = $('#triBook'), r = $('#trBook');
  if (m) m.innerHTML = '';
  if (r) r.innerHTML = '';
}
/* 这一页要放进对照栏的块：有文字的正文块，纯图块不要（左边本来就有原图），
   页眉 / 页脚 / 页码 / 书帖签名这类页面家具也一并滤掉（Markdown 页同样规则，两边看起来是同一份正文） */
const TRI_NOISE_LABELS = { number: 1, header: 1, footer: 1, aside_text: 1, reference: 1 };
function triBlocksOf(p, i) {
  return (p.blocks || []).filter(function (b) {
    if (!String(b.content || '').trim()) return false;
    if (b.html && /<img/i.test(String(b.html))) return false;
    if (TRI_NOISE_LABELS[String(b.label || '')]) return false;
    if (state.noiseKeys && state.noiseKeys.has(((i != null ? i : state.page)) + ':' + b.id)) return false;
    return true;
  });
}
/* 段落上挂的两个标记：★ 星标 / ✓ 已检查（人工复核，和解析结果栏、校对中心共用一份数据）。
   bbox 跟着段落一起带出来，复核键就是它——编辑正文后块 id 会变，bbox 反而稳。
   注意：节上的 data-page 是给人看的页码（1 起），接口和 state 里的 page 一律 0 起，
   这里一律收 0 起的页号，显示时再加 1。 */
function triBBoxOf(b) {
  try { return bboxKey((b || {}).bbox); } catch (e) { return ''; }
}
function triPMark(page, b) {
  const bb = triBBoxOf(b);
  let cls = 'tri-p';
  try { if (starHas(page, b.id)) cls += ' star'; } catch (e) { }
  try { if (bb && getVerified(page).has(bb)) cls += ' ok'; } catch (e) { }
  return { cls: cls, bb: bb };
}
function triPOpen(m, b) {
  return '<p class="' + m.cls + '" data-bid="' + esc(String(b.id)) + '" data-bbox="' + esc(m.bb) + '">';
}
function triPageHtml(p, i) {
  const bs = triBlocksOf(p, i);
  return '<section class="tri-page" data-page="' + (i + 1) + '">'
    + '<div class="tri-sep"><span>P' + (i + 1) + '</span></div>'
    + (bs.length ? bs.map(function (b) {
      const m = triPMark(i, b);   /* 接口要 0 起的页号 */
      return triPOpen(m, b) + esc(String(b.content || '').trim()) + '</p>';
    }).join('') : '<p class="tri-blank">（本页没有文字）</p>')
    + '</section>';
}
/* 译文按句拼：跨页同段时只取本页那一截 + 粘接的那一句，免得两页都显示整句 */
function triZhOf(pay) {
  if (!pay) return '';
  const pairs = pay.pairs || [];
  if (!pairs.length) return String(pay.zh || '');
  const xl = pay.xl || null;
  let lo = 0, hi = 99;
  if (xl && xl.mode === 'tail') hi = 1;
  if (xl && xl.mode === 'head') lo = 1;
  return pairs.filter(function (x) {
    const s = +x.seg || 0;
    return s >= lo && s <= hi;
  }).map(function (x) { return String(x.zh || ''); }).join('');
}
function triPageTrHtml(p, i) {
  const bs = triBlocksOf(p, i);
  const got = TRI.tr[i + 1] || {};
  return '<section class="tri-page" data-page="' + (i + 1) + '">'
    + '<div class="tri-sep"><span>P' + (i + 1) + '</span></div>'
    + (bs.length ? bs.map(function (b) {
      const zh = triZhOf(got[String(b.id)]);
      const m = triPMark(i, b);   /* 接口要 0 起的页号 */
      if (!zh) m.cls += ' pending';
      return triPOpen(m, b)
        + (zh ? esc(zh) : esc(String(b.content || '').trim()) + '<span class="tri-nt">待翻译</span>')
        + '</p>';
    }).join('') : '<p class="tri-blank">（本页没有文字）</p>')
    + '</section>';
}
function triBuild(cb) {
  const mid = $('#triBook'), right = $('#trBook');
  if (!mid || !right || !state.current || !state.result) { if (cb) cb(); return; }
  if (TRI.forId === state.current && mid.children.length) { triMark(); try { triPaintMarks(); } catch (e) { } triStat(); if (cb) cb(); return; }
  TRI.forId = state.current;
  const pages = state.result.pages || [];
  TRI.pages = pages.length;
  mid.innerHTML = pages.map(triPageHtml).join('');
  right.innerHTML = pages.map(triPageTrHtml).join('');
  triMark();
  try { triPaintMarks(); } catch (e) { }
  triStat();
  try { markWordsInDom('#triBook .tri-page'); } catch (e) { }
  if (cb) cb();
}
function triMark() {
  const i = state.page + 1;
  [['#triBook'], ['#trBook']].forEach(function (x) {
    const book = $(x[0]);
    if (!book) return;
    Array.prototype.forEach.call(book.querySelectorAll('.tri-page'), function (s) {
      s.classList.toggle('cur', +s.dataset.page === i);
    });
  });
  try { triPaintHi(TRI_HI.page, TRI_HI.bid); } catch (e) { }
}

/* —— 段落级金色标记 + 段落级对齐 ——
   两栏按页对齐只解决「在第几页」，解决不了「这一段对应那一段」：同一页里英文 6 段、
   中文 6 段，段高差得远，滚两下就不知道读到哪了。这里每段都带 data-bid，
   滚到哪段就把另一栏同一段也点成金色（和译文弹窗同一个色），
   并把对面那一段拉到与你相同的阅读线高度。 */
const TRI_HI = { page: 0, bid: '' };
function triPaintHi(page, bid) {
  ['#triBook', '#trBook'].forEach(function (sel) {
    const b = $(sel);
    if (!b) return;
    Array.prototype.forEach.call(b.querySelectorAll('.tri-p'), function (p) {
      const sec = p.closest('.tri-page');
      const on = !!bid && p.dataset.bid === bid && sec && +sec.dataset.page === page;
      p.classList.toggle('hl', !!on);
    });
  });
}
/* 阅读线上那一段（看不看得见都先算，宁可高亮也不要空着） */
function triBidAt(el, book) {
  if (!el || !book) return null;
  const box = el.getBoundingClientRect();
  const line = box.top + Math.min(120, Math.max(48, el.clientHeight * 0.15));
  let best = null, bestD = 1e9;
  Array.prototype.forEach.call(book.querySelectorAll('.tri-p[data-bid]'), function (p) {
    const r = p.getBoundingClientRect();
    if (r.bottom < box.top || r.top > box.bottom) return;          /* 整段在视野外，不算 */
    const d = (r.top <= line && r.bottom >= line) ? -1 : Math.abs(r.top - line);
    if (d < bestD) { bestD = d; best = p; }
  });
  if (!best) return null;
  const sec = best.closest('.tri-page');
  return { page: sec ? +sec.dataset.page : 0, bid: best.dataset.bid || '' };
}
function triPairEl(book, page, bid) {
  if (!book) return null;
  return book.querySelector('.tri-page[data-page="' + page + '"] .tri-p[data-bid="' + bid + '"]');
}
/* 把对面那一栏的同一段拉到相同阅读线高度（差异太小就不动，免得抖） */
function triBringPair(fromEl, fromBook, toEl, toBook, page, bid) {
  const src = triPairEl(fromBook, page, bid);
  const dst = triPairEl(toBook, page, bid);
  if (!src || !dst || !fromEl || !toEl) return;
  const fb = fromEl.getBoundingClientRect(), tb = toEl.getBoundingClientRect();
  const off = src.getBoundingClientRect().top - fb.top;           /* 源段离栏顶多远 */
  const dstTop = dst.getBoundingClientRect().top - tb.top + toEl.scrollTop;
  const want = dstTop - off;                                      /* 对面也放同样的高度 */
  if (Math.abs(want - toEl.scrollTop) < 10) return;
  triLock();
  toEl.scrollTop = Math.max(0, want);
}
/* 拉过去之后版面可能还在回流（译文刚灌进来、字号变化），锁一解开再对一次，
   保证两栏那一段落在同一条阅读线上。只补一次，不会来回弹。 */
function triSettle(fromEl, fromBook, toEl, toBook, page, bid) {
  clearTimeout(TRI.fix);
  TRI.fix = setTimeout(function () {
    try {
      triBringPair(fromEl, fromBook, toEl, toBook, page, bid);
      triPaintHi(page, bid);
    } catch (e) { }
  }, 300);
}
/* 星标 / 已检查 随时会被别处改掉（译文浮窗、校对中心、星标清单都能改），
   所以不只在排版时算一次，改完统一重画一遍这两栏的标记。 */
/* 段尾的小标用真元素而不是伪元素：星标和已检查可能同时存在，一个 ::after 放不下两个内容。
   两个标本身就是开关：鼠标移上去出个 ✕，点一下＝取消星标 / 撤回检查（不用先点段落开按钮）。 */
function triTagSync(p, cls, text, on, kind, tip) {
  let t = null;
  Array.prototype.forEach.call(p.children, function (c) {
    if (c.classList && c.classList.contains('tri-tag') && c.classList.contains(cls)) t = c;
  });
  if (on && !t) {
    t = document.createElement('button');
    t.type = 'button';
    t.className = 'tri-tag ' + cls;
    t.dataset.tag = kind;
    t.title = tip;
    t.textContent = text;
    const bar = p.querySelector('.tri-act');
    if (bar) p.insertBefore(t, bar); else p.appendChild(t);
  }
  if (!on && t) t.remove();
}
function triPaintMarks() {
  ['#triBook', '#trBook'].forEach(function (sel) {
    const b = $(sel);
    if (!b) return;
    Array.prototype.forEach.call(b.querySelectorAll('.tri-p[data-bid]'), function (p) {
      const sec = p.closest('.tri-page');
      const pg = sec ? +sec.dataset.page - 1 : 0;   /* data-page 是 1 起的显示页码，接口要 0 起 */
      let star = false, ok = false, tv = false;
      try { star = starHas(pg, p.dataset.bid); } catch (e) { }
      const bb = p.dataset.bbox || '';
      try { ok = !!bb && getVerified(pg).has(bb); } catch (e) { }
      try { tv = !!bb && getTrv(pg).has(bb); } catch (e) { }
      p.classList.toggle('star', star);
      p.classList.toggle('ok', ok);
      p.classList.toggle('tv', tv);
      triTagSync(p, 'tstar', '★ 已星标', star, 'star', '点一下取消星标（可在「★ 星标」的回收站找回）');
      triTagSync(p, 'tok', '✓ 已检查', false, 'ok', '');   /* 全文翻译页不显示「检查」胶囊 */
      triTagSync(p, 'ttv', '✓ 已核实翻译', tv, 'tv', '点一下退回「未核实翻译」');
    });
  });
  try { triActPaint(); } catch (e) { }
}
/* 点一段弹出小按钮条：☆ 星标 / 未核实翻译（全文翻译页不放「检查」；再点同一段收起来）。
   按钮自己拦事件，免得顺手把段落又点一遍、两栏乱跳。 */
function triActClose() {
  Array.prototype.forEach.call(document.querySelectorAll('.tri-act'), function (n) { n.remove(); });
  Array.prototype.forEach.call(document.querySelectorAll('.tri-p.act'), function (p) { p.classList.remove('act'); });
}
function triActState(bar) {
  const p = bar && bar.closest('.tri-p');
  if (!p) return null;
  const sec = p.closest('.tri-page');
  const pg = sec ? +sec.dataset.page - 1 : 0;   /* data-page 是 1 起的显示页码，接口要 0 起 */
  const bid = p.dataset.bid || '', bb = p.dataset.bbox || '';
  let star = false, ok = false, tv = false;
  try { star = starHas(pg, bid); } catch (e) { }
  try { ok = !!bb && getVerified(pg).has(bb); } catch (e) { }
  try { tv = !!bb && getTrv(pg).has(bb); } catch (e) { }
  return { p: p, page: pg, bid: bid, bb: bb, star: star, ok: ok, tv: tv };
}
function triActPaint() {
  const bar = document.querySelector('.tri-act');
  if (!bar) return;
  const st = triActState(bar);
  if (!st) return;
  const bs = bar.querySelector('[data-act="star"]');
  const bt = bar.querySelector('[data-act="tv"]');
  /* 已经标上的不再在按钮条里重复一遍「取消星标 / 撤回检查」：撤掉就点段尾那个
     「★ 已星标」「✓ 已检查」小标（标本身就是开关）。这里只留还没做的动作。 */
  if (bs) {
    bs.hidden = !!st.star;
    bs.textContent = '☆ 星标';
    bs.classList.toggle('on', false);
    bs.title = '把这一段加进星标，导出星标 PDF 时用';
  }
  /* 译文核实：只对「有外文、该有译文」的段给这颗钮；已经核实过就不在条里重复 */
  if (bt) {
    const can = !!st.bb && !!st.p;
    bt.hidden = !can || !!st.tv;
    bt.disabled = !can;
    bt.textContent = '未核实翻译';
    bt.title = can ? '这段译文我人工核过了：点一下记成「已核实翻译」，整段变绿'
      : '这一块没有坐标，单独标不了';
  }
  /* 都标上了就没有可点的动作：收起按钮条，段尾的小标还在，点它就能撤 */
  const live = [bs, bt].filter(function (b) { return b && !b.hidden; });
  if (!live.length) triActClose();
}
function triActOpen(p) {
  const same = p.querySelector('.tri-act');
  triActClose();
  if (same) return;                     /* 再点同一段＝收起来 */
  const bar = document.createElement('span');
  bar.className = 'tri-act';
  bar.innerHTML = '<button type="button" class="ta-btn" data-act="star">☆ 星标</button>'
    + '<button type="button" class="ta-btn" data-act="tv">未核实翻译</button>';
  p.classList.add('act');
  p.appendChild(bar);
  triActPaint();
  /* 已经星标＋已检查的段：没有可加的动作，条子当场收起就好，不再弹提示
     （标本身就是开关，点段尾的「★ 已星标」「✓ 已检查」就能取消，不必再教一遍） */
}
/* 点星标 / 核实翻译 / 开合按钮条时保住两栏的阅读位置：
   1) 锁住三栏滚动联动一段时间，免得 DOM 高度变化触发 triScrollFrom 去重新对齐；
   2) 以视口阅读线处那一段的上边缘为锚，操作前后偏差多少就补偿多少 scrollTop，保证眼前内容不往上/下跳。 */
function triKeepPlace(fn) {
  if (state.tab !== 'tri') return Promise.resolve().then(fn);
  const mid = $('#resultScroll'), right = $('#trScroll');
  const mb = $('#triBook'), rb = $('#trBook');
  const snap = function (el, book) {
    if (!el || !book) return null;
    const br = el.getBoundingClientRect();
    const line = br.top + Math.min(120, Math.max(48, el.clientHeight * 0.15));
    let best = null, bestD = 1e9;
    Array.prototype.forEach.call(book.querySelectorAll('.tri-p[data-bid]'), function (p) {
      const r = p.getBoundingClientRect();
      if (r.bottom < br.top || r.top > br.bottom) return;
      const d = (r.top <= line && r.bottom >= line) ? -1 : Math.abs(r.top - line);
      if (d < bestD) { bestD = d; best = p; }
    });
    return best ? { el: best, topRel: best.getBoundingClientRect().top - br.top } : null;
  };
  const restore = function (list) {
    list.forEach(function (x) {
      const el = x[0], a = x[2];
      if (!el || !a || !a.el || !a.el.isConnected) return;
      const nowRel = a.el.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const d = nowRel - a.topRel;
      if (Math.abs(d) >= 0.5) el.scrollTop = Math.max(0, el.scrollTop + d);
    });
    TRI.lock = Math.max(TRI.lock, Date.now() + 320);
  };
  triLock();
  TRI.lock = Math.max(TRI.lock, Date.now() + 600);
  const list = [[mid, mb, snap(mid, mb)], [right, rb, snap(right, rb)]];
  let out;
  try { out = fn(); } catch (e) { restore(list); throw e; }
  if (out && typeof out.then === 'function') {
    return out.then(function (v) { restore(list); return v; }, function (e) { restore(list); throw e; });
  }
  restore(list);
  return Promise.resolve(out);
}
async function triActDo(btn) {
  return triKeepPlace(async function () {
    const bar = btn.closest('.tri-act');
    const st = triActState(bar);
    if (!st) return;
    if (btn.dataset.act === 'star') {
      await toggleStar(st.page, st.bid, !st.star);
    } else if (btn.dataset.act === 'tv') {
      if (!st.bb) { toast('这一块没有坐标，单独标不了', 3000); return; }
      await markTrv([st.bb], !st.tv, st.page);
    }
    triPaintMarks();
    try { paintStarUI(); } catch (e) { }
  });
}
/* 直接点段尾那个「★ 已星标」「✓ 已核实翻译」标＝撤掉它（星标进回收站可恢复；全文翻译页不出检查标） */
async function triTagDo(tg) {
  return triKeepPlace(async function () {
    const p = tg.closest('.tri-p');
    if (!p) return;
    const sec = p.closest('.tri-page');
    const pg = sec ? +sec.dataset.page - 1 : 0;
    const bid = p.dataset.bid || '', bb = p.dataset.bbox || '';
    if (tg.dataset.tag === 'star') {
      await toggleStar(pg, bid, false);
    } else if (tg.dataset.tag === 'tv') {
      if (!bb) { toast('这一块没有坐标，单独标不了', 3000); return; }
      await markTrv([bb], false, pg);
    }
    triPaintMarks();
    try { paintStarUI(); } catch (e) { }
  });
}
function triStat(txt) {
  const el = $('#trStat');
  if (!el) return;
  if (txt) { el.textContent = txt; return; }
  if (TRI.job) return;
  el.textContent = '已译 ' + Object.keys(TRI.tr).length + ' / ' + (TRI.pages || 0) + ' 页 · 滚到哪页翻哪页（停 1 秒才开始）';
}
/* 栏内位置：现在读到第几页、在这一页里滚了多少（0~1） */
function triPos(el, book) {
  const secs = book ? book.querySelectorAll('.tri-page') : [];
  if (!el || !secs.length) return { idx: 0, frac: 0 };
  const line = el.getBoundingClientRect().top + Math.min(120, Math.max(48, el.clientHeight * 0.15));
  let idx = 0, frac = 0;
  for (let i = 0; i < secs.length; i++) {
    const r = secs[i].getBoundingClientRect();
    if (r.bottom > line) {
      idx = i;
      frac = Math.min(1, Math.max(0, (line - r.top) / Math.max(1, r.height)));
      break;
    }
    idx = i;
  }
  return { idx: idx, frac: frac };
}
function triApplyPos(el, book, idx, frac) {
  if (!el || !book) return;
  const sec = book.querySelector('.tri-page[data-page="' + (idx + 1) + '"]');
  if (!sec) return;
  const want = el.scrollTop + (sec.getBoundingClientRect().top - el.getBoundingClientRect().top)
    + Math.max(0, Math.min(1, frac)) * sec.getBoundingClientRect().height;
  if (Math.abs(want - el.scrollTop) < 4) return;
  el.scrollTop = Math.max(0, want);
}
function triLock() { TRI.lock = Date.now() + 240; }
function triScrollToPage(idx) {
  const mid = $('#resultScroll'), right = $('#trScroll');
  const mb = $('#triBook'), rb = $('#trBook');
  if (!mid || !mb) return;
  triLock();
  triApplyPos(mid, mb, idx, 0);
  triApplyPos(right, rb, idx, 0);
  triMark();
  /* 刚切过来 / 换页时也先点亮一段，别让两栏都白着 */
  try {
    const seg = triBidAt(mid, mb) || triBidAt(right, rb);
    if (seg) { TRI_HI.page = seg.page; TRI_HI.bid = seg.bid; }
    triPaintHi(TRI_HI.page, TRI_HI.bid);
  } catch (e) { }
}
/* 任一一栏在滚：另一栏跟着，左边原图跟着，再安排这一页的翻译 */
function triScrollFrom(which) {
  if (state.tab !== 'tri' || TRI.lock > Date.now()) return;
  const mid = $('#resultScroll'), right = $('#trScroll');
  const mb = $('#triBook'), rb = $('#trBook');
  const el = which === 'right' ? right : mid;
  const book = which === 'right' ? rb : mb;
  const other = which === 'right' ? mid : right;
  const otherBook = which === 'right' ? mb : rb;
  if (!el || !book) return;
  const pos = triPos(el, book);
  triLock();
  if (pos.idx !== state.page) mdSetPage(pos.idx);
  else triApplyPos(other, otherBook, pos.idx, pos.frac);
  if (pos.idx === state.page) triApplyPos(other, otherBook, pos.idx, pos.frac);
  triMark();
  /* 页对齐之后再对齐段落：点亮两栏同一段，并把对面拉到同一阅读线 */
  const seg = triBidAt(el, book);
  if (seg) { TRI_HI.page = seg.page; TRI_HI.bid = seg.bid; }
  triPaintHi(TRI_HI.page, TRI_HI.bid);
  if (seg) { triBringPair(el, book, other, otherBook, seg.page, seg.bid); triSettle(el, book, other, otherBook, seg.page, seg.bid); }
  triPlan(pos.idx);
}
/* 停满 1 秒才翻：滚走就撤销计时 */
function triPlan(idx) {
  if (TRI.off || !state.result) return;
  Object.keys(TRI.pending).forEach(function (k) {
    if (+k - 1 !== idx) { clearTimeout(TRI.pending[k]); delete TRI.pending[k]; }
  });
  if (TRI.tr[idx + 1] || TRI.pending[idx + 1]) return;
  TRI.pending[idx + 1] = setTimeout(function () {
    delete TRI.pending[idx + 1];
    triQueue(idx);
  }, TRI.dwell);
}
function triQueue(idx) {
  if (TRI.queue.indexOf(idx) < 0) TRI.queue.push(idx);
  triPump();
}
async function triPump() {
  if (TRI.busy || !state.current) return;
  if (TRI.off) { TRI.queue.length = 0; return; }
  if (!TRI.queue.length) return;
  const idx = TRI.queue.shift();
  if (TRI.tr[idx + 1]) return triPump();
  TRI.busy = true;
  triStat('正在翻第 ' + (idx + 1) + ' 页…');
  try {
    const d = await api('/api/translate/page', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: state.current, page: idx })
    });
    triApply(idx, d);
  } catch (e) {
    if (/未开启/.test(String(e.message || ''))) TRI.off = true;
    toast('第 ' + (idx + 1) + ' 页翻译失败：' + e.message, 4200);
  }
  TRI.busy = false;
  triStat();
  triPump();
}
function triApply(idx, d) {
  const pn = idx + 1;
  TRI.tr[pn] = (d && d.blocks) || {};
  const pages = (state.result && state.result.pages) || [];
  const book = $('#trBook');
  const sec = book && pages[idx] ? book.querySelector('.tri-page[data-page="' + pn + '"]') : null;
  if (sec) {
    const holder = document.createElement('div');
    holder.innerHTML = triPageTrHtml(pages[idx], idx);
    const fresh = holder.firstElementChild;
    if (fresh) sec.replaceWith(fresh);
    try { markWordsInDom('#trBook .tri-page[data-page="' + pn + '"]'); } catch (e) { }
  }
  /* 下一页顺手备好（只在你还没走开时备一页，不会一路翻下去） */
  if (state.tab === 'tri' && state.page === idx && pn < TRI.pages && !TRI.tr[pn + 1]) triQueue(idx + 1);
  try { triPaintHi(TRI_HI.page, TRI_HI.bid); } catch (e) { }   /* 这一页整段被替换过，金色标记重画 */
  try { triPaintMarks(); } catch (e) { }                       /* 星标 / 已检查 的标也跟着重画 */
  triStat();
}
/* 强制整本翻完：先讲清代价 */
async function triAll() {
  if (!state.current || !state.result) return toast('先打开一本已经解析过的书');
  const n = (state.result.pages || []).length;
  const books = Object.keys(TRI.tr).length;
  const go = await askConfirm({
    title: '强制全文翻译：整本一次译完',
    text: '这本书共 ' + n + ' 页，已经翻过 ' + books + ' 页，剩下的会按段送翻译引擎。<br><br>'
      + '会按段落消耗翻译额度（在线引擎）或长时间占用显卡（本地模型）；<br>'
      + '厚书可能要几十分钟，中途可以点「停止」，已经译好的段落会保留；<br>'
      + '平时不点这个也行：滚到哪一页停 1 秒就会自动翻那一页。',
    ok: '知道了，开始整本翻译',
    danger: true,
  });
  if (!go) return;
  try {
    const d = await api('/api/translate/book', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: state.current })
    });
    TRI.job = d.job;
    const b = $('#btnTrAll'); if (b) { b.disabled = true; }
    const s = $('#btnTrStop'); if (s) s.hidden = false;
    triStat('整本翻译已开始：0 / ' + (d.pages || n) + ' 页');
    triPollJob();
  } catch (e) { toast('整本翻译没起来：' + e.message, 5000); }
}
async function triPollJob() {
  if (!TRI.job) return;
  clearTimeout(TRI.poll);
  let s = null;
  try { s = await (await fetch('/api/job/' + TRI.job)).json(); } catch (e) { }
  TRI.poll = setTimeout(triPollJob, 1500);
  if (!s) return;
  const done = s.done || 0, total = s.total || 0;
  triStat('整本翻译：' + (s.phase || '处理中') + '（' + done + ' / ' + total + ' 页）');
  /* 每翻完一页就把那一页刷出来（用户滚到哪儿都能看到中文） */
  if (done && done !== TRI.done) {
    const from = TRI.done || 0;
    TRI.done = done;
    for (let i = from; i < done; i++) triFetchCached(i);
  }
  if (s.state === 'done' || s.state === 'error' || s.state === 'cancelled') {
    const txt = s.state === 'done' ? '整本翻译完成' : (s.state === 'cancelled' ? '已停止（译好的保留）' : ('出错了：' + (s.error || '')));
    toast(txt, 5000);
    TRI.job = ''; TRI.done = 0;
    const b = $('#btnTrAll'); if (b) { b.disabled = false; b.textContent = '强制全文翻译'; }
    const st = $('#btnTrStop'); if (st) st.hidden = true;
    triStat();
  }
}
async function triFetchCached(idx) {
  if (!state.current || TRI.tr[idx + 1]) return;
  try {
    const d = await api('/api/translate/page?file=' + encodeURIComponent(state.current) + '&page=' + idx);
    if (d && d.blocks && Object.keys(d.blocks).length) triApply(idx, d);
  } catch (e) { }
}
/* ------- 三栏互拖：三栏各自能拖，每栏最窄留 10% -------
   下限按整个工作区宽度算；调左边那道缝时中间栏宽度不动（右边栏吃剩下的），
   调右边那道缝时原图栏不动 —— 三栏互不牵连，各自记住自己的比例。 */
const PANE = { v: 0, m: 0, r: 0, W: 0 };
function paneRatioGet(k, dft) {
  try {
    const v = parseFloat(localStorage.getItem(k));
    if (v === v && v > 0 && v < 1) return v;
  } catch (e) { }
  return dft;
}
function paneRatioSet(k, v) {
  try { localStorage.setItem(k, String(Math.round(v * 1000) / 1000)); } catch (e) { }
}
/* 每栏最窄：工作区宽度的 10% */
/* 工作区里「原图 / 结果 / 译文」真正能用的宽度：把左侧文件列表等兄弟元素扣掉，
   浏览器缩放、侧栏开合、窗口拉伸后都按它算，别用旧的像素宽度凑 */
function wsInnerW() {
  const ws = document.querySelector('.workspace');
  if (!ws) return 0;
  const cs = getComputedStyle(ws);
  const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  let other = 0;
  Array.prototype.forEach.call(ws.children, function (el) {
    if (el.classList.contains('viewer') || el.classList.contains('result-pane') || el.id === 'wsGrip') return;
    const d = getComputedStyle(el);
    if (d.display === 'none' || d.position === 'fixed' || el.hidden) return;
    other += el.getBoundingClientRect().width;
  });
  return Math.max(0, Math.round(ws.clientWidth - pad - other));
}
function paneMin() {
  const w = wsInnerW() || (document.querySelector('.workspace') || {}).clientWidth || 1200;
  return Math.max(90, Math.round(w * 0.1));
}
function triMeasure() {
  const w = function (el) { return el ? Math.round(el.getBoundingClientRect().width) : 0; };
  return { viewer: w($('.viewer')), rp: w($('.result-pane')),
           mid: w($('#resultScroll')), right: w($('#trPane')),
           g1: w($('#wsGrip')), g2: w($('#triGrip')),
           W: wsInnerW() };
}
/* 按像素摆三栏：原图 v / 中间 m / 右边吃剩下的 r，谁都压不到 min 以下 */
function triLayoutPx(vWant, mWant) {
  const viewer = $('.viewer'), rp = $('.result-pane');
  const mid = $('#resultScroll'), right = $('#trPane');
  if (!viewer || !rp || !mid || !right) return null;
  const M = triMeasure();
  const g1 = M.g1 || 6, g2 = M.g2 || 6;
  const W = M.W || (M.viewer + g1 + M.rp);
  if (!W || !M.mid) return null;
  let min = paneMin();
  /* 窗口太窄、3 个 10% 加两道缝都摆不下：退成三等分，别把某栏挤成一条线 */
  if (W - g1 - g2 < min * 3) min = Math.max(60, Math.floor((W - g1 - g2 - 4) / 3));
  const vMax = W - g1 - g2 - min * 2;
  const v = Math.round(Math.max(min, Math.min(vMax, vWant == null ? M.viewer : vWant)));
  const rpw = W - g1 - v;
  const mMax = rpw - g2 - min;
  const m = Math.round(Math.max(min, Math.min(mMax, mWant == null ? M.mid : mWant)));
  const r = Math.max(min, rpw - g2 - m);
  viewer.style.flex = '0 0 auto'; viewer.style.width = v + 'px';
  rp.style.flex = '0 0 auto'; rp.style.width = rpw + 'px';
  mid.style.flex = '0 0 auto'; mid.style.width = m + 'px';
  right.style.flex = '0 0 auto'; right.style.width = r + 'px';
  PANE.v = v; PANE.m = m; PANE.r = r; PANE.W = W;
  return { v: v, m: m, r: r, rp: rpw, W: W, min: min };
}
/* 窗口变了、或刚切回这个页签：按记下来的比例把三栏重排一遍 */
function triRelayout() {
  const mid = $('#resultScroll');
  if (!mid) return;
  if (!mid.offsetWidth) { setTimeout(triRelayout, 60); return; }
  const M = triMeasure();
  const g1 = M.g1 || 6;
  const W = M.W || (M.viewer + g1 + M.rp);
  if (!W) return;
  const v = paneRatioGet('paneTriViewerRatio', 0.44) * W;
  const rpw = Math.max(1, W - g1 - v);
  triLayoutPx(v, paneRatioGet('paneTriRatio', 0.5) * rpw);
}
/* 常态两栏：按原图比例铺满工作区（缩放、侧栏开合、窗口拉伸后都铺满，右边不留空） */
function paneRelayout() {
  if (document.body.classList.contains('tri-mode')) { triRelayout(); return; }
  const viewer = $('.viewer'), rp = $('.result-pane');
  if (!viewer || !rp) return;
  if (!wsInnerW()) return;
  paneSetPx(viewer, rp, paneRatioGet('paneViewerRatio', 0.44), null);
}
function triSaveRatios() {
  const M = triMeasure();
  const g1 = M.g1 || 6, g2 = M.g2 || 6;
  const W = M.W || (M.viewer + g1 + M.rp);
  /* 不在三栏时「结果」「译文」栏是收着的，宽度不可信；只记两栏格局的原图比例 */
  if (!document.body.classList.contains('tri-mode')) {
    if (W) paneRatioSet('paneViewerRatio', M.viewer / W);
    return;
  }
  if (W) paneRatioSet('paneTriViewerRatio', M.viewer / W);
  const inner = M.mid + g2 + M.right;
  if (inner > 0) paneRatioSet('paneTriRatio', M.mid / inner);
}
/* 结果区常态（不在三栏时）：只分「原图 / 结果」两栏，也用 10% 下限 */
function paneSetPx(elA, elB, r, minPx) {
  if (!elA || !elB) return r;
  const a0 = elA.getBoundingClientRect().width, b0 = elB.getBoundingClientRect().width;
  const W = wsInnerW(), g1 = $('#wsGrip') ? $('#wsGrip').getBoundingClientRect().width : 0;
  const sum = Math.max(1, W ? W - g1 : a0 + b0);
  const min = Math.min(minPx || paneMin(), Math.floor(sum * 0.45));
  const a = Math.round(Math.max(min, Math.min(sum - min, (r == null ? a0 / sum : r) * sum)));
  elA.style.flex = '0 0 auto'; elA.style.width = a + 'px';
  elB.style.flex = '0 0 auto'; elB.style.width = Math.round(sum - a) + 'px';
  return a / sum;
}
function bindGripDx(grip, onDown, onMove, onUp) {
  if (!grip || grip._bind) return;
  grip._bind = 1;
  grip.addEventListener('dblclick', function () { try { onUp(true); } catch (e) { } });
  grip.addEventListener('pointerdown', function (e) {
    e.preventDefault();
    grip.classList.add('dragging');
    try { grip.setPointerCapture(e.pointerId); } catch (err) { }
    const base = onDown();
    if (!base) return;
    const x0 = e.clientX;
    let moved = false;
    const move = function (ev) { moved = true; onMove(base, ev.clientX - x0); };
    const up = function () {
      grip.classList.remove('dragging');
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      try { grip.releasePointerCapture(e.pointerId); } catch (err) { }
      if (moved) { try { onUp(false); } catch (e2) { } }
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
}
/* 左缝：原图 ↔ 结果 */
function wsPaneBind() {
  const viewer = $('.viewer'), rp = $('.result-pane');
  bindGripDx($('#wsGrip'),
    function () {
      if (!viewer || !rp) return null;
      return { v: viewer.getBoundingClientRect().width, m: triMeasure().mid };
    },
    function (base, d) {
      if (document.body.classList.contains('tri-mode')) {
        const min = paneMin();
        triLayoutPx(Math.max(min, base.v + d), base.m);   /* 中间栏不动 */
      } else {
        paneSetPx(viewer, rp, (base.v + d) / Math.max(1, base.v + rp.getBoundingClientRect().width), null);
      }
    },
    function (reset) {
      if (!reset) { triSaveRatios(); }
      else {
        if (document.body.classList.contains('tri-mode')) {
          try { localStorage.removeItem('paneTriViewerRatio'); } catch (e) { }
          triRelayout();
        } else {
          try { localStorage.removeItem('paneViewerRatio'); } catch (e) { }
          if (viewer && rp) {
            viewer.style.flex = '0.44 1 0%'; viewer.style.width = '';
            rp.style.flex = '0.56 1 0%'; rp.style.width = '';
          }
        }
      }
    });
}
/* 右缝：结果 ↔ 译文 */
function triPaneBind() {
  const mid = $('#resultScroll'), right = $('#trPane');
  bindGripDx($('#triGrip'),
    function () {
      if (!mid || !right) return null;
      return { v: triMeasure().viewer, m: mid.getBoundingClientRect().width };
    },
    function (base, d) {
      const min = paneMin();
      triLayoutPx(base.v, Math.max(min, base.m + d));      /* 原图栏不动 */
    },
    function (reset) {
      if (!reset) { triSaveRatios(); }
      else { try { localStorage.removeItem('paneTriRatio'); } catch (e) { } triRelayout(); }
    });
}
/* 进入 / 退出三栏 */
function triEqualPanes() {
  /* 三栏 1:1:1 */
  const M = triMeasure();
  const g1 = M.g1 || 6, g2 = M.g2 || 6;
  const W = M.W || (M.viewer + g1 + M.rp);
  if (!W || !M.mid) return;
  const each = Math.floor((W - g1 - g2) / 3);
  const rpw = W - g1 - each;
  const m = Math.floor((rpw - g2) / 2);
  triLayoutPx(each, m);
  triSaveRatios();
}
/* 顶栏「重置版面」：原图 / 解析结果 1:1；三栏时 1:1:1；顺便把左侧文件列表展开 */
function layoutReset() {
  document.body.classList.remove('side-collapsed');
  const apply = function () {
    if (document.body.classList.contains('tri-mode')) {
      triRelayout();      /* 先把三栏按老比例摆回来，再压成三等分 */
      triEqualPanes();
    } else {
      const viewer = $('.viewer'), rp = $('.result-pane');
      if (viewer && rp) {
        paneSetPx(viewer, rp, 0.5, null);
        paneRatioSet('paneViewerRatio', 0.5);
      }
    }
  };
  /* 侧栏有展开动画：先摆一次，动画完再校一次，免得按老宽度算 */
  setTimeout(apply, 60);
  setTimeout(apply, 260);
}
function triEnter() {
  document.body.classList.add('tri-mode');
  $('#triGrip').hidden = false;
  $('#trPane').hidden = false;
  wsPaneBind();
  triPaneBind();
  triRelayout();
}
function triLeave() {
  document.body.classList.remove('tri-mode');
  const g = $('#triGrip'), p = $('#trPane'), mid = $('#resultScroll');
  if (g) g.hidden = true;
  if (p) p.hidden = true;
  const viewer = $('.viewer'), rp = $('.result-pane');
  const r1 = paneRatioGet('paneViewerRatio', 0.44);
  if (viewer) { viewer.style.flex = r1.toFixed(4) + ' 1 0%'; viewer.style.width = ''; }
  if (rp) { rp.style.flex = (1 - r1).toFixed(4) + ' 1 0%'; rp.style.width = ''; }
  if (mid) { mid.style.flex = '1 1 0%'; mid.style.width = ''; }
  if (p) { p.style.flex = '1 1 0%'; p.style.width = ''; }
}function triScrollToPageSafe(idx) {
  try { triScrollToPage(idx); } catch (e) { }
}

function renderResultTab() {
  ensureWords();
  try { mdRawSync(); } catch (e) { }   /* 「噪声已隐藏」只在 Markdown 页露头 */
  const doc = $('#resultDoc'), code = $('#codeView'), empty = $('#resultEmpty');
  const p = currentPage();
  if (RSS.lastPage !== state.page) {            /* 换页了：同步滚动先歇 260ms，别和归零打架 */
    RSS.lastPage = state.page;
    RSS.pageAt = Date.now();
  }
  if (!p) { empty.hidden = false; doc.hidden = true; code.hidden = true; $('#mdBook').hidden = true; $('#triBook').hidden = true; triLeave(); return; }
  if (state.tab !== 'tri') triLeave();
  if (state.tab === 'tri') {
    doc.hidden = true; code.hidden = true; empty.hidden = true;
    $('#mdBook').hidden = true; $('#triBook').hidden = false;
    triEnter();
    const tb = $('#triBook');
    if (TRI.forId === state.current && tb && tb.children.length) {
      /* 对照栏已经排好版：只刷状态标，绝不把两栏拽回页首（点星标/核实译文、后台译文回来都走这里） */
      triBuild();
      triPlan(state.page);
    } else {
      triBuild(function () { triScrollToPageSafe(state.page); triPlan(state.page); });
    }
    return;
  }
  if (state.tab === 'render') {
    doc.hidden = false; code.hidden = true; empty.hidden = true; $('#mdBook').hidden = true; $('#triBook').hidden = true;
    const F = blockLowState(), vset = getVerified();
    doc.innerHTML = p.blocks.filter(b => b.html || b.content).map(b => {
      const lbl = String(b.label || '');
      const key = bboxKey(b.bbox), bid0 = String(b.id);
      const raw = F.lowIds.has(bid0) || F.lowBb.has(key);
      const ok = !raw ? (F.okIds.has(bid0) || F.okBb.has(key) || vset.has(key)) : (F.okIds.has(bid0) || F.okBb.has(key));
      const picked = state.pick.has(String(b.id));
      const isNoise = !!state.noiseKeys && state.noiseKeys.has(state.page + ':' + b.id);
      const isStar = starHas(state.page, b.id);
      let extra = '';
      if (isStar) extra += '<button data-act="unstar" class="starbtn on">★ 已星标</button>';
      else extra += '<button data-act="star" class="starbtn">☆ 星标</button>';
      if (lbl.includes('table')) extra += '<button data-act="xlsx">导出 Excel</button>';
      /* 只认真正的公式块：以前正文里出现 $ ^{1} $ 这种脚注也会冒出这颗按钮 */
      if (lbl.includes('formula') || lbl.includes('equation')) extra += '<button data-act="latex" title="把这段公式复制成纯文本（去掉 $、$$、\\[ \\] 这些定界符），粘到 Word 里不带符号">复制纯文本</button>';
      if ((b.html || '').includes('<img')) extra += '<button data-act="img">下载图片</button>';
      if (/[A-Za-z]{3}/.test(String(b.content || ''))) extra += '<button data-act="tr" class="trbtn">翻译</button>';
      if ((b.merged_orig || []).length > 1) extra += `<button data-act="unmerge">拆回 ${b.merged_orig.length} 块</button>`;
      if (raw) extra += `<button data-act="ok" class="okbtn${ok ? ' on' : ''}">${ok ? '✓ 已检查' : '检查'}</button>`;
      /* 已经检查过的块也要留着入口，但那颗标本身就是开关，再点一下就退回「没检查」 */
      else if (ok) extra += '<button data-act="ok" class="okbtn revoke" title="原文已检查 —— 再点一下撤回">✓ 已检查</button>';
      if (isNoise) extra += '<button data-act="unnoise" class="unnoise">取消噪声</button>';
      else extra += '<button data-act="noise" class="noisebtn">标为噪声</button>';
      /* 合并钮就摆在「选择」右边：选了 2 块以上才出现，数量直接写在按钮上 */
      const pickN = state.pick.size;
      const mergeBtn = `<button data-act="pickmerge" class="pickbtn mergebtn"${pickN < 2 ? ' hidden' : ''}`
        + ` title="把选中的块按阅读顺序合成一块（合错了点该块的「拆回」还原）">合并 ${pickN} 块</button>`;
      /* 按钮条按「全文翻译」栏的样子摆：贴在块内文字下面、靠左，点开这一块才出现（不浮在块上方盖住上一段） */
      return `<div class="rblock${raw && !ok && !isNoise ? ' lowblk' : ''}${raw && ok && !isNoise ? ' okblk' : ''}${picked ? ' picked' : ''}${isNoise ? ' noiseblk' : ''}${isStar && !isNoise ? ' starblk' : ''}" data-id="${b.id}" data-ok="${ok ? '1' : '0'}" data-bbox="${(b.bbox || []).join(',')}" data-label="${esc(lbl)}" data-group="${groupOf(lbl)}">
        ${b.html || `<p>${markWords(esc(b.content))}</p>`}
        <div class="r-actions"><button data-act="pick" class="pickbtn${picked ? ' on' : ''}">${picked ? '✓ 已选' : '选择'}</button>${mergeBtn}<button data-act="copy">复制</button>${extra}</div>
      </div>`;
    }).join('');
    $$('.rblock', doc).forEach(bindRblock);
    if (state.lastQuery) { markDoc(); }
    applyBlockFilter();
    paintTrDone();
    markWordsInDom();
    loadTrDone(state.page);
    if (state.hl) markHl(state.hl.bbox, state.hl.bid, state.hl.text);   /* 重绘后恢复定位高亮 */
    xlRender();
  } else if (state.tab === 'md') {
    /* 整本连着排的 Markdown：已经是排好的 HTML，不重建（重建会打断滚动） */
    doc.hidden = true; code.hidden = true; empty.hidden = true;
    $('#mdBook').hidden = false;
    try { mdRawSync(); } catch (e) { }
    mdBookBuild(function () { mdScrollToPage(state.page); });
  } else {
    doc.hidden = true; $('#mdBook').hidden = true; code.hidden = false; empty.hidden = true;
    code.textContent = JSON.stringify(p, null, 2);
  }
}
/* ------- 命中词加粗：术语/人名库 + 双语术语表里的词，在结果里加粗 ------- */
let wordsLoading = false;
async function loadWords() {
  try {
    const d = await api('/api/terms/words');
    const ws = (d.words || []).map(String).filter(function (w) { return w.trim().length >= 2; });
    ws.sort(function (a, b) { return b.length - a.length; });
    state.words = ws;
    /* 后端给的 pats：中文含简繁、英文吃空格/连字符/大小写差异；有就直接编译成一条正则 */
    const pats = (d.pats || []).map(String).filter(function (x) { return x && x.trim(); });
    if (pats.length) {
      try {
        state.wordPat = new RegExp('(' + pats.join('|') + ')', 'gi');
        return;
      } catch (e) { /* 模式拼坏了就退回按词面匹配 */ }
    }
    const alts = ws.map(function (w) {
      const e = esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      /* 纯英文/数字词加词边界，免得 Lee 命中 sleep、Li 命中 million */
      return /^[\x20-\x7E]+$/.test(w) ? '(?<![A-Za-z0-9])' + e + '(?![A-Za-z0-9])' : e;
    });
    state.wordPat = alts.length ? new RegExp('(' + alts.join('|') + ')', 'gi') : null;
  } catch (e) {
    state.words = []; state.wordPat = null;
  }
}
function ensureWords() {
  if (state.wordsLoaded || wordsLoading) return;
  wordsLoading = true;
  loadWords().then(function () {
    state.wordsLoaded = 1;
    wordsLoading = false;
    try { renderResultTab(); } catch (e) { }
    try { remarkTermsEverywhere(); } catch (e) { }   /* 星标 / 多关键词 / 译文窗里也一起补上 */
  });
}
function refreshWords() {
  state.wordsLoaded = 0;
  ensureWords();
}
function markWords(html) {
  if (!state.wordPat || !html) return html;
  return String(html).replace(state.wordPat, function (m) { return '<b class="tw">' + m + '</b>'; });
}

/* 有 html 的块（图片、表格、<p> 包裹等）不能动字符串，改成渲染后只处理文本节点。
   sel 可传别的容器（Markdown 页就是 '#mdBook .md-page'） */
function markWordsInDom(sel) {
  if (!state.wordPat) return;
  const pat = state.wordPat;
  $$(typeof sel === 'string' ? sel : '#resultDoc .rblock').forEach(function (blk) {
    const walker = document.createTreeWalker(blk, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (n.parentElement && n.parentElement.closest('b.tw, script, style')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    let cur = walker.nextNode();
    while (cur) { nodes.push(cur); cur = walker.nextNode(); }
    nodes.forEach(function (n) {
      const s = n.nodeValue;
      pat.lastIndex = 0;
      if (!pat.test(s)) return;
      pat.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0, m;
      while ((m = pat.exec(s))) {
        if (m.index > last) frag.appendChild(document.createTextNode(s.slice(last, m.index)));
        const b = document.createElement('b');
        b.className = 'tw';
        b.textContent = m[0];
        frag.appendChild(b);
        last = m.index + m[0].length;
        if (m[0] === '') { pat.lastIndex++; }
      }
      if (last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
      if (n.parentNode) n.parentNode.replaceChild(frag, n);
    });
  });
}

/* 只在正文里加粗：术语名栏、标题、来源那些不加（那里本来就是术语本身，加粗没意义） */
const TERM_ZONES = '.sw-txt, .tr-sent';
function markTermsIn(root) {
  if (!state.wordPat || !root) return;
  const pat = state.wordPat;
  const zones = root.querySelectorAll(TERM_ZONES);
  zones.forEach(function (zone) {
    if (zone.closest('.sw-terms')) return;                /* ④ 术语 / 专名那一栏跳过 */
    const walker = document.createTreeWalker(zone, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (n.parentElement && n.parentElement.closest('b.tw, .sw-term, .sw-name, script, style, textarea')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    let cur = walker.nextNode();
    while (cur) { nodes.push(cur); cur = walker.nextNode(); }
    nodes.forEach(function (n) {
      const s = n.nodeValue;
      pat.lastIndex = 0;
      if (!pat.test(s)) return;
      pat.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0, m;
      while ((m = pat.exec(s))) {
        if (m.index > last) frag.appendChild(document.createTextNode(s.slice(last, m.index)));
        const b = document.createElement('b');
        b.className = 'tw';
        b.textContent = m[0];
        frag.appendChild(b);
        last = m.index + m[0].length;
        if (m[0] === '') { pat.lastIndex++; }
      }
      if (last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
      if (n.parentNode) n.parentNode.replaceChild(frag, n);
    });
  });
}
/* 术语库变动 / 词表刚载入完：把已经开着的几个窗口一起补上 */
function remarkTermsEverywhere() {
  try { if ($('#resultDoc')) markWordsInDom(); } catch (e) { }
  try { if ($('#mdBook')) markWordsInDom('#mdBook .md-page'); } catch (e) { }
  ['#starList', '#kwList', '#trSrc', '#trDst'].forEach(function (q) {
    const el = $(q);
    if (el) { try { markTermsIn(el); } catch (e) { } }
  });
}

/* ------- 「翻译弹窗」开关：点到已译段落是否自动弹译文窗（默认开，存在本地） ------- */
function autoTrWin() {
  try { return localStorage.getItem('autotrwin') !== '0'; } catch (e) { return true; }
}
const _chkAutoTr = $('#chkAutoTrWin');
if (_chkAutoTr) {
  _chkAutoTr.checked = autoTrWin();
  _chkAutoTr.onchange = function (e) {
    const on = !!e.target.checked;
    try { localStorage.setItem('autotrwin', on ? '1' : '0'); } catch (e2) { }
    toast(on ? '翻译弹窗：已打开——点到已译段落就自动弹译文窗'
             : '翻译弹窗：已关闭——只有点段落里的「翻译」按钮才弹', 3000);
  };
}

/* ------- 已译标记：译过的块常驻一个「已译」小标，不用悬停/选中 ------- */
async function loadTrDone(page) {
  if (!state.current) return;
  const fid = state.current, pi = page | 0;
  try {
    const d = await api('/api/translate/done?file=' + encodeURIComponent(fid) + '&page=' + pi);
    (d.blocks || []).forEach(function (id) { state.trDone.add(pi + ':' + id); });
  } catch (e) { return; }
  if (state.current === fid && (state.page | 0) === pi) paintTrDone();
}
function paintTrDone() {
  $$('#resultDoc .rblock').forEach(function (el) {
    const key = state.page + ':' + el.dataset.id;
    const on = state.trDone.has(key);
    /* 两个小标都贴在段落末尾（跟「全文翻译」栏一样的摆法），所以往这块最后一段正文里塞，
       不能挂在块尾巴上——块尾是按钮条，标会跑到按钮条后面去 */
    const host = tagHost(el);
    let t = el.querySelector('.tr-tag');
    if (on && !t) {
      t = document.createElement('span');
      t.className = 'tr-tag';
      t.textContent = '已译';
      host.appendChild(t);
    } else if (on && t && t.parentElement !== host) {
      host.appendChild(t);
    } else if (!on && t) {
      t.remove();
    }
    /* 星标块：跟「已译」并排一个「★ 已星标」小标，块本身走金色。
       有没有译文都长一样——译没译是「已译」那个标在说，星标只管「这段我要用」，
       以前那套「星标还没翻译」的红框红字会误导（译完了也还挂着），已经去掉了。 */
    const st = starHas(state.page, el.dataset.id);
    const s = el.querySelector('.star-tag');
    const nd = el.querySelector('.need-tag');
    if (nd) nd.remove();
    if (st) {
      if (!s) {
        const s2 = document.createElement('span');
        s2.className = 'star-tag';
        s2.textContent = '★ 已星标';
        s2.dataset.act = 'unstar';                 /* 点它＝取消星标 */
        s2.title = '点一下取消星标（可在「★ 星标」的回收站找回）';
        host.appendChild(s2);
      } else if (s.parentElement !== host) {
        host.appendChild(s);
      }
    } else if (s) {
      s.remove();
    }
    /* 两个标并排时的顺序固定成「已译、★ 已星标」——谁先建出来的都要排在后面那个前面 */
    if (on && st) {
      const tt = el.querySelector('.tr-tag'), ss = el.querySelector('.star-tag');
      if (tt && ss && ss.previousElementSibling !== tt && tt.parentElement === ss.parentElement) {
        ss.parentElement.insertBefore(tt, ss);
      }
    }
    /* 「✓ 已检查」小标：原文这块人看过了。跟「已译」并排，顺序固定为
       已译 → ✓ 已检查 → ★ 已星标；点它一下＝撤回检查 */
    const okey = (el.dataset.bbox || '').split(',').map(v => Math.round(+v || 0)).join(',');
    const okOn = !!okey && getVerified(state.page).has(okey);
    let tvOn = false;
    try { tvOn = !!okey && getTrv(state.page).has(okey); } catch (e) { }
    let ot = el.querySelector('.ok-tag');
    if (okOn) {
      if (!ot) {
        ot = document.createElement('span');
        ot.className = 'ok-tag';
        ot.textContent = '✓ 已检查';
        ot.dataset.act = 'uncheck';
        ot.title = '原文已检查 —— 再点一下撤回';
        host.appendChild(ot);
      } else if (ot.parentElement !== host) {
        host.appendChild(ot);
      }
    } else if (ot) {
      ot.remove();
    }
    if (okOn) {
      const tt2 = el.querySelector('.tr-tag'), oo = el.querySelector('.ok-tag');
      if (tt2 && oo && oo.previousElementSibling !== tt2 && tt2.parentElement === oo.parentElement) {
        tt2.parentElement.insertBefore(oo, tt2.nextSibling);
      }
    }
    /* 「✓ 已核实翻译」小标：这块的译文人核过了（星标窗、检索窗、三栏都能标）。
       顺序固定在「✓ 已检查」之后、「★ 已星标」之前；点它一下＝退回未核实 */
    let vt = el.querySelector('.tv-tag');
    if (tvOn) {
      if (!vt) {
        vt = document.createElement('span');
        vt.className = 'tv-tag';
        vt.textContent = '✓ 已核实翻译';
        vt.dataset.act = 'tvrevoke';
        vt.title = '这段译文已核实（整块变绿）—— 再点一下退回「未核实翻译」';
        host.appendChild(vt);
      } else if (vt.parentElement !== host) {
        host.appendChild(vt);
      }
      const oo2 = el.querySelector('.ok-tag'), tt3 = el.querySelector('.tr-tag');
      const anchor = oo2 || tt3;
      if (anchor && anchor.parentElement === vt.parentElement && vt.previousElementSibling !== anchor) {
        anchor.parentElement.insertBefore(vt, anchor.nextSibling);
      }
    } else if (vt) {
      vt.remove();
    }
    /* 核实过的块整块泛绿（CSS 认 .tvblk） */
    el.classList.toggle('tvblk', !!tvOn);
    el.classList.toggle('starblk', !!st);
    el.classList.remove('starneeded');
  });
}

/* 「已译 / ★ 已星标」这两个段尾小标要落进哪：这块最后一段正文元素（跳过按钮条） */
function tagHost(el) {
  const acts = el.querySelector('.r-actions');
  let last = null;
  Array.prototype.forEach.call(el.children, function (c) {
    if (c === acts || (c.classList && c.classList.contains('r-actions'))) return;
    const t = c.tagName;
    if (t === 'P' || t === 'DIV' || t === 'LI' || t === 'H1' || t === 'H2' || t === 'H3' || t === 'H4') last = c;
  });
  return last || el;
}

/* ------- 编辑开关：锁定后双击不进编辑，防误改 ------- */
const EDIT_LOCK_KEY = 'pocr.editLock.v2';
/* 有结果才给「锁定/可编辑」这个开关；还没解析的文件不显示，别让人以为能改 */
function syncLockBtn() {
  const btn = $('#btnEditLock');
  if (!btn) return;
  const pg = state.result && state.result.pages;
  btn.hidden = !(pg && pg.length);
}
/* 锁定态的统一提示：批量噪声、清理、表格改字这类都先过这里 */
function lockHi() {
  if (!state.editLock) return false;
  lockTip('结果已锁定：先点红色「已锁定」切成「可编辑」，再做修改', 3200);
  return true;
}
/* 锁定态下把「会改内容」的块按钮画成灰、改提示，让人一眼看出不能点 */
function lockPaintActs(el) {
  if (!el) return;
  $$('button[data-act]', el).forEach(function (bt) {
    if (!LOCK_MUT_ACTS[bt.dataset.act]) return;
    if (bt.dataset.t0 === undefined) bt.dataset.t0 = bt.title || '';
    bt.classList.toggle('lock-off', !!state.editLock);
    bt.title = state.editLock ? '已锁定：切成「可编辑」后才能改' : bt.dataset.t0;
  });
}
function applyEditLock(on, silent) {
  state.editLock = !!on;
  try { localStorage.setItem(EDIT_LOCK_KEY, state.editLock ? '1' : '0'); } catch (e) { }
  const btn = $('#btnEditLock');
  if (btn) {
    btn.textContent = state.editLock ? '已锁定' : '可编辑';
    btn.classList.toggle('lock-on', state.editLock);
    btn.title = state.editLock
      ? '结果区已锁定：双击不会改字，避免误改。点这里切成「可编辑」'
      : '结果区可编辑：双击块内容即可改字。改完点这里切回「已锁定」';
  }
  /* 锁定时整页只留只读操作：撤回/重做/重新解析此页/合段、块里的拆回/可信/噪声 全部隐藏（CSS 按 body.locked 收） */
  document.body.classList.toggle('locked', state.editLock);
  $$('#resultDoc .rblock').forEach(function (el) {
    el.classList.toggle('locked', state.editLock);
    el.title = state.editLock
      ? '已锁定：双击不会改动内容。要改字点工具栏「已锁定」切成「可编辑」'
      : '双击内容可直接改字';
    lockPaintActs(el);
  });
  /* 撤销/重做也算改内容，锁定时一起禁用 */
  $$('#btnUndo, #btnRedo, #btnUndo2').forEach(function (b) {
    b.disabled = state.editLock;
    b.classList.toggle('lock-off', state.editLock);
    b.title = state.editLock ? '已锁定：切成「可编辑」后才能撤销/重做' : '';
  });
  if (!silent) lockTip(state.editLock ? '已锁定，双击不会改字' : '已解锁：双击块内容即可改字', 2600);
  syncLockBtn();
  if (typeof paintUndo === 'function') { try { paintUndo(); } catch (e) { } }
}

/* ------- 结果块事件绑定（按钮、点块定位、双击就地编辑） ------- */
/* 解析结果栏：单击一块＝只亮这一块的按钮条。按钮条摆法和「全文翻译」栏一样：
   贴在块内文字下面、靠左，点过的块才展开，不浮在块上方压住上一段。 */
function ractOpen(el) {
  Array.prototype.forEach.call(document.querySelectorAll('.rblock.ract'), function (n) {
    if (n !== el) n.classList.remove('ract');
  });
  el.classList.add('ract');
}
function bindRblock(el) {
  el.title = state.editLock
    ? '单击出按钮条 · 已锁定：双击不会改动内容。要改字点工具栏「已锁定」切成「可编辑」'
    : '单击出按钮条 · 双击内容可直接改字';
  el.classList.toggle('locked', !!state.editLock);
  lockPaintActs(el);
  el.onclick = (e) => {
    const act = e.target.dataset.act;
    const b = blockById(el.dataset.id);
    /* 锁定态：任何改内容的动作都不执行（标为噪声、选择合并、拆分都拦下） */
    if (state.editLock && LOCK_MUT_ACTS[act]) {
      lockTip('结果已锁定：先点红色「已锁定」切成「可编辑」，再做修改', 3000);
      return;
    }
    if (act === 'ok') {
      const k = (el.dataset.bbox || '').split(',').map(v => Math.round(+v || 0)).join(',');
      /* 以渲染时记下的状态为准：已确认 → 取消可信；未确认 → 标为可信 */
      const wasOk = el.dataset.ok === '1' || el.classList.contains('okblk');
      /* 合并块的块 bbox 是并集、和 layout 框对不上：块 key 和里面每个低分框的 key 一起写，
         否则这块标了可信、红框和「待确认」计数却不消 */
      const pp = currentPage(), bb = blockById(el.dataset.id);
      const keys = (pp && bb) ? verifyKeysOfBlock(pp, bb) : [k];
      if (!keys.includes(k)) keys.push(k);
      markVerified(keys, !wasOk);
      return;
    }
    if (act === 'uncheck') {
      const k = (el.dataset.bbox || '').split(',').map(v => Math.round(+v || 0)).join(',');
      markVerified([k], false);
      return;
    }
    if (act === 'tvrevoke') {
      const k = (el.dataset.bbox || '').split(',').map(v => Math.round(+v || 0)).join(',');
      markTrv([k], false);
      return;
    }
    if (act === 'copy') { copyText(b.content); return; }
    if (act === 'tr') { openTrans(el.dataset.id, false); return; }   /* 点「翻译」＝首次翻，展开三栏 */
    if (act === 'unmerge') { unmergeBlock(el.dataset.id); return; }
    if (act === 'pick') { pickBtn(el.dataset.id); return; }
    if (act === 'pickmerge') { pickMergeDo(); return; }
    if (act === 'xlsx') { grab(`/api/export_table/${state.current}/${state.page}/${el.dataset.id}`); return; }
    if (act === 'star') { toggleStar(state.page, el.dataset.id, true); return; }
    if (act === 'unstar') { toggleStar(state.page, el.dataset.id, false); return; }
    if (act === 'unnoise') { setNoise(state.page, el.dataset.id, false); return; }
    if (act === 'noise') { setNoise(state.page, el.dataset.id, true); return; }
    if (act === 'latex') { copyText(stripMath(b.content)); return; }
    if (act === 'img') {
      const m = /src="([^"]+)"/.exec(b.html || '');
      if (m) window.open(m[1], '_blank'); else toast('该区块没有图片');
      return;
    }
    /* 选择模式下，点块体任意位置即加选/取消（不用再点「选择」） */
    if (state.pickMode) { ractOpen(el); pickToggle(el.dataset.id); return; }
    ractOpen(el);
    highlightByBbox(el.dataset.bbox, false, el.dataset.id);
    /* 点【已译】的块：直接弹译文；再点同一块则关掉。点没译过的块：不弹窗（开着别的就关掉） */
    const win = document.getElementById('trWin');
    const open = !!(win && !win.hidden);
    if (autoTrWin() && state.trDone.has(state.page + ':' + el.dataset.id)) {
      if (open && win.dataset.blk === el.dataset.id) { win.hidden = true; return; }
      openTrans(el.dataset.id);
      return;
    }
    if (open) win.hidden = true;
  };
  el.ondblclick = (e) => {
    if (e.target.closest('button,a,input,textarea')) return;
    if (el.querySelector('.rb-edit')) return;
    if (state.editLock) {                       /* 锁定时只提示，不进编辑，避免误改 */
      e.preventDefault();
      lockTip('内容已锁定（防误改）。要改字先点工具栏「已锁定」切成「可编辑」', 3000);
      return;
    }
    e.preventDefault();
    startInlineEdit(el);
  };
}
function startInlineEdit(el) {
  const b = blockById(el.dataset.id);
  if (!b) return;
  const actions = el.querySelector('.r-actions');
  const shotTop = $('#resultScroll').scrollTop;
  el.dataset.oldHtml = el.innerHTML;
  el.classList.add('editing');
  el.innerHTML = '';
  if (actions) el.appendChild(actions);
  const ta = document.createElement('textarea');
  ta.className = 'rb-edit';
  ta.spellcheck = false;
  ta.value = b.content || '';
  const bar = document.createElement('div');
  bar.className = 'rb-ebar';
  bar.innerHTML = '<button data-e="save">保存</button><button data-e="cancel">取消</button>'
    + '<span class="rb-ehint">Ctrl+Enter 保存 · Esc 取消</span>';
  el.appendChild(ta); el.appendChild(bar);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  const cancel = () => {
    el.innerHTML = el.dataset.oldHtml;
    el.classList.remove('editing');
    bindRblock(el);
    $('#resultScroll').scrollTop = shotTop;
  };
  const save = async () => {
    const txt = ta.value;
    if (!txt.trim()) return toast('不能保存空内容');
    ta.disabled = true;
    try {
      await api('/api/correct', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.current, page: state.page, block_id: el.dataset.id, content: txt })
      });
      const r = await api('/api/result/' + state.current);
      const top = $('#resultScroll').scrollTop;
      setResult(r); renderResultTab();
      $('#resultScroll').scrollTop = top;
      toast('已保存修改，导出同步更新');
    } catch (e) { ta.disabled = false; toast('保存失败：' + e.message); }
  };
  bar.querySelector('[data-e="save"]').onclick = save;
  bar.querySelector('[data-e="cancel"]').onclick = cancel;
  ta.onkeydown = e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  };
}
/* ------- 正文区多选合并 / 拆回（跨页不允许，切页即清空选择） ------- */
/* ------- 噪声：标记 / 取消，主视图与校对中心共用 ------- */
async function loadNoiseKeys() {
  state.noiseKeys = new Set();
  if (!state.current) return;
  try {
    const d = await api('/api/noise/' + state.current + '/list');
    (d.items || []).forEach(x => state.noiseKeys.add(x.page + ':' + x.bid));
  } catch (e) { /* 老版本后端没有该接口时静默 */ }
}
async function setNoise(page, bid, on) {
  try {
    await api('/api/noise/' + state.current, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page, bid, noise: on })
    });
    const k = page + ':' + bid;
    if (!state.noiseKeys) state.noiseKeys = new Set();
    if (on) state.noiseKeys.add(k); else state.noiseKeys.delete(k);
    toast(on ? '已标为噪声，导出时剔除' : '已取消噪声');
    renderChips();                       /* 噪声块不进「待确认」计数 */
    renderResultTab();
    if (page === state.page) renderBoxes();
  } catch (e) { toast('操作失败：' + e.message); }
}
/* ---------------- 星标：标重点内容，导出成「星标内容」PDF ---------------- */
async function loadStarKeys() {
  state.stars = new Set();
  state.starNeed = new Set();            /* 打了星标但还没译文（要译）的块 */
  state.starTodo = 0;
  state.starZh = false;
  if (!state.current) { paintStarUI(); updateNeedBar(); return; }
  try {
    const d = await api('/api/stars/' + state.current + '/list');
    (d.items || []).forEach(x => {
      state.stars.add(x.page + ':' + x.bid);
      if (x.needs_tr && !x.has_tr) state.starNeed.add(x.page + ':' + x.bid);
    });
    state.starTodo = d.todo | 0;
    state.starZh = !!(d.lang && d.lang.zh);
  } catch (e) { /* 老后端没这接口时静默 */ }
  paintStarUI();
  updateNeedBar();
  try { paintTrDone(); } catch (e) { }        /* 星标加载完，块上的金色标跟着画 */
}
/* 解析结果页不再提示「星标还没翻译」：星标就是星标，译没译由「已译」标和导出时的
   门槛去管。这条红色提醒只在星标清单窗口里出现（那里才是在逐条核对、准备导出）。 */
function updateNeedBar() {
  const bar = $('#needBar');
  if (!bar) return;
  bar.hidden = true;
}
function starHas(page, bid) { return !!(state.stars && state.stars.has(page + ':' + bid)); }
async function toggleStar(page, bid, on) {
  try {
    const d = await api('/api/star/' + state.current, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: page, bid: String(bid), star: on })
    });
    if (!state.stars) state.stars = new Set();
    const k = page + ':' + bid;
    if (on) state.stars.add(k); else state.stars.delete(k);
    toast(on ? `已加星标（共 ${d.total || state.stars.size} 条）· 点「★ 星标」逐条核对，译完再导出`
             : '已取消星标 · 在「★ 星标」的回收站里可以找回', 3600);
    renderResultTab();
    paintStarUI();
    try { await loadStarKeys(); } catch (e2) { }   /* 星标变了，顶部红色提醒和块上红框要重算 */
  } catch (e) { toast('星标操作失败：' + e.message, 3600); }
}
/* 下载按钮与译文窗口里的星标按钮状态跟着走 */
function paintStarUI() {
  const n = state.stars ? state.stars.size : 0;
  const b2 = $('#btnDownload2');
  if (b2) b2.textContent = '下载';
  const sl = $('#btnStarList');                    /* 「已锁定」那一行：★ 查看星标（N） */
  if (sl) {
    sl.textContent = n ? `★ 查看星标（${n}）` : '★ 查看星标';
    sl.classList.toggle('has', !!n);
  }
  const ts = $('#trStar');
  if (ts) {
    const cur = (window.TRS && window.TRS.blockId) || null;
    const on = cur && starHas(state.page, cur);
    ts.textContent = on ? '★ 已星标' : '☆ 星标';
    ts.classList.toggle('on', !!on);
    ts.title = on ? '再点一次取消星标' : '把这一块加进星标，之后可导出成 PDF';
  }
  try { paintTrTv(); } catch (e) { }        /* 译文浮窗那颗「未核实翻译」跟着走 */
  try { triPaintMarks(); } catch (e) { }   /* 三栏里的 ★ 标跟着走 */
  return ts;
}
/* 译文浮窗顶部那颗「未核实翻译 / ✓ 已核实翻译」：只认「当前打开的这一块」。
   跟星标窗、检索窗、三栏、结果块段尾标是同一份 trverified 数据 */
function paintTrTv() {
  const b = $('#trTv');
  if (!b) return;
  const bid = (window.TRS && window.TRS.blockId) || null;
  const blk = bid ? blockById(bid) : null;
  const bb = blk ? bboxKey(blk.bbox) : '';
  const raw = !!(blk && (blk.html || blk.content));
  let on = false;
  try { on = !!bb && getTrv(state.page).has(bb); } catch (e) { }
  b.hidden = !raw;
  b.dataset.key = bb;
  b.textContent = on ? '✓ 已核实翻译' : '未核实翻译';
  b.classList.toggle('on', on);
  b.disabled = !bb;
  b.title = !bb ? '这一块没有坐标，单独标不了'
    : (on ? '这段译文已核实 —— 再点一下退回「未核实翻译」'
          : '这段译文我核过了：点一下记成「已核实翻译」，整块变绿');
}

/* ---------------- 星标清单窗口：逐条核对（②③④⑤）+ 回收站 ---------------- */
const STARW = { items: [], trash: [], lang: {}, canExport: false, todo: 0,
                showTrash: false, busy: false, name: '', pages: 0, filter: 'all',
                scope: '', scopeName: '', sort: 'time_desc', groupsMeta: [], fileCount: 0,
                q: [], hit: 0,
                sel: new Set(),      /* 勾选导出：勾中的 key；空＝导出全部星标 */
                added: new Set(),    /* 本次刚点「入库」的术语（只有这些才给「取消入库」） */
                warn: new Map(),     /* 英文写法被别的术语占了、没绑上：id → 说明 */
                edit: '',            /* 正在就地编辑的术语：key~中文名 */
                trBusy: false };      /* 正在「翻译勾选的条目」 */

/* 卡片/勾选用的窗口内唯一键：跨文件时 page:bid 可能重复，wkey = 文件ID|page:bid */
function starwWKey(x) { return x.wkey || x.key; }
function starwCurFile(it) { return it.fid || state.current; }
function starwLocalTs() {
  const d = new Date(), p2 = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}
/* 三种排列：time_desc（默认，最新添加在前 / 时间降序）、page（页码顺序+块从上到下）、time_asc（按添加日期早→晚） */
function starwSortItems(list, forTrash) {
  const arr = (list || []).slice();
  const mode = STARW.sort || 'time_desc';
  const cmpBid = (a, b) => {
    const na = parseInt(a.bid, 10), nb = parseInt(b.bid, 10);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return String(a.bid).localeCompare(String(b.bid));
  };
  arr.sort((a, b) => {
    if (mode === 'page') {
      return (a.page - b.page) || ((a.y || 0) - (b.y || 0)) || cmpBid(a, b);
    }
    if (mode === 'time_asc') {
      const ea = String(a.at || ''), eb = String(b.at || '');
      if (!ea && !eb) return cmpBid(a, b);
      if (!ea) return 1;               /* 老数据没时间：排最后，不冒充最新 */
      if (!eb) return -1;
      return ea.localeCompare(eb) || cmpBid(a, b);
    }
    const ta = (forTrash ? (a.deleted_at || a.at) : a.at) || '';
    const tb = (forTrash ? (b.deleted_at || b.at) : b.at) || '';
    return tb.localeCompare(ta) || cmpBid(a, b);
  });
  return arr;
}
/* 文件夹范围下按书分组显示：组顺序随排序方式（页码序＝文件夹里的书的顺序；时间序＝各组最新/最早时间），组内按所选排列 */
function starwGroupsOf(items) {
  if (!STARW.scope) return [{ fid: state.current, meta: null, items: starwSortItems(items, false) }];
  const map = new Map();
  items.forEach(it => {
    const f = starwCurFile(it);
    if (!map.has(f)) map.set(f, []);
    map.get(f).push(it);
  });
  const orderIdx = {};
  (STARW.groupsMeta || []).forEach((g, i) => { orderIdx[g.id] = i; });
  const mode = STARW.sort || 'time_desc';
  const groups = Array.from(map.entries()).map(([fid, its]) => ({
    fid, meta: (STARW.groupsMeta || []).find(g => String(g.id) === String(fid)) || {},
    items: starwSortItems(its, false)
  }));
  groups.sort((ga, gb) => {
    if (mode === 'page') return (orderIdx[ga.fid] !== undefined ? orderIdx[ga.fid] : 9999) - (orderIdx[gb.fid] !== undefined ? orderIdx[gb.fid] : 9999);
    if (mode === 'time_asc') {
      const ta = ga.items.length ? (ga.items[0].at || '9999') : '9999';
      const tb = gb.items.length ? (gb.items[0].at || '9999') : '9999';
      return String(ta).localeCompare(String(tb));
    }
    const ta = ga.items.length ? (ga.items[0].at || '') : '';
    const tb = gb.items.length ? (gb.items[0].at || '') : '';
    return String(tb).localeCompare(String(ta));
  });
  return groups;
}

/* 这次要导出的星标：勾了就只导勾中的，一条没勾就导全部（按当前排序顺序排） */
function starwPick() {
  const act = STARW.items.filter(x => !x.deleted);
  const ordered = starwSortItems(act, false);
  if (!STARW.sel.size) {
    if (!STARW.scope) return ordered;
    return starwGroupsOf(act).reduce((acc, g) => acc.concat(g.items), []);
  }
  const picked = ordered.filter(x => STARW.sel.has(starwWKey(x)));
  return picked;
}

/* 范围下拉与多关键词检索窗左上角一致：当前文件 + 未分类 + 各个文件夹 */
function starwScopeOpts() {
  const sel = $('#starScope');
  if (!sel) return;
  const counts = liveCounts();
  const folds = (state.folders || []).filter(x => !x.archived);
  const noneN = state.files.filter(f => !isArchived(f) && !f.folder).length;
  const nm = ((state.files || []).find(x => x.id === state.current) || {}).name || '—';
  sel.innerHTML = `<option value="">📄 当前文件 · ${esc(String(nm).replace(/\.pdf$/i, ''))}</option>`
    + `<option value="__none__">🗂 未分类（${noneN} 个文件）</option>`
    + folds.map(fo => `<option value="${esc(fo.id)}">🗂 ${esc(fo.name)}（${counts[fo.id] || 0} 个文件）</option>`).join('');
  sel.value = STARW.scope || '';
}
function starwTitlePaint() {
  const el = $('#starFile');
  if (!el) return;
  el.textContent = STARW.scope
    ? `🗂 ${STARW.scopeName || kwFolderName(STARW.scope === '__none__' ? '' : STARW.scope)}（${STARW.fileCount || 0} 个文件）`
    : (STARW.name || '—');
}
async function starwScopeChange() {
  const sel = $('#starScope');
  STARW.scope = sel ? sel.value : '';
  STARW.scopeName = STARW.scope === '__none__' ? '未分类' : (STARW.scope ? kwFolderName(STARW.scope) : '');
  STARW.sel = new Set(); STARW.edit = ''; STARW.added = new Set(); STARW.warn = new Map();
  STARW.groupsMeta = []; STARW.fileCount = 0;
  starwTitlePaint();
  $('#starList').innerHTML = '<div class="tg-loading">读取星标…</div>';
  try { await starListLoad(); }
  catch (e) { $('#starList').innerHTML = '<div class="tg-loading">读取失败：' + esc(e.message) + '</div>'; }
}
function starwExportScopeName() {
  if (!STARW.scope) return String(STARW.name || '星标').replace(/\.pdf$/i, '');
  return STARW.scopeName || '未分类';
}

async function starListOpen(filter) {
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  STARW.showTrash = false;
  STARW.busy = false;
  STARW.scope = ''; STARW.scopeName = ''; STARW.sort = 'time_desc';
  STARW.groupsMeta = []; STARW.fileCount = 0;
  starwScopeOpts();
  if ($('#starSort')) $('#starSort').value = 'time_desc';
  STARW.filter = (filter === 'todo') ? filter : 'all';
  STARW.q = []; STARW.hit = 0;
  STARW.sel = new Set();
  STARW.added = new Set(); STARW.edit = '';
  if ($('#starQ')) $('#starQ').value = '';
  STARW.items = []; STARW.trash = [];
  STARW.name = (state.files.find(x => x.id === state.current) || {}).name || '';
  STARW.pages = (state.result.pages || []).length;
  $('#starMask').hidden = false;
  winOpen('star');
  ensureWords();               /* 术语词表：原文/译文里命中的词加粗 */
  $('#starFile').textContent = STARW.name || '—';
  $('#starList').innerHTML = '<div class="tg-loading">读取星标…</div>';
  try { await starListLoad(); }
  catch (e) { $('#starList').innerHTML = '<div class="tg-loading">读取失败：' + esc(e.message) + '</div>'; }
}

function starListClose() {
  $('#starMask').hidden = true;
  /* 关窗即清空这轮的内存态：下次打开重新拉，取消过的只剩在回收站里 */
  STARW.items = []; STARW.trash = []; STARW.showTrash = false;
  STARW.edit = ''; STARW.added = new Set();
}

async function starListLoad() {
  let d;
  if (STARW.scope) {
    d = await api('/api/stars/' + encodeURIComponent(state.current) + '/list?folder=' + encodeURIComponent(STARW.scope));
  } else {
    d = await api('/api/stars/' + state.current + '/list');
  }
  STARW.lang = (STARW.scope ? {} : (d.lang || {}));
  STARW.groupsMeta = d.files || [];
  STARW.fileCount = d.file_count | 0;
  const norm = arr => (arr || []).map(it => {
    const f = it.fid || state.current;
    const fInfo = (state.files || []).find(x => x.id === f) || {};
    return Object.assign({}, it, {
      fid: f, wkey: f + '|' + it.key,
      book: it.book || String(fInfo.name || f).replace(/\.pdf$/i, ''),
      npages: it.npages || 0
    });
  });
  STARW.items = norm(d.items);
  STARW.trash = norm(d.trash);
  starwTitlePaint();
  /* 主界面结果页的星标角标只认「当前这本书」，切到文件夹范围也不会混 */
  const curIts = STARW.items.filter(x => x.fid === state.current && !x.deleted);
  state.stars = new Set(curIts.map(x => x.page + ':' + x.bid));
  state.starNeed = new Set(curIts.filter(x => x.needs_tr && !x.has_tr)
                                   .map(x => x.page + ':' + x.bid));
  state.starTodo = curIts.filter(x => x.needs_tr && !x.has_tr).length;
  state.starZh = !!(d.lang && d.lang.zh);
  paintStarUI();
  updateNeedBar();
  try { paintTrDone(); } catch (e) { }
  starwRecalc();
  starListRender();
}

function starwRecalc() {
  const act = STARW.items.filter(x => !x.deleted);
  STARW.todo = act.filter(x => x.needs_tr && !x.has_tr).length;
  STARW.canExport = act.length > 0 && (!STARW.scope && !!STARW.lang.zh || STARW.todo === 0);
  return act;
}

function starwSource(it) {
  const nm = String(it.book || it.fname || STARW.name || '').replace(/\.pdf$/i, '');
  const np = it.npages || STARW.pages || 0;
  return `《${nm}》· 第 ${it.page + 1} 页${np ? `（共 ${np} 页）` : ''} · 块 #${it.bid}`;
}

function starwTags(it) {
  if (it.gone) return '<span class="sw-badge gone">块不在了（可能重解析过）</span>';
  /* 和检索窗一致：译文核实过就在左边亮绿色「已核实翻译」提示；
     取消 / 恢复星标统一由右侧那颗星标按钮负责，左边「★ 已星标」只作状态标。 */
  const tags = [];
  if (it.tv) tags.push('<span class="sw-badge tvok">已核实翻译</span>');
  tags.push('<span class="sw-badge star">★ 已星标</span>');
  if (it.is_img) tags.push('<span class="sw-badge img">整页图片</span>');
  else if (!it.needs_tr) tags.push('<span class="sw-badge zh">无需翻译</span>');
  else if (it.has_tr) tags.push('<span class="sw-badge ok">已译</span>');
  else tags.push('<span class="sw-badge todo">未译</span>');
  return tags.join('');
}

function starwItem(it, inTrash) {
  const dead = it.deleted;
  const wk = starwWKey(it), fid = starwCurFile(it);
  const acts = [];
  if (dead) {
    acts.push(`<button class="mini-btn star-re" data-act="restore" data-key="${esc(wk)}" title="恢复这条星标（回到正常星标清单）">☆ 恢复星标</button>`);
    if (inTrash) acts.push(`<button class="mini-btn danger" data-act="purge" data-key="${esc(wk)}">彻底删除</button>`);
  } else {
    acts.push(`<button class="mini-btn starred" data-act="cancel" data-key="${esc(wk)}" title="点一下取消星标（进回收站，随时能恢复）">★ 取消星标</button>`);
    acts.push(`<button class="mini-btn" data-act="go" data-key="${esc(wk)}" title="跳到这一块：滚到眼前并用蓝框标出 10 秒">定位</button>`);
    if (it.needs_tr && !it.has_tr && !it.gone) {
      acts.push(`<button class="mini-btn primary" data-act="tr" data-key="${esc(wk)}">翻译这条</button>`);
    }
    if (it.needs_tr && it.has_tr && !it.gone) {
      acts.push(`<button class="mini-btn" data-act="retr" data-key="${esc(wk)}" title="强制重新调用引擎再译一遍（不吃缓存；改过术语后想刷新就用它）">重新翻译</button>`);
    }
    /* 译文核实：有译文的条给这颗钮，点一下变「已核实翻译」，整条变绿；再点退回 */
    if (!it.gone && it.has_tr && it.needs_tr !== false) {
      acts.push(it.tv
        ? `<button class="mini-btn tv on" data-act="tv" data-key="${esc(wk)}"
             title="这段译文已人工核实 —— 再点一下退回「未核实翻译」">✓ 已核实翻译</button>`
        : `<button class="mini-btn tv" data-act="tv" data-key="${esc(wk)}"
             title="这段译文我核过了：点一下记成「已核实翻译」，整条变绿">未核实翻译</button>`);
    }
    /* 取消星标用按钮组最左边那颗金色「★ 取消星标」，恢复用同位置的「☆ 恢复星标」 */
  }
  if (it.is_img && !it.gone) {                 /* 图片类星标：只展示整页原图，不出原文/译文两栏 */
    const src = `/api/page/${encodeURIComponent(fid)}/${it.page}`;
    return `
  <div class="sw-item imgitem${dead ? ' dead' : ''}${it.tv ? ' tv' : ''}" data-key="${esc(wk)}">
    <div class="sw-head">
      ${dead ? '' : `<input type="checkbox" class="kw-chk" data-act="sel" data-key="${esc(wk)}"${STARW.sel.has(wk) ? ' checked' : ''}
             title="勾上＝只导出勾中的星标；一条都不勾＝导出全部">`}
      <b class="sw-page">P${it.page + 1}</b>
      <span class="sw-lb">${esc(it.label || 'image')}</span>
      <span class="sw-at" title="星标添加时间">${esc(String(it.at || '').slice(0, 16))}</span>
      ${dead ? '<span class="sw-badge dead">已取消（关窗后进回收站）</span>' : starwTags(it)}
      <span class="sw-spacer"></span>
      ${acts.join('')}
    </div>
    <div class="sw-fullpage"><img src="${src}" alt="第 ${it.page + 1} 页整页图" decoding="async"></div>
    <div class="sw-cell"><div class="sw-cap">⑤ 内容来源 · 页码</div><div class="sw-src">${esc(starwSource(it))}</div></div>
  </div>`;
  }
  /* 术语/专名：中文（EN）这种能拆开的，就地可改、可入库，省得再开译文浮窗。
     版面和交互跟「多关键词检索」完全同一套（共用 termRows：合并去重、已入库只出一个徽标）。 */
  const termHtml = termRows(it, wk, STARW.added, STARW.edit, STARW.warn);
  const trBody = it.trans
    ? `<p class="sw-txt">${esc(it.trans)}</p>`
    : (it.needs_tr
        ? `<p class="sw-none">还没译。看完这段原文再点右上「翻译这条」。</p>`
        : `<p class="sw-none">这块本身是中文，不用翻译。</p>`);
  return `
  <div class="sw-item${dead ? ' dead' : ''}${it.tv ? ' tv' : ''}${STARW.sel.has(wk) ? ' sel' : ''}" data-key="${esc(wk)}">
    <div class="sw-head">
      ${dead ? '' : `<input type="checkbox" class="kw-chk" data-act="sel" data-key="${esc(wk)}"${STARW.sel.has(wk) ? ' checked' : ''}
             title="勾上＝只导出勾中的星标；一条都不勾＝导出全部">`}
      <b class="sw-page">P${it.page + 1}</b>
      <span class="sw-lb">${esc(it.label || 'text')}</span>
      <span class="sw-at" title="星标添加时间">${esc(String(it.at || '').slice(0, 16))}</span>
      ${dead ? '<span class="sw-badge dead">已取消（关窗后进回收站）</span>' : starwTags(it)}
      <span class="sw-spacer"></span>
      ${acts.join('')}
    </div>
    <div class="sw-cols">
      <div class="sw-col"><div class="sw-cap">② 识别原文</div><div class="sw-txt">${esc(it.text || '')}</div></div>
      <div class="sw-col"><div class="sw-cap">③ 翻译内容</div>${trBody}</div>
    </div>
    <div class="sw-bottom">
      <div class="sw-cell"><div class="sw-cap">④ 术语 / 专名</div>${termHtml || '<div class="sw-none">无</div>'}</div>
      <div class="sw-cell"><div class="sw-cap">⑤ 内容来源 · 页码</div><div class="sw-src">${esc(starwSource(it))}</div></div>
    </div>
  </div>`;
}

/* 星标窗口里的多关键词检索：分隔符跟「多关键词检索」一致（「，」「、」「。」「;」「/」和换行），
   空格算词内，英文不分大小写；原文 / 译文 / 术语 / 专名 / 页码 任意一处命中就算这条命中 */
function starwHay(it) {
  if (it.__hay === undefined) {
    const parts = [it.text || '', it.trans || '', it.label || '', it.book || '', 'p' + (it.page + 1), String(it.page + 1)];
    (it.terms || []).forEach(t => parts.push(String(t)));
    (it.names || []).forEach(t => parts.push(String(t)));
    it.__hay = parts.join(' \n ').toLowerCase();
  }
  return it.__hay;
}
function starwMatch(it) {
  if (!STARW.q.length) return true;
  const hay = starwHay(it);
  return STARW.q.some(k => hay.indexOf(k.toLowerCase()) >= 0);
}
function starwSearchGo() {
  const box = $('#starQ');
  const raw = (box && box.value || '').trim();
  STARW.q = raw.split(/[，,、。;；|/\r\n]+/).map(s => s.trim()).filter(Boolean).slice(0, 20);
  starListRender();
  if (!STARW.q.length) return toast('先输入关键词（多个用「，」「、」「。」分隔）', 2600);
  toast(STARW.hit ? `命中 ${STARW.hit} 条星标` : `没有星标命中「${raw}」`, 2600);
}

function starListRender() {
  const act = STARW.items.filter(x => !x.deleted);
  const trn = act.filter(x => x.has_tr).length;
  const trvn = act.filter(x => x.tv).length;
  const todoItems = act.filter(x => !x.gone && x.needs_tr && !x.has_tr);
  const todoView = todoItems;          /* 译完就当场算「已译」，不再赖在未译栏 */
  const untvItems = act.filter(x => !x.gone && x.has_tr && !x.tv);   /* 已译、还没核实的 */
  $('#starStat').textContent = `${act.length} 条 · 已译 ${trn} · 已核实 ${trvn}`
    + (STARW.todo ? ` · 未译 ${STARW.todo}` : '')
    + (STARW.trash.length ? ` · 回收站 ${STARW.trash.length}` : '');
  const gate = $('#starGate');
  let cls = 'ok', msg;
  if (!act.length) {
    cls = 'warn';
    msg = '还没有星标内容。在解析结果的块操作栏点「☆ 星标」，或在译文浮窗点「☆ 星标」。';
  } else if (STARW.lang && STARW.lang.zh
             && /^zh/.test(String((state.settings || {}).tr_to || 'zh'))) {
    msg = `本书是中文材料（汉字占 ${Math.round((STARW.lang.zh_ratio || 0) * 100)}%），不需要翻译，`
        + `星标内容可以直接导出。`;
  } else if (STARW.todo) {
    cls = 'red';
    msg = `有 ${STARW.todo} 条星标还没翻译 —— 可能还没看过内容。逐条点「翻译这条」翻一遍`
        + `；看完译文点「未核实翻译」标成已验证，有相关术语就编辑添加入库。`;
  } else {
    msg = untvItems.length
      ? `${act.length} 条都有译文了：逐条看看译文和术语，确认没问题点「未核实翻译」标成已核实（还有 ${untvItems.length} 条没核实）。`
      : `${act.length} 条的译文都核实过了，可以直接导出（想改术语就点中文名就地改）。`;
  }
  if (gate) { gate.className = 'starw-gate ' + cls; gate.textContent = msg; }
  /* 勾选导出：勾了就只算勾中的那几条（一条没译完就不让导），一条不勾＝全部 */
  const spick = starwPick();
  const spickTodo = spick.filter(x => x.needs_tr && !x.has_tr).length;
  STARW.canExport = spick.length > 0 && (!!(STARW.lang && STARW.lang.zh) || spickTodo === 0);
  if (gate && act.length && STARW.sel.size && spickTodo) {
    gate.className = 'starw-gate warn';
    gate.textContent = `勾中的 ${spick.length} 条里还有 ${spickTodo} 条没翻译 —— 补齐再导，或点「清空勾选」改成整批。`;
  }
  const sbar = $('#starSelBar');
  if (sbar) {
    sbar.hidden = !act.length;
    if (act.length) {
      $('#starSelInfo').innerHTML = STARW.sel.size
        ? `已勾 <b>${STARW.sel.size}</b> 条 · 导出只排这 ${STARW.sel.size} 条`
        : `共 <b>${act.length}</b> 条 · <b>一条都没勾＝导出全部</b>`;
      /* 勾了才出现的「翻译勾选的条目」 */
      const stb = $('#starSelTr');
      if (stb) {
        const need = starwPick().filter(x => x.needs_tr && !x.has_tr && !x.gone).length;
        stb.hidden = !STARW.sel.size;
        stb.disabled = !!STARW.trBusy;
        stb.textContent = STARW.trBusy ? '翻译中…'
          : (need ? `翻译勾选的条目（${need}）` : '翻译勾选的条目');
      }
      /* 勾了才出现的「核实勾选的译文」：把勾中里已译还没核实的一键标成已核实 */
      const ckb = $('#starSelTv');
      if (ckb) {
        /* 只认真正勾中的（勾空＝没勾，绝不当成「全部」去批量核实） */
        const picked = STARW.items.filter(x => !x.gone && !x.deleted && STARW.sel.has(starwWKey(x)));
        const yet = picked.filter(x => x.has_tr && x.needs_tr !== false && !x.tv).length;
        ckb.hidden = !STARW.sel.size;
        ckb.disabled = !yet;
        ckb.textContent = yet ? `核实勾选的译文（${yet}）` : '勾中的译文都核实了';
        ckb.title = yet ? '把勾中的、已译还没核实的一条条标成「已核实翻译」（整条变绿）'
                        : '勾中的译文都已经是「已核实翻译」了';
      }
    }
  }
  const ex = $('#starExport');
  const exp = $('#starExportPlain');
  const sf = $('#starForce');
  if (exp) {
    exp.classList.toggle('off', !act.length);
    exp.textContent = '导出原文+识别文字 PDF（无译文）';
    exp.title = '只出 ① 原文截图 + ② 识别文字，不排译文；没译完也能导';
  }
  if (sf) {
    sf.classList.toggle('off', !act.length);
    sf.textContent = STARW.trBusy && !STARW.canExport ? '直接翻译中…' : '没翻译，直接自动翻译导出（不准确）';
    sf.title = '不等逐条翻译：把还没译的星标整批自动翻一遍，译完直接导出有译文的 PDF（快，但不准确）';
  }
  if (ex) {
    ex.classList.toggle('off', !STARW.canExport);
    ex.textContent = STARW.canExport
      ? `导出原文+识别文字+翻译+术语 PDF（${spick.length}）`
      : '导出原文+识别文字+翻译+术语 PDF';
    ex.title = STARW.canExport ? '导出星标 PDF：①原文截图 ②识别文字 ③翻译 ④术语（中文条目不出译文栏）' : '先把星标里的外文条目翻译完（本身是中文的条目不用译）；只想出原文就用旁边那颗无译文版';
  }
  const tn = $('#starTrashN'); if (tn) tn.textContent = STARW.trash.length;
  const tp = $('#starTrashPurge'); if (tp) tp.hidden = !STARW.trash.length;
  const tg = $('#starTrashTg'); if (tg) tg.classList.toggle('on', STARW.showTrash);
  /* 「全部 / 未译」两个筛选页签 */
  const fa = $('#swfAll'), ft = $('#swfTodo');
  if (fa) fa.textContent = act.length;
  if (ft) ft.textContent = todoView.length;
  $$('#starFilter .swf').forEach(b => b.classList.toggle('on', b.dataset.f === STARW.filter));
  /* 未译页签只列还没译的那一类；「全部」保留刚取消的灰条 */
  const showListAll = (STARW.filter === 'todo') ? todoView : STARW.items;
  const filtered = STARW.q.length ? showListAll.filter(it => starwMatch(it)) : showListAll;
  const groups = starwGroupsOf(filtered);
  const flatN = groups.reduce((acc, g) => acc + g.items.length, 0);
  STARW.hit = flatN;
  if ($('#starQHint')) {
    $('#starQHint').textContent = STARW.q.length
      ? `关键词：${STARW.q.join(' ｜ ')} · 命中 ${flatN} 条`
      : (STARW.scope ? '多本书按书分组；组内按上方排列方式排序，导出的 PDF 顺序也跟着变' : '英文不分大小写；填了词就只在命中的星标里翻');
  }
  if (STARW.q.length && $('#starStat')) {
    $('#starStat').textContent += ` · 命中 ${flatN}`;
  }
  const grpHtml = g => {
    const body = g.items.map(it => starwItem(it, false)).join('');
    if (!STARW.scope) return body;
    const bname = String(g.meta.name || (g.items[0] || {}).fname || (g.items[0] || {}).book || g.fid).replace(/\.pdf$/i, '');
    const ptot = g.meta.pages || (g.items[0] && g.items[0].npages) || 0;
    return `<div class="fkw-fgroup"><div class="fkw-fhead"><b>${esc(bname)}</b>`
      + `<span class="fkw-tag">${g.items.length} 条</span>`
      + (ptot ? `<span class="fkw-fn">共 ${ptot} 页</span>` : '')
      + `</div>` + body + `</div>`;
  };
  let html = groups.map(grpHtml).join('');
  if (!STARW.items.length) html = STARW.scope ? `<div class="sw-empty">「${esc(STARW.scopeName || '这个范围')}」里还没有星标</div>` : '<div class="sw-empty">还没有星标</div>';
  else if (!flatN) {
    html = STARW.q.length
      ? `<div class="sw-empty">没有星标命中「${esc(STARW.q.join(' '))}」 —— 换个词，或点「清空」看全部</div>`
      : '<div class="sw-empty">没有未译的星标 —— 全都译过了（不想译的可以取消星标）</div>';
  }
  if (STARW.showTrash) {
    /* 本轮刚取消、还灰在列表里的那条，回收站面板先不重复列一遍 */
    const loose = starwSortItems(STARW.trash.filter(t => !STARW.items.some(i => starwWKey(i) === starwWKey(t) && i.deleted)), true);
    html += `<div class="sw-trashbox">
      <div class="sw-trashhead">回收站 · ${STARW.trash.length} 条
        <span class="sw-tiptext">取消星标的内容都在这儿，可以恢复或彻底删除</span></div>
      ${loose.length
        ? loose.map(it => starwItem(it, true)).join('')
        : '<div class="sw-empty" style="padding:10px 0">刚取消的那几条还在上面灰着，关窗后就只留在这里</div>'}
    </div>`;
  }
  const sl = $('#starList'); const keepTop = sl ? sl.scrollTop : 0;
  sl.innerHTML = html;
  try { sl.scrollTop = keepTop; } catch (e) { }
  try { markTermsIn(sl); } catch (e) { }        /* 原文、译文里命中术语的都加粗 */
}

async function starwPost(url, body) {
  return api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body) });
}

/* 星标窗口里就地入库一条术语/专名（跟多关键词检索同一套：入库后卡片局部重画，
   本次新加的记住 id，好在同一行给出「取消入库」） */
function starwFind(key) {
  return STARW.items.find(x => starwWKey(x) === key) || STARW.trash.find(x => starwWKey(x) === key) || null;
}

/* 只在卡片上改「已入库」标记，不整页重拉：滚动位置和别的卡片都不跳 */
function starwTermMark(key, zh, on) {
  const it = starwFind(key);
  if (!it) return;
  const tag = String(zh || '').replace(/\s+/g, '').toLowerCase();
  const mark = s => {
    const raw = String(s).replace(/(\s*·\s*已入库)+/g, '').trim();
    const mm = raw.match(/^(.+?)（(.+?)）$/);
    const z = (mm ? mm[1] : raw).replace(/\s+/g, '').toLowerCase();
    if (!tag || z !== tag) return s;
    return on ? raw + ' · 已入库' : raw;
  };
  it.terms = (it.terms || []).map(mark);
  it.names = (it.names || []).map(mark);
}

/* 改一条术语的中文名 / 英文写法（就地重写卡片上的那串「中文（EN）」） */
function starTermReplace(key, oldZh, zh, en) {
  const it = starwFind(key);
  if (!it) return;
  const oldTag = String(oldZh || '').replace(/\s+/g, '').toLowerCase();
  const fix = s => {
    const raw = String(s);
    const inD = /已入库/.test(raw);
    const base = raw.replace(/(\s*·\s*已入库)+/g, '').trim();
    const mm = base.match(/^(.+?)（(.+?)）$/);
    const z = (mm ? mm[1] : base).replace(/\s+/g, '').toLowerCase();
    if (!oldTag || z !== oldTag) return s;
    return zh + '（' + en + '）' + (inD ? ' · 已入库' : '');
  };
  it.terms = (it.terms || []).map(fix);
  it.names = (it.names || []).map(fix);
}

/* 只重画这一张卡片：清单不整页重排，滚动位置和别的卡片都不跳动 */
function starCardRefresh(key) {
  const list = $('#starList');
  const it = starwFind(key);
  if (!list || !it) { starListRender(); return; }
  const el = list.querySelector('.sw-item[data-key="' + String(key).replace(/"/g, '\\"') + '"]');
  const box = document.createElement('div');
  box.innerHTML = starwItem(it, !!it.deleted);
  const fresh = box.firstElementChild;
  if (!el || !fresh) { starListRender(); return; }
  const y0 = el.getBoundingClientRect().top;
  el.replaceWith(fresh);
  const y1 = fresh.getBoundingClientRect().top;
  if (Math.abs(y1 - y0) > 1) { list.scrollTop += (y1 - y0); }
  fresh.classList.add('flash');
  setTimeout(() => { try { fresh.classList.remove('flash'); } catch (e) { } }, 1100);
}

async function starwAddTerm(key, zh, en, id, btn, silent) {
  if (!zh || !en) return false;
  if (btn) { btn.disabled = true; btn.textContent = '写入中…'; }
  try {
    const d = await api('/api/glossary/add', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zh: zh, en: en }) });
    /* 英文写法被别的术语占了：后端只存了中文名、英文没绑上 —— 得说清楚，别让人以为整套都进去了 */
    const cf = (d && d.conflicts) || [];
    const wid = id || (key + '~' + String(zh).replace(/\s+/g, '').toLowerCase());
    if (cf.length) STARW.warn.set(wid, '「' + cf[0].en + '」已被「' + cf[0].owner + '」占用，这次只存了中文名。点中文名换个英文写法再回车');
    else STARW.warn.delete(wid);
    starwTermMark(key, zh, true);
    if (id) STARW.added.add(id);
    starCardRefresh(key);
    if (!silent) {
      toast(cf.length
        ? `已入库：${zh}；但「${cf[0].en}」已被「${cf[0].owner}」占用，英文写法没绑上。点中文名换个英文写法重填即可`
        : `已入库：${zh}（${en}）`, cf.length ? 5600 : 3200);
    }
    if (typeof glLoad === 'function') glLoad();
    if (!silent) await trSyncTerms(zh, cf.length ? '' : en);
    return true;
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '入库'; }
    toast('入库失败：' + (e.message || ''), 3800);
    return false;
  }
}

/* 取消入库：只对「本次刚加的」开放（卡片上也只有这种才出按钮） */
async function starwDelTerm(key, zh, id, btn) {
  if (!zh) return;
  if (btn) { btn.disabled = true; btn.textContent = '移除中…'; }
  try {
    await api('/api/glossary/delete', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zh: zh }) });
    starwTermMark(key, zh, false);
    if (id) STARW.added.delete(id);
    STARW.warn.delete(id || (key + '~' + String(zh).replace(/\s+/g, '').toLowerCase()));
    starCardRefresh(key);
    toast('已取消入库：' + zh + '。要重新加回来点同一条的「入库」即可。', 3600);
    if (typeof glLoad === 'function') glLoad();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '取消入库'; }
    toast('取消失败：' + (e.message || ''), 3800);
  }
}

/* 点中文名 → 就地变两个输入框（中文名 / 英文写法） */
function starwTermEdit(key, id) {
  STARW.edit = STARW.edit === id ? '' : id;
  starListRender();
  if (STARW.edit) starwFocusEdit();
}

function starwFocusEdit() {
  const el = document.querySelector('#starList .sw-termwrap.editing .sw-tedit-zh');
  if (!el) return;
  try { el.focus(); el.select(); } catch (e) { }
}

/* 回车 = 改词 + 自动入库 + 立刻重译这一块（只改名不入库、或入库了不重译，看着都像「改了没用」） */
async function starSaveEdit(key, box) {
  box = box || document.querySelector('#starList .sw-termwrap.editing');
  if (!box) return;
  const zh = (box.querySelector('.sw-tedit-zh') || {}).value || '';
  const en = (box.querySelector('.sw-tedit-en') || {}).value || '';
  const z = zh.trim(), e = en.trim();
  if (!z) return toast('中文名不能空：它就是术语库的主键', 3000);
  if (!e) return toast('英文写法不能空，不然翻了也套不上', 3000);
  const oldId = key + '~' + (box.dataset.zh || '');
  const id = key + '~' + z.replace(/\s+/g, '').toLowerCase();
  if (oldId !== id) STARW.added.delete(oldId);
  starTermReplace(key, box.dataset.zh || '', z, e);
  STARW.edit = '';
  starCardRefresh(key);
  toast('已改：' + z + '（' + e + '）· 正在入库并重译这一块…', 3000);
  const ok = await starwAddTerm(key, z, e, id, null, true);
  if (!ok) return;
  await starwTranslate(key, true);
}

/* 翻译完把这一条滚到眼前、闪一下，别让人找不到刚译的在哪 */
function starwScrollTo(key, flash) {
  const list = $('#starList');
  if (!list) return;
  const el = list.querySelector(`.sw-item[data-key="${String(key).replace(/"/g, '\\"')}"]`);
  if (!el) return;
  try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { el.scrollIntoView(); }
  if (flash !== false) {
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1200);
  }
}

async function starwCancel(key) {
  const it = STARW.items.find(x => starwWKey(x) === key);
  if (!it || it.deleted) return;
  it.deleted = true;
  starwRecalc();
  starListRender();
  try {
    await starwPost('/api/star/' + starwCurFile(it), { page: it.page, bid: it.bid, star: false });
    if (state.stars && it.fid === state.current) state.stars.delete(it.page + ':' + it.bid);
    STARW.trash = STARW.trash.filter(t => starwWKey(t) !== key);
    STARW.trash.unshift(Object.assign({}, it, { deleted: true, deleted_at: starwLocalTs() }));
    paintStarUI();
    starwRecalc();
    starListRender();
    renderResultTab();
    try { await loadStarKeys(); } catch (e2) { }
    toast('已取消星标 · 这轮先灰着，关窗后进回收站，随时能恢复', 3800);
  } catch (e) {
    it.deleted = false;
    STARW.trash = STARW.trash.filter(t => starwWKey(t) !== key);
    starwRecalc(); starListRender();
    toast('取消失败：' + e.message, 3600);
  }
}

async function starwRestore(key) {
  const it = starwFind(key);
  if (!it) return;
  try {
    await starwPost('/api/star/' + starwCurFile(it), { page: it.page, bid: it.bid, star: true });
    STARW.trash = STARW.trash.filter(x => starwWKey(x) !== key);
    const inList = STARW.items.find(x => starwWKey(x) === key);
    if (inList) inList.deleted = false;
    else STARW.items.push(Object.assign({}, it, { deleted: false }));
    if (state.stars && it.fid === state.current) state.stars.add(it.page + ':' + it.bid);
    await starListLoad();                  /* 重新取一遍，译文/术语都是最新的 */
    renderResultTab();
    toast('已恢复星标', 2400);
  } catch (e) { toast('恢复失败：' + e.message, 3600); }
}

async function starwPurge(key) {
  const it = STARW.trash.find(x => starwWKey(x) === key);
  if (!it) return;
  try {
    await starwPost('/api/star/' + starwCurFile(it) + '/purge', { page: it.page, bid: it.bid });
    STARW.trash = STARW.trash.filter(x => starwWKey(x) !== key);
    STARW.items = STARW.items.filter(x => !(starwWKey(x) === key && x.deleted));
    starListRender();
    toast('已彻底删除', 2000);
  } catch (e) { toast('删除失败：' + e.message, 3600); }
}

async function starwPurgeAll() {
  if (!STARW.trash.length) return;
  const ok = await askConfirm({ title: '清空星标回收站', text: `回收站里 ${STARW.trash.length} 条会彻底删除，之后无法恢复。`, ok: '清空' });
  if (!ok) return;
  try {
    const fids = Array.from(new Set(STARW.trash.map(starwCurFile)));
    for (const f of fids) await starwPost('/api/star/' + f + '/purge', { all: true });
    STARW.trash = [];
    STARW.items = STARW.items.filter(x => !x.deleted);
    starListRender();
    toast('回收站已清空', 2000);
  } catch (e) { toast('清空失败：' + e.message, 3600); }
}

async function starwTranslate(key, force) {
  const it = STARW.items.find(x => starwWKey(x) === key);
  if (!it) return;
  toast(force ? '正在重新翻译 P' + (it.page + 1) + ' 这一块（不吃缓存）…'
              : '正在翻译 P' + (it.page + 1) + ' 这一块…', 4000);
  try {
    const d = await api('/api/translate', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: starwCurFile(it), page: it.page, block: it.bid, force: !!force }) });
    it.trans = (d.zh || '').trim();
    it.has_tr = !!it.trans;
    it.needs_tr = true;
    it.terms = (d.terms || []).filter(t => t.zh && t.en)
      .map(t => t.zh + '（' + t.en + '）' + (t.in_glossary ? ' · 已入库' : ''));
    it.names = (d.names || []).filter(n => n.en && n.zh)
      .map(n => n.zh + '（' + n.en + '）' + (n.in_glossary ? ' · 已入库' : ''));
    /* 译完只多一条「已译」：检查状态不动，要算已检查得自己点「检查」 */
    starwRecalc(); starListRender();
    try { termBadge(); } catch (e) { }   /* 刚译完：待确认术语的角标要涨 */
    starwScrollTo(key);                       /* 译完滚到这一条：窗口不关，就地看译文和术语 */
    try { await loadStarKeys(); } catch (e) { }
    toast(it.has_tr ? '译完了 · P' + (it.page + 1) : '返回空译文，再试一次或换个引擎', 3000);
  } catch (e) {
    if (/无需翻译|没有英文/.test(e.message)) {
      it.needs_tr = false; starwRecalc(); starListRender();
      try { await loadStarKeys(); } catch (e2) { }
      toast('这块没有英文，本来就不用翻译', 3000);
    } else {
      toast('翻译失败：' + e.message, 4200);
    }
  }
}

/* 勾选后一键把勾中的星标逐条翻完（人工触发，所以译完都记成已检查） */
async function starTranslateSel() {
  const list = starwPick().filter(x => x.needs_tr && !x.has_tr && !x.gone);
  if (!list.length) return toast('勾中的星标都译过了；想重译请单条点「重新翻译」', 3400);
  STARW.trBusy = true; starListRender();
  let ok = 0, fail = 0;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    toast(`正在翻译勾中的星标 ${i + 1}/${list.length}（P${it.page + 1}）…`, 120000);
    try {
      const d = await api('/api/translate', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: starwCurFile(it), page: it.page, block: it.bid }) });
      it.trans = (d.zh || '').trim();
      it.has_tr = !!it.trans;
      /* 译完不改检查状态：翻译跟检查是两件事，检查要自己点「检查」 */
      it.terms = (d.terms || []).filter(t => t.zh && t.en)
        .map(t => t.zh + '（' + t.en + '）' + (t.in_glossary ? ' · 已入库' : ''));
      it.names = (d.names || []).filter(nn => nn.en && nn.zh)
        .map(nn => nn.zh + '（' + nn.en + '）' + (nn.in_glossary ? ' · 已入库' : ''));
      ok++;
    } catch (e) {
      fail++;
      if (/无需翻译|没有英文/.test(e.message)) it.needs_tr = false;
    }
    starwRecalc(); starListRender();
  }
  STARW.trBusy = false; starwRecalc(); starListRender();
  try { await loadStarKeys(); } catch (e) { }
  toast(`勾选的星标译完 ${ok} 条` + (fail ? ` · 失败 ${fail} 条` : '') + '（译文归译文，检查还得自己点）', 5200);
}

/* 星标窗口里就地「未核实翻译 / 已核实翻译」：写 trverified.json（和结果页、三栏同一份）。
   核实只是「这段译文我核过了」，不写译文缓存，也不碰检查。 */
async function starwMarkTv(key) {
  const it = STARW.items.find(x => starwWKey(x) === key);
  if (!it || it.deleted) return;
  if (!it.vkey) return toast('这一条拿不到坐标键（可能重解析过），先在结果页里核对一遍再标', 3800);
  const on = !it.tv;
  try {
    await api('/api/trverified/' + starwCurFile(it), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: it.page, keys: [it.vkey], verified: on }) });
  } catch (e) { return toast('保存失败：' + e.message, 3200); }
  it.tv = on;
  try { if (it.fid === state.current) { const s = trvSet(it.page); if (on) s.add(it.vkey); else s.delete(it.vkey); } } catch (e) { }
  try { if (it.fid === state.current && it.page === state.page) { renderResultTab(); } } catch (e) { }
  try { triPaintMarks(); } catch (e) { }
  starwRecalc(); starListRender();
  starwScrollTo(key, false);
  toast(on ? `已核实这段译文 · P${it.page + 1}` : `已退回未核实翻译 · P${it.page + 1}`, 2600);
}

/* 勾选的星标一键核实译文：所勾里已译还没核实的全部补上；都核实了就提示一句 */
async function starTvSel() {
  /* 只处理真正勾中的；一条都没勾就什么都不做（勾空＝导全部，但批量核实绝不默认全部） */
  const list = STARW.items.filter(x => !x.gone && !x.deleted && STARW.sel.has(starwWKey(x)));
  if (!list.length) return toast('先在左边勾上要核实的条目，再点批量核实', 3000);
  const need = list.filter(x => x.has_tr && x.needs_tr !== false && !x.tv);
  if (!need.length) {
    toast(`勾选的 ${list.length} 条译文都已经核实过了`, 3000);
    return;
  }
  const noKey = need.filter(x => !x.vkey);
  const ok = need.filter(x => !!x.vkey);
  const byGroup = {};
  ok.forEach(x => {
    const gk = starwCurFile(x) + '|' + x.page;
    if (!byGroup[gk]) byGroup[gk] = { fid: starwCurFile(x), pg: x.page, rows: [] };
    byGroup[gk].rows.push(x);
  });
  let done = 0;
  for (const gk of Object.keys(byGroup)) {
    const g = byGroup[gk], rows = g.rows;
    try {
      await api('/api/trverified/' + g.fid, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ page: g.pg, keys: rows.map(x => x.vkey), verified: true }) });
    } catch (e) { toast('批量核实失败：' + e.message, 3600); break; }
    rows.forEach(x => {
      x.tv = true;
      try { if (x.fid === state.current) trvSet(x.page).add(x.vkey); } catch (e) { }
    });
    done += rows.length;
  }
  try { if (need.some(x => x.fid === state.current && x.page === state.page)) { renderResultTab(); } } catch (e) { }
  try { triPaintMarks(); } catch (e) { }
  starwRecalc(); starListRender();
  toast(`已把勾选的 ${done} 条译文标成「已核实翻译」`
    + (noKey.length ? ` · ${noKey.length} 条拿不到坐标键，没标（重解析过的话先在结果页核对）` : ''), 4600);
}

/* ---------------- 待确认术语窗口：翻译里冒出来、术语库还没收录的 ----------------
   数据源＝这本书「人工翻译过」的块，译文里带的术语与专名（后端 /api/terms/pending）。
   交互：点中文就地编辑，回车＝完成并入库；不要的点「排除」。
   入库/排除后这行不消失（还能再点开改），关窗后才从清单里退场。 */
const TERM = { items: [], name: '', pages: 0, q: '', hit: 0, busy: false, editing: null };

function termKeyEsc(k) { return String(k).replace(/"/g, '\\"'); }

async function termBadge() {
  const el = $('#termPendingN');
  if (!el || !state.current) { if (el) el.textContent = '0'; return; }
  try {
    const d = await api('/api/terms/pending?count=1&file=' + encodeURIComponent(state.current));
    el.textContent = d.total | 0;
    const btn = $('#btnTermPending');
    if (btn) btn.classList.toggle('zero', !(d.total | 0));
  } catch (e) { /* 静默：只是个角标 */ }
}

async function termOpen() {
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  TERM.items = []; TERM.q = ''; TERM.hit = 0; TERM.editing = null;
  TERM.name = (state.files.find(x => x.id === state.current) || {}).name || '';
  TERM.pages = (state.result.pages || []).length;
  if ($('#termQ')) $('#termQ').value = '';
  $('#termMask').hidden = false;
  winOpen('term');
  $('#termFile').textContent = TERM.name || '—';
  $('#termList').innerHTML = '<div class="tg-loading">读取待确认术语…</div>';
  try { await termLoad(); }
  catch (e) { $('#termList').innerHTML = '<div class="tg-loading">读取失败：' + esc(e.message) + '</div>'; }
}

async function termLoad() {
  const d = await api('/api/terms/pending?file=' + encodeURIComponent(state.current));
  TERM.items = (d.items || []).map(x => Object.assign({}, x, { state: '', savedZh: '' }));
  termRender();
}

function termClose() {
  $('#termMask').hidden = true;
  /* 关窗就把入库/排除过的行清掉：下次开窗只留还没处理的 */
  TERM.items = TERM.items.filter(x => !x.state);
  TERM.editing = null;
  try { termBadge(); } catch (e) { }
  try { if (typeof glLoad === 'function') glLoad(); } catch (e) { }
}

function termItemHtml(it) {
  const st = it.state || '';
  const tags = [`<span class="sw-badge tw-n">出现 ${it.count} 次</span>`];
  if (it.where) tags.push(`<span class="sw-badge tw-where">${esc(it.where)}</span>`);
  if (it.kind === 'name') tags.push('<span class="sw-badge tw-kind">专名</span>');
  /* 「定位」摆在动作组最前面（和星标清单一个习惯）：跳到这个词出现的那一块，
     看看到底是哪段文字、译得对不对 */
  const goBtn = (it.hits && it.hits.length)
    ? `<button class="mini-btn" data-tact="go" title="跳到这个词出现的那一段（P${it.hits[0].page + 1} · 块 #${esc(it.hits[0].bid)}）">定位</button>`
    : '<button class="mini-btn" data-tact="go" disabled title="这条没有可定位的译文片段">定位</button>';
  const acts = goBtn + (st === 'added'
    ? '<span class="sw-badge ok">已入库</span><button class="mini-btn" data-tact="edit">再改</button>'
    : st === 'skipped'
      ? '<span class="sw-badge dead">已排除</span><button class="mini-btn" data-tact="skip">撤销排除</button>'
      : '<button class="mini-btn" data-tact="edit">编辑</button>'
        + '<button class="mini-btn primary" data-tact="add">入库</button>'
        + '<button class="mini-btn" data-tact="skip">排除</button>');
  const hits = (it.hits || []).slice(0, 2).map(h =>
    `<div class="tw-hit">P${h.page + 1} · 块 #${esc(h.bid)}：${esc(h.zh || '')}</div>`).join('');
  return `
  <div class="tw-item${st ? ' tw-' + st : ''}" data-key="${esc(it.key)}">
    <div class="tw-head">
      <span class="tw-en">${esc(it.en)}</span>
      ${tags.join('')}
      <span class="sw-spacer"></span>
      ${acts}
    </div>
    <div class="tw-body">
      <div class="tw-zh${st === 'added' ? ' done' : ''}" data-tact="edit" data-key="${esc(it.key)}"
           title="点这里就地改中文；回车＝完成并入库，Esc＝不改">${esc(it.zh)}</div>
      ${hits || '<div class="tw-hit">（这条没有可引用的译文片段）</div>'}
    </div>
  </div>`;
}

function termRender() {
  const list = TERM.items.filter(x => !TERM.q || termMatch(x));
  TERM.hit = list.length;
  const added = TERM.items.filter(x => x.state === 'added').length;
  const skipped = TERM.items.filter(x => x.state === 'skipped').length;
  if ($('#termStat')) {
    $('#termStat').textContent = `${TERM.items.length} 条待确认`
      + (added ? ` · 已入库 ${added}` : '') + (skipped ? ` · 已排除 ${skipped}` : '')
      + (TERM.q ? ` · 命中 ${list.length}` : '');
  }
  const gate = $('#termGate');
  if (gate) {
    if (!TERM.items.length) {
      gate.className = 'starw-gate ok';
      gate.textContent = '这本书里翻译过的内容，术语库都收齐了 —— 没有待确认的术语。'
        + '（清单只从「人工点过翻译」的块里取词，导出时批量翻的不算。）';
    } else {
      gate.className = 'starw-gate warn';
      gate.textContent = `${TERM.items.length} 条术语还没进术语库 —— 抓错的点「排除」（以后不再出现），`
        + `要用的点中文就地改，回车就入库。入库的条目留在窗里还能再改，关窗后才退场。`;
    }
  }
  if ($('#termQHint')) {
    $('#termQHint').textContent = TERM.q ? `关键词：${TERM.q} · 命中 ${list.length} 条`
      : '点中文就地编辑，回车＝完成并入库；不要的点「排除」，以后不再出现';
  }
  const box = $('#termList');
  if (!box) return;
  const top = box.scrollTop;
  box.innerHTML = list.length ? list.map(termItemHtml).join('')
    : `<div class="sw-empty">${TERM.items.length
        ? '没有命中「' + esc(TERM.q) + '」的术语 —— 换个词，或点「清空」'
        : '没有待确认的术语：这本书人工译过的块里，术语库里都收齐了'}</div>`;
  try { box.scrollTop = top; } catch (e) { }
}

function termMatch(it) {
  const q = TERM.q.toLowerCase();
  return (it.en || '').toLowerCase().indexOf(q) >= 0
    || (it.zh || '').indexOf(TERM.q) >= 0;
}

/* 定位：跳到这个词出现的那一块。先关窗（窗口铺满半个屏，不关就看不见结果），
   关窗时已入库 / 已排除的行本来也会退场；跳到那页再把那一段刷成高亮。 */
function termGo(key) {
  const it = TERM.items.find(x => x.key === key);
  if (!it) return;
  const h = (it.hits || [])[0];
  if (!h) return toast('这条没有可定位的译文片段（只记了页码，没记块号）', 2800);
  if (TERM.editing) { try { termCommit(TERM.editing, false); } catch (e) { } }
  const pg = h.page | 0, bid = String(h.bid || '');
  termClose();
  Promise.resolve(gotoPage(pg)).then(() => {
    const cur = currentPage();
    const blk = cur ? (cur.blocks || []).find(b => String(b.id) === bid) : null;
    const bb = blk && blk.bbox ? blk.bbox.join(',') : '';
    try { highlightByBbox(bb, false, bid); } catch (e) { }
    /* 换页后结果区还会被重画一次（高亮靠 state.hl 恢复），第一次 scrollIntoView
       落在旧节点上会被冲掉：等重画完再滚一次，块就真在眼前了 */
    setTimeout(() => {
      const a = document.querySelector('#resultDoc .rblock.active');
      if (a) { try { a.scrollIntoView({ block: 'center' }); } catch (e) { } }
    }, 420);
    toast('已跳到 P' + (pg + 1) + (bid !== '' ? ' · 块 #' + bid : ''), 2800);
  });
}

/* 点中文＝就地编辑（全选，直接打就是全部替换） */
function termEdit(key) {
  const it = TERM.items.find(x => x.key === key);
  if (!it) return;
  if (it.state === 'skipped') return toast('这条排除了，关窗后就从清单里消失；想反悔先点「撤销排除」', 3400);
  const el = document.querySelector(`#termList .tw-item[data-key="${termKeyEsc(key)}"] .tw-zh`);
  if (!el) return;
  if (TERM.editing && TERM.editing !== el) termCommit(TERM.editing, false);
  TERM.editing = el;
  el.dataset.key = key;
  el.contentEditable = 'true';
  el.classList.add('editing');
  el.focus();
  try {
    const r = document.createRange(); r.selectNodeContents(el);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  } catch (e) { }
}

async function termCommit(el, showToast) {
  if (!el) return;
  const key = el.dataset.key;
  const it = TERM.items.find(x => x.key === key);
  el.contentEditable = 'false';
  el.classList.remove('editing');
  if (TERM.editing === el) TERM.editing = null;
  if (!it) return;
  const val = (el.textContent || '').replace(/\s+/g, '').trim();
  if (!val) { el.textContent = it.zh; return toast('中文名不能空着', 2600); }
  if (it.state === 'added' && val === it.zh) { el.textContent = it.zh; return; }
  el.textContent = val;
  await termAdd(it, val);
  if (showToast === false) return;
}

async function termAdd(it, zh) {
  const body = { zh: zh, en: it.en };
  if (it.state === 'added' && it.savedZh && it.savedZh !== zh) body.old_zh = it.savedZh;
  try {
    const d = await api('/api/terms/pending/add', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    if (d.conflict) {
      toast(`「${it.en}」在库里已经归到「${d.conflict.owner}」，这条没能并进去；要改请到「校对工具 · 术语库」`, 5600);
      it.zh = it.savedZh || it.zh;
      termRender();
      return;
    }
    it.zh = zh;
    it.savedZh = zh;
    it.state = 'added';
    termRender();
    toast(`已入库：${zh}（${it.en}）`, 3000);
    try { termBadge(); } catch (e) { }
    if (typeof glLoad === 'function') { try { glLoad(); } catch (e) { } }
    try { await trSyncTerms(zh, it.en); } catch (e) { }
  } catch (e) {
    it.zh = it.savedZh || it.zh;
    termRender();
    toast('入库失败：' + (e.message || ''), 4200);
  }
}

async function termSkip(key) {
  const it = TERM.items.find(x => x.key === key);
  if (!it) return;
  const on = it.state !== 'skipped';
  try {
    await api('/api/terms/pending/skip', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zh: it.zh, en: it.en, skip: on }) });
  } catch (e) { return toast('保存失败：' + e.message, 3200); }
  it.state = on ? 'skipped' : '';
  termRender();
  toast(on ? `已排除：${it.en}（以后不再进清单）` : `已放回待确认：${it.en}`, 3000);
  try { termBadge(); } catch (e) { }
}

function termSearchGo() {
  const v = ($('#termQ') && $('#termQ').value || '').trim();
  TERM.q = v;
  termRender();
  return TERM.hit;
}

function termBind() {
  if (!$('#termMask')) return;
  if ($('#btnTermPending')) $('#btnTermPending').onclick = termOpen;
  $('#btnCloseTerm').onclick = termClose;
  $('#termDone').onclick = termClose;
  $('#termMask').onclick = e => {
    if (e.target.id === 'termMask') toast('点右下「完成」或右上 ✕ 才关窗（怕误关丢进度）', 2600);
  };
  if ($('#termQGo')) $('#termQGo').onclick = () => termSearchGo();
  if ($('#termQClear')) $('#termQClear').onclick = () => {
    if ($('#termQ')) $('#termQ').value = '';
    if (TERM.editing) termCommit(TERM.editing, false);
    TERM.q = ''; termRender();
  };
  if ($('#termQ')) {
    $('#termQ').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); termSearchGo(); }
      else if (e.key === 'Escape') { e.preventDefault(); $('#termQClear').click(); }
    });
    $('#termQ').addEventListener('input', e => {
      if (!e.target.value.trim() && TERM.q) { TERM.q = ''; termRender(); }
    });
  }
  $('#termList').onclick = e => {
    const zh = e.target.closest('.tw-zh');
    const b = e.target.closest('[data-tact]');
    const item = e.target.closest('.tw-item');
    const key = (b && b.dataset.tact !== 'edit' ? (b.closest('.tw-item') || {}).dataset.key : null)
      || (item && item.dataset.key);
    if (!key) return;
    const act = (b || {}).dataset ? b.dataset.tact : '';
    if (act === 'skip') return termSkip(key);
    if (act === 'go') return termGo(key);
    if (act === 'add') {
      const it = TERM.items.find(x => x.key === key);
      if (!it) return;
      if (TERM.editing) termCommit(TERM.editing, false);
      return termAdd(it, it.zh);
    }
    if (act === 'edit') {
      /* 「再改」按钮：先清掉上次的「已入库」态再进编辑，改完照样重新入库 */
      return termEdit(key);
    }
    if (zh) { e.preventDefault(); return termEdit(key); }
  };
  /* 编辑态：回车＝完成并入库，Esc＝不改（恢复原文），失焦也提交 */
  $('#termList').addEventListener('keydown', e => {
    const el = e.target.closest('.tw-zh');
    if (!el || el.contentEditable !== 'true') return;
    if (e.key === 'Enter') {
      e.preventDefault();
      el.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const it = TERM.items.find(x => x.key === el.dataset.key);
      el.textContent = it ? (it.savedZh || it.zh) : el.textContent;
      el.contentEditable = 'false';
      el.classList.remove('editing');
      if (TERM.editing === el) TERM.editing = null;
      el.blur();
    }
  });
  $('#termList').addEventListener('blur', e => {
    const el = e.target.closest && e.target.closest('.tw-zh');
    if (el && el.contentEditable === 'true') termCommit(el, false);
  }, true);
  termBadge();
}

/* 导出统一走后台任务（与检索窗同一个进度条）：顺序＝窗口当前排列顺序，支持跨文件 */
async function starwExport(plain) {
  const list = starwPick();
  if (!list.length) return toast('还没有星标内容', 2600);
  const pickTodo = list.filter(x => x.needs_tr && !x.has_tr && !x.gone).length;
  if (!plain && !STARW.canExport) {
    const gate = $('#starGate');
    if (gate) { gate.classList.add('flash'); setTimeout(() => gate.classList.remove('flash'), 900); }
    return toast(`还有 ${pickTodo} 条没翻译 —— 先把它们译完、核对译文再导出；只想出原文就点旁边那颗「导出原文+识别文字 PDF（无译文）」`, 4800);
  }
  const pairs = list.map(it => [starwCurFile(it), it.key]);
  const res = await runJobExport('/api/star/export_job',
    { pairs, plain: !!plain, translate: false, scope_name: starwExportScopeName() },
    plain ? '排版星标「原文+识别文字」PDF' : '排版星标内容汇编 PDF');
  if (res && res.ok) {
    toast(plain ? `已导出 ${list.length} 条星标（无译文）` : `已导出 ${list.length} 条星标 PDF（原文+识别文字+翻译+术语）`, 4400);
  }
}

/* 不等逐条翻译：后台任务把还没译的先自动翻一遍再导（有进度条、可取消），导完刷新清单 */
async function starwForceExport() {
  const list = starwPick();
  if (!list.length) return toast('还没有星标内容', 2600);
  const need = list.filter(x => x.needs_tr && !x.has_tr && !x.gone);
  if (!need.length) return starwExport(false);
  const pairs = list.map(it => [starwCurFile(it), it.key]);
  const res = await runJobExport('/api/star/export_job',
    { pairs, plain: false, translate: true, scope_name: starwExportScopeName() },
    '自动翻译 + 排版星标 PDF');
  if (res && res.ok) {
    try { await starListLoad(); } catch (e) { }
    toast(`已自动补译并导出 ${list.length} 条星标（记得回来核实译文再定稿）`, 5200);
  }
}

function starListBind() {
  if (!$('#starMask')) return;
  $('#btnStarList').onclick = () => starListOpen('all');
  if ($('#starFilter')) $('#starFilter').onclick = e => {
    const b = e.target.closest('.swf');
    if (!b) return;
    const f = b.dataset.f;
    STARW.filter = (f === 'todo') ? f : 'all';
    STARW.edit = '';
    starListRender();
  };
  /* 页面上方那条「星标还没翻译」：只做「全部列出来」，不再提供一键批量翻译——
     批量一翻就没人看原文了，必须逐条看过再点「翻译这条」 */
  if ($('#needBarList')) $('#needBarList').onclick = () => starListOpen('todo');
  /* 星标窗口里的多关键词检索：回车 / 「检索」都行，清空回到全部 */
  if ($('#starQGo')) $('#starQGo').onclick = () => starwSearchGo();
  if ($('#starQClear')) $('#starQClear').onclick = () => {
    if ($('#starQ')) $('#starQ').value = '';
    STARW.q = []; STARW.hit = 0; starListRender();
  };
  if ($('#starQ')) {
    $('#starQ').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); starwSearchGo(); }
      else if (e.key === 'Escape') { e.preventDefault(); $('#starQClear').click(); }
    });
    $('#starQ').addEventListener('input', e => {
      /* 删空输入框就自动回到「全部」，不用再点一次清空 */
      if (!e.target.value.trim() && STARW.q.length) { STARW.q = []; STARW.hit = 0; starListRender(); }
    });
  }
  $('#btnCloseStar').onclick = starListClose;
  if ($('#starDone')) $('#starDone').onclick = starListClose;
  /* 星标窗口点遮罩不再关：翻译完还要看译文、核术语，误关一下进度就白看了。只有 ✕ 和「完成」才关。 */
  $('#starMask').onclick = e => {
    if (e.target.id === 'starMask') toast('点右下「完成」或右上 ✕ 才关窗（点遮罩不关，免得误关）', 2600);
  };
  $('#starTrashTg').onclick = () => { STARW.showTrash = !STARW.showTrash; starListRender(); };
  $('#starTrashPurge').onclick = starwPurgeAll;
  $('#starExport').onclick = starwExport;
  if ($('#starExportPlain')) $('#starExportPlain').onclick = () => starwExport(true);
  if ($('#starForce')) $('#starForce').onclick = starwForceExport;
  if ($('#starScope')) $('#starScope').onchange = starwScopeChange;
  if ($('#starSort')) $('#starSort').onchange = e => {
    STARW.sort = e.target.value || 'time_desc';
    STARW.edit = '';
    starListRender();
  };
  /* 勾选本页：只勾当前页签＋检索过滤后真正显示出来的那些 */
  if ($('#starSelPage')) $('#starSelPage').onclick = () => {
    const act = STARW.items.filter(x => !x.gone && !x.deleted);
    let view = STARW.filter === 'todo' ? act.filter(x => x.needs_tr && !x.has_tr)
      : STARW.items.filter(x => !x.deleted);
    if (STARW.q.length) view = view.filter(it => starwMatch(it));
    if (!view.length) return toast('当前这一页没有可勾选的条目', 2400);
    view.forEach(x => STARW.sel.add(starwWKey(x)));
    starListRender();
    toast(`已勾选当前列出的 ${view.length} 条`, 2600);
  };
  if ($('#starSelAll')) $('#starSelAll').onclick = () => {
    STARW.items.filter(x => !x.deleted).forEach(x => STARW.sel.add(starwWKey(x)));
    starListRender();
    toast(`已勾选全部星标（${STARW.sel.size} 条）`, 2600);
  };
  if ($('#starSelTr')) $('#starSelTr').onclick = starTranslateSel;
  if ($('#starSelTv')) $('#starSelTv').onclick = starTvSel;
  if ($('#starSelNone')) $('#starSelNone').onclick = () => {
    STARW.sel.clear();
    starListRender();
    toast('已清空勾选：现在导出＝全部星标', 2600);
  };
  /* 术语就地编辑：回车＝保存+入库+重译这一块，Esc＝取消 */
  $('#starList').addEventListener('keydown', e => {
    const box = e.target.closest && e.target.closest('.sw-termwrap.editing');
    if (!box) return;
    if (e.key === 'Enter') { e.preventDefault(); starSaveEdit(box.dataset.key, box); }
    else if (e.key === 'Escape') { e.preventDefault(); STARW.edit = ''; starListRender(); }
  });
  $('#starList').onclick = async e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act, key = b.dataset.key;
    if (act === 'sel') {
      if (b.checked) STARW.sel.add(key); else STARW.sel.delete(key);
      starListRender();
      return;
    }
    if (act === 'cancel') return starwCancel(key);
    if (act === 'gl') return starwAddTerm(key, b.dataset.zh, b.dataset.en, b.dataset.id, b);
    if (act === 'glrm') return starwDelTerm(key, b.dataset.zh, b.dataset.id, b);
    if (act === 'gledit') return starwTermEdit(key, b.dataset.id);
    if (act === 'restore') return starwRestore(key);
    if (act === 'purge') return starwPurge(key);
    if (act === 'tr') return starwTranslate(key);
    if (act === 'retr') return starwTranslate(key, true);
    if (act === 'tv') return starwMarkTv(key);
    if (act === 'go') {
      const it = starwFind(key);
      if (!it) return;
      starListClose();
      /* 文件夹范围里可能是另一本书的星标：先切文件再跳到具体块 */
      if (it.fid && it.fid !== state.current) {
        toast(`正在切到《${String(it.book || it.fname || '').replace(/\.pdf$/i, '')}》P${it.page + 1} · 块 #${it.bid}…`, 2600);
        try { await selectFile(it.fid, false); } catch (err) { return toast('切换文件失败：' + (err.message || ''), 4200); }
      }
      const okLoc = await locateBlockMain(it.page, it.bid, it.text);
      toast(okLoc
        ? `已定位到 P${it.page + 1} · 块 #${it.bid}（蓝框保留 10 秒）`
        : `已切到 P${it.page + 1}（块 #${it.bid} 不在当前块列表里，左边原图已标蓝框）`, 3200);
    }
  };
}

/* ---------------- 跨页续接：上一页没说完的段，下一页接着 ----------------
   只加一条灰色提示条，不动块本身（块的 bbox、页码、原图高亮全都不变）。
   点「接上」才记一笔关系，翻译/导出据此当一段处理；「不是一段」记下别再提示。 */
async function xlRender() {
  const doc = $('#resultDoc');
  if (!doc || doc.hidden || !state.current) return;
  doc.querySelectorAll('.xl-strip').forEach(el => el.remove());
  /* 主页面没显示「跨页待定」按钮＝跨页校对整体停用：连提示条也不出现，
     免得「没有入口定位、却一直在页面上问接不接」 */
  if (!XL_CHIP_SHOW) return;
  let d = null;
  try { d = await api('/api/crosslinks/' + state.current + '?page=' + state.page); } catch (e) { return; }
  if (!d || (!d.top && !d.bottom)) return;
  const mk = (c, dir) => {
    if (!c) return '';
    const other = dir === 'top' ? (c.from_page + 1) : (c.to_page + 1);
    const title = dir === 'top' ? `↳ 接着上一页（P${other}）那一段`
      : `↳ 这段没写完，接到下一页（P${other}）`;
    const quote = (c.tail || '').slice(-46);
    const sub = c.linked ? '已记为同一段：翻译按整段送模型，导出时不断开'
      : (c.why || []).join(' · ');
    const acts = c.linked
      ? `<button class="xl-btn on" data-xl="off">已接上 ✓ 点这里断开</button>`
      : '<button class="xl-btn" data-xl="on">接上（同一段）</button>'
        + '<button class="xl-btn ghost" data-xl="no">不是一段</button>';
    return `<div class="xl-strip${c.linked ? ' on' : ''}" data-dir="${dir}">
      <div class="xl-main"><b>${title}</b><span class="xl-quote">「…${esc(quote)}」</span>
        <span class="xl-sub">${esc(sub)}</span></div>
      <div class="xl-acts">${acts}</div>
    </div>`;
  };
  const html = mk(d.top, 'top') + mk(d.bottom, 'bottom');
  if (!html) return;
  doc.insertAdjacentHTML('afterbegin', mk(d.top, 'top'));
  doc.insertAdjacentHTML('beforeend', mk(d.bottom, 'bottom'));
  const C = { top: d.top, bottom: d.bottom };
  doc.querySelectorAll('.xl-strip').forEach(el => {
    const c = C[el.dataset.dir];
    el.querySelectorAll('button[data-xl]').forEach(btn => {
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        const a = btn.dataset.xl;
        try {
          await api('/api/crosslinks/' + state.current, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              on: a === 'on', reject: a === 'no',
              from_page: c.from_page, from_bid: c.from_bid,
              to_page: c.to_page, to_bid: c.to_bid
            })
          });
        } catch (e) { return toast('记录失败：' + e.message, 4000); }
        if (a === 'on') toast(`已记为同一段：P${c.from_page + 1} → P${c.to_page + 1}（翻译、导出会一起处理）`, 4200);
        else if (a === 'off') toast('已断开：两页各自独立', 2600);
        else toast('好，这一对不再提示', 2200);
        xlRender();
        xlLoadPending(true);          /* 「跨页待定」的数目跟着变（接了/否决了都少一处） */
      };
    });
  });
}

/* 全书「还没定接不接」的跨页点：给「跨页待定」按钮用，点一下按顺序跳过去 */
const XL_PEND = { file: '', items: [], stat: {}, cur: -1, loading: false, active: false };
async function xlLoadPending(force) {
  if (!state.current) { XL_PEND.file = ''; XL_PEND.items = []; XL_PEND.stat = {}; return []; }
  if (!force && XL_PEND.file === state.current) return XL_PEND.items;
  XL_PEND.loading = true;
  try {
    const d = await api('/api/crosslinks/' + encodeURIComponent(state.current)
      + '/pending?conf=' + XL_CONF.toFixed(2));
    XL_PEND.items = (d && d.items) || [];
    XL_PEND.stat = { count: (d && d.count) || 0, weak: (d && d.weak) || 0,
                     auto: (d && d.auto) || 0, total: (d && d.total) || 0, conf: (d && d.conf) || XL_CONF };
    XL_PEND.file = state.current;
    if (XL_PEND.cur >= XL_PEND.items.length) XL_PEND.cur = XL_PEND.items.length - 1;
    if (XL_PEND.active && !XL_PEND.stat.count) xlSetMode(false);   /* 都定完了就自动退出 */
  } catch (e) { XL_PEND.items = []; XL_PEND.stat = {}; }
  XL_PEND.loading = false;
  xlNavPos();
  try { renderChips(); } catch (e2) { }
  return XL_PEND.items;
}
/* 「跨页修正」模式：工具条左边换成 上一个／下一个／退出，同时收起「重新解析此页」「合段」 */
function xlSetMode(on) {
  XL_PEND.active = !!on;
  if (!on) XL_PEND.cur = -1;
  const nav = $('#xlNav');
  if (nav) nav.hidden = !on;
  ['btnRepage', 'btnMerge'].forEach(function (id) {
    const b = $('#' + id);
    if (!b) return;
    if (on) {
      if (b.dataset.disp == null) b.dataset.disp = b.style.display || '';
      b.style.display = 'none';
    } else {
      b.style.display = b.dataset.disp || '';
    }
  });
  xlNavPos();
  try { renderChips(); } catch (e) { }
}
function xlNavPos() {
  const el = $('#xlNavPos');
  if (!el) return;
  const n = (XL_PEND.items || []).length;
  if (!XL_PEND.active) { el.textContent = ''; return; }
  el.textContent = (n && XL_PEND.cur >= 0 ? (XL_PEND.cur + 1) : '—') + '/' + n;
}
/* step=+1 下一处、-1 上一处；两头绕回 */
async function xlGoNext(step) {
  step = (step == null) ? 1 : step;
  const items = await xlLoadPending(true);
  if (!items.length) {
    xlSetMode(false);
    return toast('跨页续接都定完了：想回头改，翻到那一页点提示条上的「断开」', 4200);
  }
  let i;
  if (XL_PEND.cur < 0) i = (step > 0) ? 0 : items.length - 1;
  else i = ((XL_PEND.cur + step) % items.length + items.length) % items.length;
  XL_PEND.cur = i;
  const it = items[i], n = i + 1;
  xlNavPos();
  await gotoPage(it.page);
  const strip = $('#resultDoc .xl-strip[data-dir="top"]');
  if (strip) {
    strip.classList.add('flash');
    try { strip.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { strip.scrollIntoView(); }
    setTimeout(() => strip.classList.remove('flash'), 2800);
  }
  const weak = (it.score || 0) <= 6;
  toast(`跨页待定 ${n}/${items.length}：P${it.from_page + 1} 末段 → P${it.to_page + 1} 开头`
    + (weak ? '（证据较弱，值得看一眼）' : '') + '，看提示条选「接上」或「不是一段」，定了点「下一个」', 5400);
}

function pickRender() {
  const n = state.pick.size;
  if (!n) state.pickMode = false;          /* 选空了就自动退出选择模式 */
  if ($('#resultDoc')) $('#resultDoc').classList.toggle('picking', !!state.pickMode);
  /* 「选择」旁边那个合并钮：数量写在按钮上，不到 2 块就藏起来 */
  $$('.rblock', $('#resultDoc')).forEach(el => {
    const on = state.pick.has(String(el.dataset.id));
    el.classList.toggle('picked', on);
    const b = el.querySelector('[data-act="pick"]');
    if (b) { b.classList.toggle('on', on); b.textContent = on ? '✓ 已选' : '选择'; }
    const mb = el.querySelector('[data-act="pickmerge"]');
    if (mb) {
      mb.hidden = n < 2;
      mb.textContent = '合并 ' + n + ' 块';
      mb.title = '把选中的 ' + n + ' 块按阅读顺序合成一块（合错了点该块的「拆回」还原）';
    }
  });
}
function pickBtn(id) {
  state.pickMode = true;
  pickToggle(String(id));
  if (state.pick.size) toast('选择模式：直接点其它块即可多选，Esc 退出', 2600);
}
function pickToggle(id) {
  id = String(id);
  if (state.pick.has(id)) state.pick.delete(id); else state.pick.add(id);
  pickRender();
}
async function pickMergeDo() {
  if (!state.current || state.pick.size < 2) return;
  try {
    const d = await api('/api/blocks/merge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: state.current, page: state.page, bids: [...state.pick], text: '' }),
    });
    toast(`已合并 ${d.merged} 块，想还原点该块的「拆回」`);
  } catch (e) { return toast('合并失败：' + e.message, 3200); }
  state.pick.clear();
  pickRender();
  await loadResult(true);
}
async function unmergeBlock(id) {  try {
    const d = await api('/api/blocks/unmerge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: state.current, page: state.page, bid: id }),
    });
    toast(`已拆回 ${d.restored} 块`);
  } catch (e) { return toast('拆回失败：' + e.message, 3200); }
  await loadResult(true);
}
function bindPick() {
  /* 底部那条合并条已下线：合并钮就在每块的「选择」旁边，由 data-act 委托统一处理 */
}
/* ------- 版面类别 / 低置信 也作用于右侧结果：按版面框分数把 block 标黄或隐藏 ------- */
function bboxKey(c) { return (c || []).map(v => Math.round(+v || 0)).join(','); }
function getVerified(page) { return state.verified[String(page == null ? state.page : page)] || new Set(); }
/* 译文核实（未核实翻译 / 已核实翻译）：和「检查」两份记录，各存各的文件 */
function getTrv(page) { return state.trv[String(page == null ? state.page : page)] || new Set(); }
function trvSet(page) {
  const k = String(page == null ? state.page : page);
  if (!state.trv[k]) state.trv[k] = new Set();
  return state.trv[k];
}
function verifiedSet(page) {
  const k = String(page == null ? state.page : page);
  if (!state.verified[k]) state.verified[k] = new Set();
  return state.verified[k];
}
function setResult(r) {
  state.result = r || null;
  state.verified = {};
  state.pick.clear();
  try { syncLockBtn(); } catch (e) { }     /* 有没有结果决定「锁定」开关要不要露脸 */
  try { mdBookReset(); } catch (e) { }     /* 换了 / 重跑了结果：Markdown 页下次进来重排 */
  try { triReset(); } catch (e) { }        /* 三栏对照同理：换书/重跑后重新排、重新翻 */
  const v = (r && r.verified) || {};
  Object.keys(v).forEach(k => { state.verified[k] = new Set(v[k] || []); });
  state.trv = {};
  const tv = (r && r.trverified) || {};
  Object.keys(tv).forEach(k => { state.trv[k] = new Set(tv[k] || []); });
  try { termBadge(); } catch (e) { }     /* 换了书：待确认术语的角标跟着换 */
}
async function markVerified(keys, on, page, word) {
  if (!state.current || !keys.length) return;
  const pg = (page == null ? state.page : page);
  try {
    await api(`/api/verified/${state.current}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: pg, keys, verified: !!on }),
    });
  } catch (e) { return toast('标记失败：' + e.message, 3200); }
  const set = verifiedSet(pg);
  keys.forEach(k => { if (on) set.add(k); else set.delete(k); });
  if (pg === state.page) { renderChips(); renderBoxes(); renderResultTab(); }
  if (word) toast(on ? `已标「${word}」（${keys.length} 处）` : `已撤回「${word}」（${keys.length} 处）`);
  else toast(on ? `已记成已检查（${keys.length} 处）` : `已撤回检查（${keys.length} 处）`);
}

async function markTrv(keys, on, page) {
  if (!state.current || !keys.length) return;
  const pg = (page == null ? state.page : page);
  try {
    await api(`/api/trverified/${state.current}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: pg, keys, verified: !!on }),
    });
  } catch (e) { return toast('保存失败：' + e.message, 3200); }
  const set = trvSet(pg);
  keys.forEach(k => { if (on) set.add(k); else set.delete(k); });
  if (pg === state.page) { try { renderResultTab(); } catch (e) { } }
  try { triPaintMarks(); } catch (e) { }
  try { paintTrTv(); } catch (e) { }        /* 译文浮窗顶部那颗钮跟着变 */
  try { starwRecalc(); starListRender(); } catch (e) { }
  toast(on ? '已核实这段译文（整块变绿）' : '已退回「未核实翻译」', 2400);
}


/* 框 → 块：先按坐标精确匹配；对不上时（块被合并/重解析后 bbox 变成整段），
   退而用「框中心落在块内、且框不是块里的极小碎片」找最小覆盖块。
   之前只精确匹配，导致低置信框落在文本块内却标不到任何块上，
   右侧「只看待确认」于是把整页藏空、还提示「没有待确认」。 */
function blkOfBox(p, coord, blkMap) {
  const k = bboxKey(coord);
  const exact = blkMap.get(k);
  if (exact) return exact;
  const bb = (coord || []).map(Number);
  if (bb.length < 4) return null;
  const cx = (bb[0] + bb[2]) / 2, cy = (bb[1] + bb[3]) / 2;
  const aBox = Math.abs((bb[2] - bb[0]) * (bb[3] - bb[1])) || 0;
  let best = null, area = Infinity;
  (p.blocks || []).forEach(b => {
    const q = (b.bbox || []).map(Number);
    if (q.length < 4 || (q[2] - q[0]) < 1 || (q[3] - q[1]) < 1) return;
    if (cx < q[0] || cx > q[2] || cy < q[1] || cy > q[3]) return;
    const a = Math.abs((q[2] - q[0]) * (q[3] - q[1]));
    if (aBox < a * 0.12) return;          /* 一行小框别被整页大块吞掉 */
    if (a < area) { area = a; best = b; }
  });
  return best;
}
function blockLowState() {  const p = currentPage();
  const res = { lowIds: new Set(), lowBb: new Set(), okIds: new Set(), okBb: new Set() };
  if (!p) return res;
  const vset = getVerified();
  const blkMap = new Map();
  (p.blocks || []).forEach(b => { if (b && b.bbox) blkMap.set(bboxKey(b.bbox), b); });
  (p.boxes || []).forEach(b => {
    if ((b.score || 0) >= LOW_CONF) return;
    const blk = blkOfBox(p, b.coordinate, blkMap);
    if (!blk) return;
    /* 噪声块不进待确认/已确认两套：它只是灰着，既不催确认也不给绿标 */
    if (state.noiseKeys && state.noiseKeys.has(state.page + ':' + String(blk.id))) return;
    const id = String(blk.id), bk = bboxKey(blk.bbox);
    if (vset.has(bboxKey(b.coordinate)) || vset.has(bk)) {   /* 合并块记在并集 bbox 上，也认 */
      if (!res.lowIds.has(id)) { res.okIds.add(id); res.okBb.add(bk); }
    } else {
      res.lowIds.add(id); res.lowBb.add(bk);
      res.okIds.delete(id); res.okBb.delete(bk);
    }
  });
  return res;
}
/* 一个块「标为可信」时要写的确认键：块自己的 bbox ＋ 落在它里面的低分 layout 框（合并块两套 bbox 不一致） */
function verifyKeysOfBlock(p, blk) {
  const out = [bboxKey(blk.bbox)];
  const blkMap = new Map();
  (p.blocks || []).forEach(b => { if (b && b.bbox) blkMap.set(bboxKey(b.bbox), b); });
  (p.boxes || []).forEach(b => {
    if ((b.score || 0) >= LOW_CONF) return;
    const owner = blkMap.get(bboxKey(b.coordinate)) || blkOfBox(p, b.coordinate, blkMap);
    if (owner && String(owner.id) === String(blk.id)) {
      const ck = bboxKey(b.coordinate);
      if (!out.includes(ck)) out.push(ck);
    }
  });
  return out;
}
function applyBlockFilter() {
  const doc = $('#resultDoc');
  if (!doc || doc.hidden) return;
  const F = blockLowState(), vset = getVerified();
  let shown = 0, lowShown = 0;
  $$('.rblock', doc).forEach(el => {
    const g = groupOf(el.dataset.label);
    const k = (el.dataset.bbox || '').split(',').map(v => Math.round(+v || 0)).join(',');
    const bid = String(el.dataset.id || '');
    const low = F.lowIds.has(bid) || F.lowBb.has(k);
    const isNoise = !!(state.noiseKeys && state.noiseKeys.has(state.page + ':' + bid));
    const ok = !isNoise && !low && (F.okIds.has(bid) || F.okBb.has(k) || vset.has(k));
    el.classList.toggle('lowblk', low && !isNoise);
    el.classList.toggle('okblk', ok);
    el.classList.toggle('noiseblk', isNoise);   /* 噪声：一律灰，跟有没有确认无关 */
    const hide = !state.groups.has(g) || (state.lowOnly && (!low || isNoise));
    el.hidden = hide;
    if (!hide) { shown++; if (low) lowShown++; }
  });
  /* 兜底：本页确实还有待确认的低置信框，但没有一个能落到文本块上（例如纯页眉页脚小框），
     这时不要整页藏空、更不要提示「没有待确认」——直接把本页区块照常显示，并说明情况 */
  let nLow = 0;
  if (state.lowOnly) {
    const p = currentPage();
    const blkMap = new Map();
    (p && p.blocks || []).forEach(b => { if (b && b.bbox) blkMap.set(bboxKey(b.bbox), b); });
    nLow = p ? (p.boxes || []).filter(b => {
      if ((b.score || 0) >= LOW_CONF || vset.has(bboxKey(b.coordinate))) return false;
      const blk = blkOfBox(p, b.coordinate, blkMap);      /* 噪声块不算待确认 */
      return !(blk && state.noiseKeys && state.noiseKeys.has(state.page + ':' + String(blk.id)));
    }).length : 0;
    if (!lowShown && nLow > 0) {
      shown = 0;
      $$('.rblock', doc).forEach(el => {
        const hid = !state.groups.has(groupOf(el.dataset.label));
        el.hidden = hid;
        if (!hid) shown++;
      });
    }
  }
  let tip = doc.querySelector('.rfilt-tip');
  let msg = '';
  if (!shown) {
    msg = state.lowOnly
      ? '这一页没有待确认的低置信区块了（已全部确认或本就干净）'
      : '当前筛选条件下，这一页没有要显示的区块';
  } else if (state.lowOnly && !lowShown && nLow > 0) {
    msg = `本页 ${nLow} 处低置信框落在版面图上、没能对应到单独的文本块（左侧原图黄框即为它，可点「本页全部检查」清掉），下面先显示本页全部区块`;
  }
  if (msg) {
    if (!tip) { tip = document.createElement('div'); tip.className = 'rfilt-tip'; doc.insertBefore(tip, doc.firstChild); }
    tip.textContent = msg;
    if (tip.parentNode && tip.parentNode.firstChild !== tip) doc.insertBefore(tip, doc.firstChild);
  } else if (tip) { tip.remove(); }
}
function stripMath(t) {
  return String(t || '')
    .replace(/\\\[|\\\]/g, '')
    .replace(/\$\$/g, '')
    .replace(/^\s*\$|\$\s*$/g, '')
    .trim();
}
function blockById(id) {
  const p = currentPage(); return (p ? p.blocks.find(b => String(b.id) === String(id)) : null) || { content: '' };
}
function markHl(b, bid, text) {
  $$('.lbox').forEach(x => {
    /* 框 → 块 按块号兜底：合并块之后框坐标与块坐标不同，只有块号是稳的 */
    const on = (!!b && x.dataset.bbox === b)
      || (bid !== undefined && bid !== null && bid !== ''
          && x.dataset.bid && String(x.dataset.bid) === String(bid));
    x.classList.toggle('active', on);
  });
  let hit = 0;
  $$('.rblock').forEach(x => {
    const on = (!!b && x.dataset.bbox === b)
      || (bid !== undefined && bid !== null && bid !== '' && String(x.dataset.id) === String(bid));
    if (on) hit++;
    x.classList.toggle('active', on);
  });
  /* bbox / 块号都对不上时，按文字内容兜底（校对清单里的 bbox 是行级坐标，常与块坐标不同） */
  if (!hit && text) {
    const t = String(text).replace(/\s+/g, '').slice(0, 10);
    if (t) {
      for (const x of $$('.rblock')) {
        if ((x.textContent || '').replace(/\s+/g, '').includes(t)) { x.classList.add('active'); hit++; break; }
      }
    }
  }
  return hit;
}
function highlightByBbox(bbox, fromBox, bid, text) {
  state.hl = { bbox: bbox, bid: bid, text: text };   /* 记住，重绘后自动恢复高亮 */
  markHl(bbox, bid, text);
  /* 优先滚到命中元素：结果块 → 缩略图框 → 纯 bbox 兜底 */
  const el = document.querySelector('.rblock.active')
    || document.querySelector('.lbox.active')
    || (bbox ? document.querySelector(`.rblock[data-bbox="${bbox}"]`) : null);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ---------------- 精确「定位到块」：滚到块居中 + 蓝框 10 秒自动消失（星标/检索/校对中心共用） ---------------- */
const LOC10 = { timer: null, subTimers: [], els: [], gen: 0 };
const LOC_OV_SEL = '.modal-mask, .drawer-mask, .power-mask, .iv-mask, .drawer, #imgView';
function _anyOverlayOpen() {
  for (const el of document.querySelectorAll(LOC_OV_SEL)) {
    if (el && !el.hidden) return true;
  }
  return false;
}
function _initLoc10OverlayGuard() {
  if (!document.body || _initLoc10OverlayGuard.done) return;
  _initLoc10OverlayGuard.done = true;
  /* MutationObserver 在浏览器绘制前同步微任务执行：窗口刚打开的那一帧就清掉蓝框，不会闪一下再留一会儿 */
  const mo = new MutationObserver(muts => {
    if (!LOC10.timer && !(LOC10.els && LOC10.els.length) && !(state.hl && state.hl.__loc10)) return;
    for (const m of muts) {
      const el = m.target;
      if (el && !el.hidden && el.matches && el.matches(LOC_OV_SEL)) { clearLoc10(true); break; }
    }
  });
  mo.observe(document.body, { attributes: true, attributeFilter: ['hidden'], subtree: true });
}
if (document.body) _initLoc10OverlayGuard();
else document.addEventListener('DOMContentLoaded', _initLoc10OverlayGuard);
function clearLoc10(clearHl) {
  LOC10.gen++;   /* 让还在 await 的定位流程与补刷定时器全部失效 */
  if (LOC10.timer) { clearTimeout(LOC10.timer); LOC10.timer = null; }
  LOC10.subTimers.forEach(t => clearTimeout(t)); LOC10.subTimers = [];
  (LOC10.els || []).forEach(el => el.classList.remove('loc-blue10'));
  LOC10.els = [];
  if (clearHl && state.hl && state.hl.__loc10) {
    state.hl = null;
    try { markHl('', '', ''); } catch (e) { }
  }
}
function _locFindEls(bid, bb, text) {
  const rb = [];
  /* 块号最准（校对中心的行级 bbox 常与块 bbox 不同）：先按 data-id 找，再按 bbox，再按文字兜底 */
  if (bid !== '') $$('.rblock').forEach(x => { if (String(x.dataset.id) === bid && !rb.includes(x)) rb.push(x); });
  if (!rb.length && bb) $$('.rblock').forEach(x => { if (x.dataset.bbox === bb && !rb.includes(x)) rb.push(x); });
  if (!rb.length && text) {
    const t = String(text).replace(/\s+/g, '').slice(0, 12);
    if (t) {
      const hit = $$('.rblock').find(x => (x.textContent || '').replace(/\s+/g, '').includes(t));
      if (hit) rb.push(hit);
    }
  }
  const lb = [];
  $$('.lbox').forEach(x => {
    if ((bid !== '' && String(x.dataset.bid) === bid) || (bb && x.dataset.bbox === bb)) lb.push(x);
  });
  return { rb, lb };
}
function _locCenterIn(el) {
  if (!el) return;
  const box = el.closest('#resultScroll') || el.closest('#viewerScroll');
  if (box) {
    const r = el.getBoundingClientRect(), br = box.getBoundingClientRect();
    const target = box.scrollTop + (r.top - br.top) - (box.clientHeight - r.height) / 2;
    box.scrollTop = Math.max(0, target);
  } else {
    try { el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' }); } catch (e) { }
  }
}
async function locateBlockMain(pg, bid, text, bboxHint, holdMs) {
  holdMs = holdMs || 10000;
  pg = Math.max(0, +pg || 0);
  bid = (bid === undefined || bid === null) ? '' : String(bid);
  clearLoc10(true);
  const myGen = LOC10.gen;
  const staleRun = () => myGen !== LOC10.gen || _anyOverlayOpen();
  /* 刚跨文件 selectFile 完若结果还没落进 state，稍等它回来 */
  for (let i = 0; i < 20 && !state.result; i++) await new Promise(r => setTimeout(r, 100));
  if (!state.result || staleRun()) { if (_anyOverlayOpen() && myGen === LOC10.gen) clearLoc10(true); return false; }
  pg = Math.min((state.result.pages || []).length - 1, pg);
  /* 必须落在「解析结果」块列表页签，.rblock 块节点才会画出来 */
  if (state.tab !== 'render') {
    const rt = document.querySelector('.tab[data-tab="render"]');
    if (rt) rt.click(); else { state.tab = 'render'; renderResultTab(); }
  }
  await gotoPage(pg, true);   /* keepQuery=true：同一页也重画，且不被搜索高亮抢走滚动 */
  if (staleRun()) { if (myGen === LOC10.gen && _anyOverlayOpen()) clearLoc10(true); return false; }
  const cur = currentPage() || {};
  const blk = (cur.blocks || []).find(b => String(b.id) === bid);
  if (blk && !text) text = String(blk.content || '').slice(0, 60);
  const bb = blk && blk.bbox ? blk.bbox.join(',') : String(bboxHint || '');
  /* 目标块被「只看待确认」或类型筛选藏起来时，先放开筛选，不然滚过去也看不见 */
  const gNeed = blk ? groupOf(blk.label || '') : '';
  if (state.lowOnly || (gNeed && !state.groups.has(gNeed))) {
    state.lowOnly = false;
    if (gNeed) state.groups.add(gNeed);
    try { renderChips(); renderBoxes(); applyBlockFilter(); } catch (e) { }
  }
  state.hl = { bbox: bb, bid: bid, text: text || '', __loc10: true };
  const paintPass = () => {
    if (staleRun()) { if (myGen === LOC10.gen) clearLoc10(true); return { rb: [], lb: [] }; }
    const f = _locFindEls(bid, bb, text);
    f.rb.forEach(el => { el.hidden = false; el.classList.add('active'); el.classList.add('loc-blue10'); });
    f.lb.forEach(el => { el.classList.add('active'); el.classList.add('loc-blue10'); });
    LOC10.els = f.rb.concat(f.lb);
    return f;
  };
  let f = paintPass();
  if (!f.rb.length && !f.lb.length) {
    await new Promise(r => setTimeout(r, 150));
    if (myGen !== LOC10.gen) return false;
    f = paintPass();
  }
  /* 左右两栏各自的滚动容器互不干扰：右边块列表和左边原图框都居中到这一块 */
  _locCenterIn(f.rb[0]); _locCenterIn(f.lb[0]);
  [120, 420].forEach(ms => {
    LOC10.subTimers.push(setTimeout(() => {
      if (myGen !== LOC10.gen || !state.hl || !state.hl.__loc10 || _anyOverlayOpen()) return;
      const f2 = paintPass();
      _locCenterIn(f2.rb[0]); _locCenterIn(f2.lb[0]);
    }, ms));
  });
  /* 850ms 那次只补蓝框不拽滚动（避免打断用户已经开始的手动翻看） */
  LOC10.subTimers.push(setTimeout(() => {
    if (myGen === LOC10.gen && state.hl && state.hl.__loc10 && !_anyOverlayOpen()) paintPass();
  }, 850));
  LOC10.timer = setTimeout(() => { if (myGen === LOC10.gen) clearLoc10(true); }, holdMs);
  return !!(f.rb.length || f.lb.length);
}
async function gotoPage(idx, keepQuery) {   /* async：调用处会用 .then() 等渲染完再高亮 */
  if (!state.result) return;
  const n = state.result.pages.length;
  idx = Math.min(n - 1, Math.max(0, idx));
  if (idx === state.page) { if (!keepQuery) return; }
  state.page = idx;
  memSetPage(state.current, idx);
  state.hl = null;                        /* 换页后旧的定位高亮失效 */
  state.pick.clear(); pickRender();
  renderAll();
  if (state.tab === 'md') {
    /* Markdown 页：换页就把那一页滚到顶上（不新建、不归零，避免整本重排） */
    try { mdBookBuild(function () { mdScrollToPage(idx); }); } catch (e) { }
  } else if (state.tab === 'tri') {
    /* 三栏对照：两栏一起滚到这一页，然后只翻这一页 */
    try { triBuild(function () { triScrollToPage(idx); triPlan(idx); }); } catch (e) { }
  } else {
    $('#resultScroll').scrollTop = 0;
  }
  if (!state.strip) $('#viewerScroll').scrollTop = 0;   /* 连续滚动模式下不要跳回顶部 */
  if (state.lastQuery && !keepQuery) {
    state.hitIdx = -1;
    const i = state.hits.findIndex(h => h.page === idx);
    if (i >= 0) gotoHit(i, true);
  }
}

/* ---------------- search ---------------- */
const HIT_PER = 30;                      /* 命中列表每页条数 */
/* 搜索记录：本地存下来，下次还能直接点回来（换文件、刷新页面都不丢） */
const SEARCH_HIST_KEY = 'pocr.searchHist.v1';
function searchHistLoad() {
  try {
    const a = JSON.parse(localStorage.getItem(SEARCH_HIST_KEY) || '[]');
    return Array.isArray(a) ? a.filter(x => typeof x === 'string' && x.trim()) : [];
  } catch (e) { return []; }
}
function searchHistStore(a) {
  try { localStorage.setItem(SEARCH_HIST_KEY, JSON.stringify(a.slice(0, 20))); } catch (e) { }
}
function searchHistAdd(q) {
  q = String(q || '').trim();
  if (q.length < 2) return;
  const a = searchHistLoad().filter(x => x !== q);
  a.unshift(q);
  searchHistStore(a);
}
function searchHistDrop(q) {
  searchHistStore(searchHistLoad().filter(x => x !== q));
  renderSearchHist();
}
function placeSearchHist() {
  const box = $('#searchHist'), sb = document.querySelector('.search-box');
  if (!box || !sb || box.hidden) return;
  const r = sb.getBoundingClientRect();
  box.style.top = Math.round(r.bottom + 6) + 'px';
  box.style.right = Math.max(8, Math.round(window.innerWidth - r.right)) + 'px';
  box.style.maxHeight = Math.max(140, Math.min(320, window.innerHeight - r.bottom - 24)) + 'px';
}
function renderSearchHist() {
  const box = $('#searchHist');
  if (!box) return;
  const a = searchHistLoad();
  box.innerHTML = (a.length
    ? a.map(q => `<div class="hist-item" data-q="${esc(q)}"><b>${esc(q)}</b>`
      + `<button class="hist-del" data-del="${esc(q)}" title="删掉这条">✕</button></div>`).join('')
    : '<div class="hist-empty">还没有搜索记录</div>')
    + (a.length ? '<div class="hist-foot" id="histClear">清空记录</div>' : '');
  box.querySelectorAll('.hist-item').forEach(el => {
    el.onclick = ev => {
      if (ev.target.closest('.hist-del')) return;
      const si = $('#searchInput'); if (si) si.value = el.dataset.q;
      box.hidden = true;
      openKwWith(el.dataset.q);
    };
  });
  box.querySelectorAll('.hist-del').forEach(b => {
    b.onclick = ev => { ev.stopPropagation(); searchHistDrop(b.dataset.del); };
  });
  const clr = $('#histClear');
  if (clr) clr.onclick = () => { searchHistStore([]); renderSearchHist(); };
  box.hidden = false;
  placeSearchHist();
}
function openSearchHist() {
  const box = $('#searchHist');
  if (!box) return;
  if (!box.hidden) { box.hidden = true; return; }
  const hits = $('#searchHits'); if (hits) hits.hidden = true;      /* 两个面板叠在同一个位置，先收起命中列表 */
  renderSearchHist();
}
async function doSearch() {
  const si0 = $('#searchInput');
  if (!si0) return;                  /* 快速搜索框已从工具栏移除，只保留「多关键词检索」 */
  const q = si0.value.trim();
  state.hits = []; state.hitIdx = -1; state.hitPage = 0;
  $('#searchHist').hidden = true;
  if (!q) { const h0 = $('#searchHits'); if (h0) h0.hidden = true; const c0 = $('#searchCount'); if (c0) c0.textContent = ''; state.lastQuery = ''; renderResultTab(); return; }
  if (!state.result) return toast('暂无解析结果');
  state.lastQuery = q;
  searchHistAdd(q);
  try {
    const d = await api(`/api/search/${state.current}?q=${encodeURIComponent(q)}`);
    state.hits = d.hits || [];
  } catch (e) { toast('搜索失败：' + e.message); return; }
  if (!state.hits.length) {
    $('#searchCount').textContent = '0';
    $('#searchHits').hidden = true;
    toast('没有找到匹配内容');
    renderResultTab();
    return;
  }
  $('#searchCount').textContent = '1/' + state.hits.length;
  await gotoHit(0);
}
function placeHitsPanel() {
  /* 面板贴在搜索框正下方，右缘对齐，避免遮住工具栏的按钮（面板是 fixed，缩放/滚动都不跑偏） */
  const box = $('#searchHits'), sb = document.querySelector('.search-box');
  if (!box || !sb || box.hidden) return;
  const r = sb.getBoundingClientRect();
  const top = Math.round(r.bottom + 6);
  const maxRight = Math.max(8, Math.round(window.innerWidth - r.right));
  box.style.top = top + 'px';
  box.style.right = maxRight + 'px';
  const room = window.innerHeight - top - 12;
  box.style.maxHeight = Math.max(160, Math.min(360, room)) + 'px';
}
function renderHitsPanel() {
  const box = $('#searchHits');
  if (!state.hits.length) { box.hidden = true; return; }
  box.hidden = false;
  const total = state.hits.length;
  const pages = Math.max(1, Math.ceil(total / HIT_PER));
  if (state.hitPage >= pages) state.hitPage = pages - 1;
  if (state.hitPage < 0) state.hitPage = 0;
  const start = state.hitPage * HIT_PER;
  const list = state.hits.slice(start, start + HIT_PER);
  placeHitsPanel();
  box.innerHTML = list.map((h, k) => {
    const i = start + k;
    return `<div class="hit${i === state.hitIdx ? ' active' : ''}" data-i="${i}">`
      + `<span class="hit-p">P${h.page + 1}</span>${esc(h.snippet)}</div>`;
  }).join('') + hitsPagerHtml(total, pages);
  box.querySelectorAll('.hit[data-i]').forEach(el => el.onclick = () => gotoHit(+el.dataset.i));
  const pager = box.querySelector('.hits-pager');
  if (pager) {
    pager.querySelectorAll('[data-hp]').forEach(b => b.onclick = ev => {
      ev.stopPropagation();
      hitsGotoPage(b.dataset.hp);
    });
    const inp = pager.querySelector('#hitsPageInput');
    inp.onclick = ev => ev.stopPropagation();
    inp.onkeydown = ev => {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); hitsGotoPage('num', inp.value); }
      else if (ev.key === 'Escape') { inp.blur(); }
    };
  }
}
function hitsPagerHtml(total, pages) {
  const cur = state.hitPage + 1;
  const dis = (b) => b ? ' disabled' : '';
  return `<div class="hits-pager">
    <button class="hp-btn" data-hp="first" title="第一页"${dis(cur <= 1)}>«</button>
    <button class="hp-btn" data-hp="prev" title="上一页"${dis(cur <= 1)}>‹</button>
    <span class="hp-info">第 <input id="hitsPageInput" class="hp-input" value="${cur}" inputmode="numeric" aria-label="跳到第几页"> / ${pages} 页<b>共 ${total} 条</b></span>
    <button class="hp-btn" data-hp="next" title="下一页"${dis(cur >= pages)}>›</button>
    <button class="hp-btn" data-hp="last" title="最后一页"${dis(cur >= pages)}>»</button>
  </div>`;
}
function hitsGotoPage(kind, val) {
  const pages = Math.max(1, Math.ceil(state.hits.length / HIT_PER));
  let p = state.hitPage;
  if (kind === 'first') p = 0;
  else if (kind === 'prev') p = state.hitPage - 1;
  else if (kind === 'next') p = state.hitPage + 1;
  else if (kind === 'last') p = pages - 1;
  else if (kind === 'num') {
    const n = parseInt(String(val).replace(/\D/g, ''), 10);
    if (!n) { renderHitsPanel(); return; }        /* 输错就重画回原页码 */
    p = n - 1;
  }
  p = Math.max(0, Math.min(pages - 1, p));
  state.hitPage = p;
  renderHitsPanel();
  const box = $('#searchHits');
  if (box) box.scrollTop = 0;
}
async function gotoHit(i, keepPage) {
  if (!state.hits.length) return;
  i = (i + state.hits.length) % state.hits.length;
  state.hitIdx = i;
  state.hitPage = Math.floor(i / HIT_PER);      /* 跳到的命中若不在当前页，自动翻到它所在的页 */
  const h = state.hits[i];
  if (!keepPage && state.page !== h.page) {
    state.page = h.page;
    memSetPage(state.current, h.page);
    renderAll();
    $('#resultScroll').scrollTop = 0;
  }
  const marks = markDoc();
  const mk = marks[h.occ];
  if (mk) {
    $$('mark.hit.cur').forEach(x => x.classList.remove('cur'));
    mk.classList.add('cur');
    mk.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  $('#searchCount').textContent = (i + 1) + '/' + state.hits.length;
  renderHitsPanel();
}
function markDoc() {
  const root = $('#resultDoc'), q = state.lastQuery;
  root.querySelectorAll('mark.hit').forEach(m => m.replaceWith(document.createTextNode(m.textContent)));
  root.normalize();
  if (!q || state.tab !== 'render') return [];
  const marks = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  const ql = q.toLowerCase();
  nodes.forEach(node => {
    const text = node.nodeValue || '';
    let idx = text.toLowerCase().indexOf(ql);
    if (idx < 0) return;
    const frag = document.createDocumentFragment();
    let last = 0;
    while (idx >= 0) {
      frag.appendChild(document.createTextNode(text.slice(last, idx)));
      const mk = document.createElement('mark');
      mk.className = 'hit'; mk.textContent = text.slice(idx, idx + q.length);
      frag.appendChild(mk); marks.push(mk);
      last = idx + q.length;
      idx = text.toLowerCase().indexOf(ql, last);
    }
    frag.appendChild(document.createTextNode(text.slice(last)));
    node.replaceWith(frag);
  });
  return marks;
}

/* ---------------- markdown editor ---------------- */
function openMdEditor() {
  const p = currentPage();
  if (!p) return toast('暂无解析结果');
  state.mdPage = state.page;
  $('#mdTitle').textContent = `编辑第 ${state.page + 1} 页 Markdown`;
  $('#mdText').value = p.markdown || '';
  $('#mdMask').hidden = false;
  updateMdPreview();
}
let mdTimer = null;
function updateMdPreview() {
  clearTimeout(mdTimer);
  mdTimer = setTimeout(async () => {
    const text = $('#mdText').value;
    try {
      const d = await api('/api/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, id: state.current || '' })
      });
      $('#mdPreview').innerHTML = d.html;
    } catch (e) { }
  }, 350);
}
async function saveMd() {
  const text = $('#mdText').value;
  try {
    await api('/api/page_markdown', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: state.current, page: state.mdPage, markdown: text })
    });
    $('#mdMask').hidden = true;
    await loadResult(true);
    toast('本页 Markdown 已更新');
  } catch (e) { toast('保存失败：' + e.message); }
}

/* ---------------- my data ---------------- */
async function openData() {
  state.sel.clear();
  $('#dataMask').hidden = false;
  $$('.side-tab').forEach(t => t.classList.toggle('active', t.dataset.view === 'data'));
  try { await loadFiles(); } catch (e) { }
  renderData();
  loadStats();
}
function closeData() {
  $('#dataMask').hidden = true;
  $$('.side-tab').forEach(t => t.classList.toggle('active', t.dataset.view === 'recent'));
}
function renderData() {
  const q = state.dmQuery.trim().toLowerCase();
  const list = q ? state.files.filter(f => f.name.toLowerCase().includes(q)) : state.files;
  const rows = list.map(f => {
    const job = jobFor(f.id);
    const st = job && job.status === 'running' ? '<span class="dm-state run">解析中</span>'
      : job && job.status === 'queued' ? '<span class="dm-state wait">排队中</span>'
        : f.parsed ? '<span class="dm-state ok">已解析</span>' : '<span class="dm-state">未解析</span>';
    const res = f.parsed ? `结果 ${fmtBytes(f.result_size)}${f.pages ? ` · ${f.pages} 页` : ''}` : '无解析结果';
    return `<div class="dm-row${state.current === f.id ? ' active' : ''}" data-id="${f.id}">
      <input type="checkbox" class="dm-check"${state.sel.has(f.id) ? ' checked' : ''}>
      <span class="fi-icon ${f.ext === '.pdf' ? 'pdf' : 'img'}">${f.ext === '.pdf' ? 'PDF' : 'IMG'}</span>
      <div class="dm-main">
        <div class="dm-name" title="${esc(f.name)}">${esc(f.name)}</div>
        <div class="dm-meta">${f.time} · 上传 ${fmtBytes(f.size)} · ${res}</div>
      </div>
      ${st}
      <div class="dm-acts">
        <button data-act="open">查看</button>
        <button data-act="parse">解析</button>
        <button data-act="dl">下载</button>
        <button data-act="rename">改名</button>
        <button data-act="del" class="danger">删除</button>
      </div>
    </div>`;
  }).join('');
  $('#dmList').innerHTML = rows || `<div class="list-empty">${q ? '没有匹配的文件' : '还没有上传任何文件'}</div>`;
  const up = state.files.reduce((s, f) => s + (f.size || 0), 0);
  const rs = state.files.reduce((s, f) => s + (f.result_size || 0), 0);
  $('#dmStats').innerHTML = `共 <b>${state.files.length}</b> 个文件 · 上传原件 <b>${fmtBytes(up)}</b> · 解析结果 <b>${fmtBytes(rs)}</b>`;
  $('#dmSelInfo').textContent = `已选 ${state.sel.size} 项`;
  $('#dmDelSel').disabled = !state.sel.size;
}
async function loadStats() {
  try {
    const s = await api('/api/stats');
    $('#dmDisk').textContent = `磁盘剩余 ${fmtBytes(s.disk.free)}`;
    $('#setFileCount').textContent = `${s.count} 个（已解析 ${s.parsed}）`;
    $('#setUploadSize').textContent = fmtBytes(s.upload_size);
    $('#setResultSize').textContent = fmtBytes(s.result_size);
    $('#setDiskFree').textContent = fmtBytes(s.disk.free) + ' / ' + fmtBytes(s.disk.total);
    $('#aboutPaths').innerHTML = `上传目录：<span class="mono">${esc(s.uploads_dir)}</span><br>结果目录：<span class="mono">${esc(s.results_dir)}</span>`;
  } catch (e) { }
}

/* ---------------- file actions ---------------- */
/* 文件右键菜单：只留六件事——解析、重命名、移到文件夹、归档、在文件夹中显示、删除。
   「打开/查看」双击或点一下文件就是，Markdown / ZIP 下载在结果区工具栏里有，不进这里。 */
function openFileMenu(ev, id, anchor) {
  ev.stopPropagation();
  const r = anchor.getBoundingClientRect();
  showFileMenu(id, r.right - 168, r.bottom + 4);
}
/* 右键：菜单左上角就跟在鼠标位置上 */
function openFileMenuAt(id, x, y) {
  showFileMenu(id, x, y);
}
function showFileMenu(id, left, top) {
  const f = state.files.find(x => x.id === id);
  if (!f) return;
  const menu = $('#fileMenu');
  const items = [
    { act: 'parse', text: f.parsed ? '重新解析' : '开始解析' },
    { act: 'rename', text: '重命名' },
    { act: 'fold', text: '移到文件夹…' },
    { act: 'archive', text: isArchived(f) && !f.archived ? '归档（此文件夹已归档）' : (f.archived ? '取消归档' : '归档') },
    { sep: true },
    { act: 'open-in', text: '打开输入文件夹' },
    { act: 'open-out', text: '打开输出文件夹' },
    { act: 'del', text: '删除文件', danger: true },
  ];
  menu.innerHTML = items.map(it => it.sep
    ? '<div class="fm-sep"></div>'
    : `<div class="fm-item${it.danger ? ' danger' : ''}" data-act="${it.act}">${it.text}</div>`).join('');
  menu.hidden = false;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - w - 8)) + 'px';
  menu.style.top = Math.min(Math.max(8, top), Math.max(8, window.innerHeight - h - 8)) + 'px';
  menu.onclick = async (e) => {
    const it = e.target.closest('.fm-item');
    if (!it) return;
    menu.hidden = true;
    await fileAction(it.dataset.act, id);
  };
}
async function fileAction(act, id) {
  const f = state.files.find(x => x.id === id);
  if (!f) return;
  if (act === 'open') return selectFile(id);
  if (act === 'parse') {
    /* 整本重跑会把这一本的手改内容（逐块改字、整页 Markdown、表格校对、清理结果）全盖回原文，
       所以有结果时先问一句；星标、术语库、噪声标记不受影响。 */
    if (!f.parsed) return startParse(id, true);
    const ok = await askConfirm({
      title: '重新解析这本？',
      text: '将用当前引擎把整本重跑一遍，覆盖这一本的所有手改内容（逐块改字、整页 Markdown、表格校对、清理结果）。星标、术语库、噪声标记会保留；只想重跑一页，用右上「重新解析此页」。',
      ok: '整本重跑', danger: true
    });
    if (ok) return startParse(id, true);
    return;
  }
  if (act === 'rename') return renameFile(f);
  if (act === 'fold') return pickFolder(id, document.querySelector(`.file-item[data-id="${id}"]`));
  if (act === 'archive') {
    if (isArchived(f) && !f.archived) return toast('这个文件所在的文件夹已归档，请到文件夹上取消归档');
    await fileMeta(id, { archived: !f.archived });
    return toast(f.archived ? '已取消归档' : '已归档（文件与解析结果都保留，随时可取消）');
  }
  if (act === 'dl-md') return download(id, 'md');
  if (act === 'dl-zip') return download(id, 'zip');
  if (act === 'reveal') return revealFile(id, 'file');
  if (act === 'open-in') return revealFile(id, 'uploads');
  if (act === 'open-out') return revealFile(id, 'results');
  if (act === 'del') return deleteFiles([id]);
}
function download(id, fmt) { grab(`/api/download/${id}?fmt=${fmt}`); }
/* 星标 PDF：先用 fetch 拿，出错能弹具体原因（“还没有星标”之类），成功再落盘 */
/* keys 传了就是「只导勾中的那几条」，不传＝全部星标；plain=true ＝ 只出原文+识别文字 */
async function downloadStar(keys, plain) {
  const n = keys && keys.length ? keys.length : (state.stars ? state.stars.size : 0);
  if (!n) { return toast('还没有星标：在解析结果或译文窗口点「☆ 星标」标几块，再回来下载', 4000); }
  const q = keys && keys.length ? ('&keys=' + encodeURIComponent(keys.join(','))) : '';
  const res = await dlProgress(`/api/download/${state.current}?fmt=star${plain ? '&plain=1' : ''}${q}`,
    plain ? '星标原文.pdf' : '星标内容.pdf',
    plain ? `生成星标 PDF（无译文，${n} 条）` : `生成星标 PDF（${n} 条）`);
  if (res && res.ok) {
    toast(plain
      ? `星标 PDF 已下载（${n} 条：原文截图 / 识别文字 / 页码）`
      : `星标 PDF 已下载（${n} 条：原文截图 / 识别文字 / 翻译 / 术语 / 页码）`, 4000);
    return;
  }
  /* 被「还有没翻译的星标」挡住时，直接把星标清单开出来让他补译 */
  if (res && /没翻译/.test(res.error || '')) setTimeout(() => { try { starListOpen(); } catch (e) { } }, 300);
}
/* 所有下载都走带进度条的通道（原来的 <a download> 抓不到进度） */
function grab(url, fallbackName, title) {
  return dlProgress(url, fallbackName || '', title || '正在导出…');
}
async function revealFile(id, which) {
  try { await api('/api/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ which: which || 'uploads', id }) }); }
  catch (e) { toast('打开文件夹失败：' + e.message); }
}
async function renameFile(f) {
  const stem = f.name.replace(/\.[^.]+$/, '');
  const val = await askInput({ title: '重命名文件', text: `当前：${esc(f.name)}（扩展名保持不变）`, value: stem });
  if (val == null) return;
  if (!val.trim()) return toast('名称不能为空');
  try {
    await api(`/api/files/${f.id}/rename`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: val.trim() })
    });
    await loadFiles();
    const nf = state.files.find(x => x.id === f.id);
    if (nf && state.current === f.id) {
      $('#topFileName').textContent = nf.name;
    }
    toast('已重命名');
  } catch (e) { toast('重命名失败：' + e.message); }
}
async function deleteFiles(ids) {
  ids = ids.filter(Boolean);
  if (!ids.length) return;
  const files = ids.map(id => state.files.find(f => f.id === id)).filter(Boolean);
  const total = files.reduce((s, f) => s + (f.size || 0) + (f.result_size || 0), 0);
  const one = files.length === 1;
  const text = one
    ? `将删除《${esc(files[0].name)}》的上传原件与解析结果，约 ${fmtBytes(total)}。<br><b>此操作不可恢复。</b>`
    : `将删除所选 ${files.length} 个文件的上传原件与解析结果，约 ${fmtBytes(total)}。<br><b>此操作不可恢复。</b>`;
  const ok = await askConfirm({ title: one ? '删除文件' : `删除 ${files.length} 个文件`, text, ok: '删除' });
  if (!ok) return;
  try {
    const d = one
      ? await api('/api/files/' + ids[0], { method: 'DELETE' })
      : await api('/api/files/batch_delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids })
      });
    toast(`已删除 ${d.deleted || 1} 个文件，释放 ${fmtBytes(d.freed || total)}`, 3000);
    ids.forEach(id => state.sel.delete(id));
    if (state.current && ids.includes(state.current)) resetView();
    await loadFiles();
    if (!$('#dataMask').hidden) { renderData(); loadStats(); }
  } catch (e) { toast('删除失败：' + e.message, 3600); }
}

/* ---------------- 本地识别可用性 ----------------
   v2.1.12：本地识别只用 GPU（显存 >= 8 GB 且飞桨是 CUDA 版）。不满足时整个
   「本地」选项都不给，只留在线的产线；原因原样写在设置页的说明条里。 */
function setCapability(src) {
  const ok = !!(src && src.local_ok);
  state.cap = { ok: ok, code: (src && src.local_code) || '', reason: (src && src.local_reason) || '' };
  applyCapability();
}
async function refreshCapability() {
  try {
    const h = await api('/api/health');
    setCapability({ local_ok: h.local_ok, local_code: h.local_code, local_reason: h.local_reason });
  } catch (e) { }
}
function applyCapability() {
  const cap = state.cap || { ok: true };
  /* 顶栏「本地 / 在线」：不可用时把「本地」藏掉，别给一个点了会报错的按钮 */
  const segLocal = document.querySelector('#topEngine button[data-eng="local"]');
  if (segLocal) {
    segLocal.hidden = !cap.ok;
    segLocal.disabled = !cap.ok;
    segLocal.title = cap.ok ? '' : (cap.reason || '本机不提供本地识别');
  }
  /* 设置下拉里的「本地 GPU」产出线：不可用时直接从选项里摘掉（<option> 的
     hidden 在部分 Chromium 版本里只是变灰，disabled 还能看到，摘掉最干净） */
  const engSel = $('#setEngine');
  if (engSel) {
    const localOpt = [...engSel.options].find(o => String(o.value).startsWith('local'));
    if (!cap.ok && localOpt) {
      localOpt.remove();
    } else if (cap.ok && !localOpt) {
      const opt = document.createElement('option');
      opt.value = 'local|v1.8|PaddleOCR-VL-1.8';
      opt.id = 'engOptLocal';
      opt.textContent = '本地 GPU · v1.8（最新，免费）';
      engSel.insertBefore(opt, engSel.firstChild);
    }
  }
  /* 说明条：不可用时写明原因 + 该怎么做（正文只留第一句，长解释放 title） */
  const note = $('#localCapNote');
  if (note) {
    note.hidden = !!cap.ok;
    const why = cap.reason || '';
    /* 括号里的技术解释留在 title 里，正文只留一句能看懂的话 */
    const bare = why.replace(/（[^）]*）/g, '');
    const head = bare.split('。')[0];
    note.textContent = cap.ok ? '' : ('本机不提供本地识别，只能用「在线」。' + (head ? head + '。' : ''));
    note.title = cap.ok ? '' : why;
  }
  const gnote = $('#engGroupNote');
  if (gnote) {
    gnote.textContent = cap.ok
      ? '本地显卡 / PaddleOCR 在线，顶栏也能直接切'
      : '本机只提供在线识别（显卡显存不够 8 GB 或没装 GPU 版飞桨）';
  }
  /* 已经在用本地但本机其实做不到（老配置 / 换过机器）：下拉先摆到在线，
     真正的写回由后端启动时那一步完成 */
  const eng = $('#setEngine');
  if (eng && !cap.ok && String(eng.value || '').startsWith('local')) {
    eng.value = 'online|v1.8|' + ((state.settings && state.settings.online_model) || 'PaddleOCR-VL-1.8');
  }
  renderEnvBlock();
  paintGpuBadge();
  renderTopEngine();
}

/* 顶栏那个小徽标：本机能不能本地识别，比「飞桨是 CUDA 版」更值得说 */
function paintGpuBadge() {
  const el = $('#gpuBadge');
  if (!el) return;
  const cap = state.cap || { ok: true };
  const s = state.settings || {};
  const h = state.health || {};
  if (!cap.ok) {
    el.className = 'gpu-badge off';
    el.textContent = '仅在线 · 本地不可用';
    el.title = cap.reason || '本机不提供本地识别，全部走在线';
    return;
  }
  el.className = 'gpu-badge ok';
  el.textContent = h.cuda ? `GPU 就绪 · Paddle ${h.paddle || ''}`.trim() : `CPU 模式 · Paddle ${h.paddle || ''}`.trim();
  el.title = (s.ocr_backend === 'online')
    ? '本机显卡可用，当前识别引擎是「在线」'
    : '本机显卡可用，当前识别引擎是本地 GPU';
}

/* 设置页「运行环境」：跟着本机能力和当前引擎走，别在只能在线时还写「本地 GPU」 */
function renderEnvBlock() {
  const cap = state.cap || { ok: true };
  const s = state.settings || {};
  const backend = (!cap.ok || s.ocr_backend === 'online') ? 'online' : 'local';
  const bEl = $('#envBackend'), lEl = $('#envLocal'), oEl = $('#envOnline'), nEl = $('#envEnvNote');
  if (bEl) bEl.textContent = backend === 'online' ? '在线 · PaddleOCR 官方云 API' : '本地 · PaddlePaddle GPU';
  if (lEl) lEl.textContent = cap.ok ? 'PaddleOCR-VL-1.8 (0.9B) + PP-DocLayoutV4' : '不启用（显卡不到 8 GB）';
  if (oEl) oEl.textContent = s.online_model || 'PaddleOCR-VL-1.8';
  if (nEl) {
    nEl.textContent = backend === 'online'
      ? (cap.ok
        ? '当前走在线：云端解析，不占显存；顶栏点「本地」可切回显卡。'
        : '本机显卡显存不到 8 GB，本地识别不启用，全部走在线：云端解析，不占显存。')
      : 'Windows 上 vLLM / SGLang / FastDeploy 跑不起来，本地走 PaddlePaddle GPU 推理。';
  }
  /* 版本号：抽屉标题右侧那枚小徽标 + 「运行环境」里的两行，都是给「这到底是哪一版」用的 */
  const hv = (state.health && state.health.version) || '';
  const hr = (state.health && state.health.root) || '';
  const badge = $('#appVersion');
  if (badge) {
    badge.textContent = hv ? ('v' + hv) : 'v—';
    badge.title = hv ? ('PaddleOCR-VL WebUI ' + hv + (hr ? (' · ' + hr) : '')) : '版本号未取到（服务还没起来或旧版服务端）';
  }
  const vEl = $('#envVersion');
  if (vEl) vEl.textContent = hv || '未知';
  const rEl = $('#envRoot');
  if (rEl) {
    rEl.textContent = hr || '未知';
    rEl.title = hr;
    rEl.classList.toggle('path', !!hr);
  }
}

/* ---------------- settings ---------------- */
const SET_MAP = {
  use_layout_deform: '#setDeform',
  use_doc_unwraping_placeholder: '#setUnwrap', use_doc_orientation_classify: '#setOrient',
  merge_layout_blocks: '#setMerge', format_block_content: '#setFormat',
  use_chart_recognition: '#setChart', use_seal_recognition: '#setSeal',
  use_ocr_for_image_block: '#setImgOcr', max_pixels: '#setMaxPixels',
  collapse_repeats: '#setCollapse', chunk_pages: '#setChunkPages',
  translate_engine: '#setTranslateEngine', translate_key: '#setTranslateKey',
  translate_bkey: '#setTranslateBkey', translate_gkey: '#setTranslateGkey',
  translate_appid: '#setTranslateAppid', translate_base: '#setTranslateBase',
  translate_model: '#setTranslateModel',
  tr_from: '#setTrFrom', tr_to: '#setTrTo',
  hymt_model: '#setHymtModel',
  proxy: '#setProxy',
  paddle_token: '#setPaddleToken', online_unwarp: '#setOnlineUnwarp',
  online_orient: '#setOnlineOrient',
};
const FIX = { use_doc_unwraping_placeholder: 'use_doc_unwarping' };

/* 「识别引擎」一个下拉 = 后端 + 产线版本 + 在线模型，避免两处设置彼此打架 */
function engValue(s) {
  let b = (s && s.ocr_backend) || 'local';
  if (!(state.cap && state.cap.ok)) b = 'online';      /* 本机做不了本地识别，下拉只可能是在线 */
  if (b === 'online') return 'online|v1.8|' + ((s && s.online_model) || 'PaddleOCR-VL-1.8');
  return 'local|' + ((s && s.pipeline_version) || 'v1.8') + '|PaddleOCR-VL-1.8';
}
function engToSettings(val) {
  const parts = String(val || 'local|v1.8|PaddleOCR-VL-1.8').split('|');
  const b = parts[0] === 'online' ? 'online' : 'local';
  return {
    ocr_backend: b,
    pipeline_version: (b === 'online' ? 'v1.8' : (parts[1] || 'v1.8')),
    online_model: parts[2] || 'PaddleOCR-VL-1.8',
  };
}
function renderTopEngine() {
  const seg = $('#topEngine');
  const cap = state.cap || { ok: true };
  const b = (state.settings && state.settings.ocr_backend) || 'local';
  if (seg) {
    [...seg.querySelectorAll('button')].forEach(x => x.classList.toggle('active', x.dataset.eng === b));
    seg.title = !cap.ok
      ? '本机显卡不满足本地识别，只能在线'
      : (b === 'online' ? '当前：在线识别（点「本地」切回显卡）' : '当前：本地 GPU 识别（点「在线」切到云 API）');
  }
  const mc = $('#modelSelect');
  if (mc) {
    mc.disabled = (b === 'online');
    mc.title = b === 'online' ? '在线模式下型号由「识别引擎」里的在线模型决定' : '';
  }
}
async function refreshQuota() {
  const el = $('#quotaText');
  if (!el) return;
  try {
    const d = await api('/api/online/status');
    state.online = d;
    if (!d.token_set) { el.textContent = '未填 Token'; return; }
    let t = '已用 ' + d.used_today + ' / ' + d.limit + ' 页 · 剩 ' + d.remaining;
    if (d.exhausted) t += ' · 今日已耗尽';
    el.textContent = t;
  } catch (e) {
    el.textContent = '查询失败';
  }
}
function fillSettings() {
  for (const [k, sel] of Object.entries(SET_MAP)) {
    const el = $(sel); if (!el) continue;
    const v = state.settings[FIX[k] || k];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;  }
  /* 老配置里存过的本地引擎（opus / NLLB）都已下线，统一回到「关闭」 */
  const trSel = $('#setTranslateEngine');
  if (trSel && (!trSel.value || trSel.value === 'local' || trSel.value === 'nllb')) trSel.value = 'off';
  /* 翻译方向：老配置没这两项时按 自动 → 简中 兜底 */
  const trF = $('#setTrFrom'), trT = $('#setTrTo');
  if (trF && !trF.value) { trF.value = 'auto'; trF.dataset.dirty = ''; }
  if (trT && !trT.value) { trT.value = 'zh'; trT.dataset.dirty = ''; }
  hymtSyncUI();
  const eng = $('#setEngine');
  if (eng) {
    const want = engValue(state.settings);
    const has = [...eng.options].some(o => o.value === want && !o.disabled);
    /* 兜底值：能做本地才落到本地，不能就落到在线，别摆一个被禁用的选项 */
    eng.value = has ? want
      : ((state.cap && state.cap.ok) ? 'local|v1.8|PaddleOCR-VL-1.8'
        : 'online|v1.8|' + ((state.settings && state.settings.online_model) || 'PaddleOCR-VL-1.8'));
  }
  const ms = $('#modelSelect');
  if (ms) ms.value = (state.settings.pipeline_version === 'v1.5' ? 'v1.8' : state.settings.pipeline_version) || 'v1.8';
  $('#setLan').checked = !!state.settings.allow_lan;
  $('#setLanPort').value = state.settings.lan_port || 7861;
  renderTopEngine();
  renderEnvBlock();
  refreshQuota();
}
/* ---- 本地 Hy-MT3：模型切换 / 预载 / 卸载 ---- */
function hymtSyncUI() {
  const box = $('#hymtBox'), sel = $('#setTranslateEngine');
  if (box) box.hidden = !(sel && sel.value === 'hymt');
  const st = $('#hymtState');
  if (st && !st.dataset.busy) {
    const run = state.hymt && state.hymt.running;
    const md0 = $('#setHymtModel');
    const cur = (md0 && md0.value) || '1.8b';
    const ready = !!(state.hymt && (state.hymt.models || []).find(m => m.id === cur && m.ready));
    if (run) st.textContent = '已在显存：' + (state.hymt.running_model === '7b' ? '7B' : '1.8B');
    else if (!ready) st.textContent = '模型还没下载（点「预载到显存」可以现下）';
    else st.textContent = '未运行（第一次翻译会自己起）';
  }
  const md = $('#setHymtModel');
  if (md && md.dataset.readyModels) {
    const ready = String(md.dataset.readyModels).split(',');
    [...md.options].forEach(o => { o.disabled = ready.indexOf(o.value) < 0; });
  }
}
async function hymtRefresh() {
  try {
    const d = await api('/api/hymt/status');
    state.hymt = d;
    const md = $('#setHymtModel');
    if (md && d.models) md.dataset.readyModels = d.models.filter(m => m.ready).map(m => m.id).join(',');
    const st = $('#hymtState');
    if (st) { delete st.dataset.busy; }
    hymtSyncUI();
  } catch (e) { }
}
async function hymtWarm() {
  const st = $('#hymtState'), btn = $('#btnHymtWarm');
  const m = ($('#setHymtModel') || {}).value || '1.8b';
  if (st) { st.dataset.busy = '1'; st.textContent = '正在读进显存…（十几秒到一分钟）'; }
  if (btn) btn.disabled = true;
  try {
    const d = await api('/api/hymt/warm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: m })
    });
    toast(`本地模型已就绪（${m === '7b' ? '7B' : '1.8B'}，用了 ${d.seconds} 秒）`, 3200);
  } catch (e) {
    if (e.code === 'no_model') {
      /* 模型不在包里（1.3 / 8.7 GB 太大），第一次点预载就现问现下 */
      const name = m === '7b' ? '7B（约 8.7 GB）' : '1.8B（约 1.3 GB）';
      if (st) { delete st.dataset.busy; st.textContent = '模型还没下载'; }
      if (btn) btn.disabled = false;
      const go = await askConfirm({
        title: '还没下载模型',
        text: `本地翻译要用的 Hy-MT3 ${name} 还没下载。现在从网上下一份吗？下完会自动预载到显存。`,
        ok: '下载', danger: false
      });
      if (go) await hymtDownload(m);
      await hymtRefresh();
      return;
    }
    if (e.code === 'no_bin') {
      toast('这个包缺 llama-server，本地翻译用不了——换 2.1.38 之后的完整包', 7000);
    } else {
      toast('预载失败：' + e.message, 5000);
    }
  }
  if (btn) btn.disabled = false;
  await hymtRefresh();
}
/* 下模型：起后台任务 → 每 1.2 秒问一次进度 → 下完自动预载 */
async function hymtDownload(m) {
  const st = $('#hymtState'), btn = $('#btnHymtWarm');
  const lab = m === '7b' ? '7B' : '1.8B';
  if (btn) btn.disabled = true;
  if (st) { st.dataset.busy = '1'; st.textContent = `正在下载模型（${lab}）…`; }
  try {
    await api('/api/hymt/download', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: m })
    });
  } catch (e) {
    if (btn) btn.disabled = false;
    if (st) { delete st.dataset.busy; }
    toast('下载没起来：' + e.message, 6000);
    return;
  }
  let d = null; const t0 = Date.now();
  while (true) {
    await new Promise(r => setTimeout(r, 1200));
    try { d = (await api('/api/hymt/download')).download; } catch (e) { }
    if (d && d.state === 'running') {
      if (st) st.textContent = d.total
        ? `正在下载 ${d.percent}%　${d.mb_done} / ${d.mb_total} MB` + (d.speed ? `　${d.speed} MB/s` : '')
        : `正在下载 已收 ${d.mb_done} MB…`;
    }
    if (d && d.state === 'done') { toast('模型下载完成（' + d.mb_total + ' MB），开始预载到显存', 3000); break; }
    if (d && d.state === 'error') { toast('下载失败：' + (d.error || '未知原因') + '（也可以手动把 gguf 放到 webui\\models\\hy-mt3\\）', 9000); break; }
    if (Date.now() - t0 > 3600000) { toast('下载超过 1 小时，先停下：后台还在下就等它完，再点预载', 6000); break; }
  }
  if (btn) btn.disabled = false;
  if (st) { delete st.dataset.busy; }
  await hymtRefresh();
  if (d && d.state === 'done') await hymtWarm();
}
async function hymtStop() {
  try {
    await api('/api/hymt/stop', { method: 'POST' });
    toast('已从显存放掉本地模型', 2600);
  } catch (e) { toast('卸载失败：' + e.message); }
  await hymtRefresh();
}

async function saveSettings() {
  const s = {};
  for (const [k, sel] of Object.entries(SET_MAP)) {
    const el = $(sel); if (!el) continue;
    s[FIX[k] || k] = el.type === 'checkbox' ? el.checked : el.value;
  }
  s.allow_lan = $('#setLan').checked;
  s.lan_port = parseInt($('#setLanPort').value, 10) || 7861;
  const engEl = $('#setEngine');
  if (engEl && engEl.value) Object.assign(s, engToSettings(engEl.value));
  // Token 留空视为「不修改」：避免多标签页并存或忘填时把已保存的 Token 覆盖成空
  if (!s.paddle_token && state.settings && state.settings.paddle_token) delete s.paddle_token;
  try {
    const d = await api('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s)
    });
    state.settings = d.settings || s;
    await refreshCapability();      /* 保存后 POST 不回这几个只读字段，单独再取一次 */
    fillSettings();
    if (d.lan) renderLan(d.lan);
    $('#drawer').hidden = true; $('#drawerMask').hidden = true;
    /* 保存就只是保存：不追问要不要重新解析，避免误触发整份文件重跑 */
    toast(d.lan && d.lan.error ? d.lan.error : '设置已保存，下次解析生效');
    hymtRefresh();
  } catch (e) { toast('保存失败：' + e.message); }
}
function renderLan(d) {
  const el = $('#lanUrls');
  if (!el) return;
  if (d && d.enabled && d.urls && d.urls.length) {
    el.innerHTML = `已开启，同网段访问地址：` + d.urls.map(u => `<span class="mono">${esc(u)}</span>`).join(' ');
  } else if (d && d.error) {
    el.textContent = d.error;
  } else {
    el.textContent = '未开启。开启后同一 Wi-Fi／局域网内的手机、平板可以打开这里显示的地址。';
  }
}

/* ---------------- init ---------------- */
async function refreshLan() {
  try {
    const d = await api('/api/lan');
    renderLan(d);
    $('#aboutLan').innerHTML = d.enabled
      ? `局域网地址：` + d.urls.map(u => `<span class="mono">${esc(u)}</span>`).join(' ')
      : '局域网访问：未开启（可在系统设置里打开）';
  } catch (e) { }
}

function bind() {
  $('#btnNew').onclick = () => $('#fileInput').click();
  $('#fileInput').onchange = e => { uploadFiles(e.target.files); e.target.value = ''; };
  const openDrawer = () => {
    fillSettings(); loadStats(); refreshLan(); hymtRefresh();
    $('#drawer').hidden = false; $('#drawerMask').hidden = false;
    $('#btnSettings').classList.add('active');
  };
  $('#btnSettings').onclick = openDrawer;

  /* 设置面板宽度可拖拽：左边沿的把手按住左右拖，宽度记在 localStorage，双击复位 */
  (function initDrawerResize() {
    const d = $('#drawer'), grip = $('#drawerGrip');
    if (!d || !grip) return;
    const KEY = 'pocr.drawerW.v1';
    const clamp = w => Math.min(Math.max(w, 320), Math.max(window.innerWidth - 60, 320));
    let saved = parseInt(localStorage.getItem(KEY) || '0', 10);
    if (saved > 320) d.style.width = clamp(saved) + 'px';
    let on = false;
    const move = e => {
      if (!on) return;
      d.style.width = clamp(window.innerWidth - e.clientX) + 'px';
    };
    const stop = () => {
      if (!on) return;
      on = false; grip.classList.remove('on');
      document.body.style.userSelect = ''; document.body.style.cursor = '';
      document.removeEventListener('mousemove', move);
      localStorage.setItem(KEY, String(parseInt(getComputedStyle(d).width, 10) || 0));
    };
    grip.addEventListener('mousedown', e => {
      on = true; e.preventDefault(); grip.classList.add('on');
      document.body.style.userSelect = 'none'; document.body.style.cursor = 'col-resize';
      document.addEventListener('mousemove', move);
    });
    document.addEventListener('mouseup', stop);
    grip.addEventListener('dblclick', () => {
      d.style.width = ''; localStorage.removeItem(KEY); toast('面板宽度已复位');
    });
    window.addEventListener('resize', () => {
      if (!d.hidden) { const w = parseInt(getComputedStyle(d).width, 10); if (w > clamp(w)) d.style.width = clamp(w) + 'px'; }
    });
  })();

  /* 顶栏「本地 / 在线」一键切换，不用进设置 */
  async function switchEngine(backend) {
    const cur = (state.settings && state.settings.ocr_backend) || 'local';
    if (backend === 'local' && !(state.cap && state.cap.ok)) {
      toast((state.cap && state.cap.reason) || '本机不提供本地识别，只能用在线', 5200);
      openDrawer();
      return;
    }
    if (cur === backend) { toast(backend === 'online' ? '现在就是在用在线识别' : '现在就是在用本地显卡识别'); return; }
    if (backend === 'online' && !(state.settings && state.settings.paddle_token)) {
      toast('还没填 Access Token，先粘进来再切');
      openDrawer();
      const t = $('#setPaddleToken'); if (t) t.focus();
      return;
    }
    const payload = backend === 'online'
      ? { ocr_backend: 'online', online_model: (state.settings.online_model || 'PaddleOCR-VL-1.8') }
      : { ocr_backend: 'local', pipeline_version: (state.settings.pipeline_version || 'v1.8') };
    try {
      const d = await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      state.settings = d.settings || state.settings;
      renderTopEngine(); fillSettings();
      toast(backend === 'online'
        ? '已切到在线识别（' + state.settings.online_model + '）· 结果照样进本地校对流程'
        : '已切回本地 GPU 识别（' + state.settings.pipeline_version + '）');
    } catch (e) { toast(e.message); }
  }
  $$('#topEngine button').forEach(b => b.onclick = () => switchEngine(b.dataset.eng));
  $('#btnCloseDrawer').onclick = $('#drawerMask').onclick = () => {
    $('#drawer').hidden = true; $('#drawerMask').hidden = true;
    $('#btnSettings').classList.remove('active');
  };
  $('#btnSaveSettings').onclick = saveSettings;
  /* 设置面板每行是 <label>：点行内空白或蓝色小标签会顺带展开/聚焦里面的控件。
     这里只放行控件本身，其它位置的点击一律拦掉默认行为。 */
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest || !t.closest('.set-row')) return;
    if (t.closest('input,select,button,a,textarea,option')) return;
    e.preventDefault();
  }, true);
  if ($('#setTranslateEngine')) $('#setTranslateEngine').onchange = hymtSyncUI;
  if ($('#btnHymtWarm')) $('#btnHymtWarm').onclick = hymtWarm;
  if ($('#btnHymtStop')) $('#btnHymtStop').onclick = hymtStop;
  if ($('#btnNetCheck')) $('#btnNetCheck').onclick = async () => {
    const btn = $('#btnNetCheck'), note = $('#netCheckNote');
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '测试中…';
    if (note) { note.hidden = false; note.textContent = '正在按当前设置探测（约需 5–20 秒）…'; }
    try {
      const d = await api('/api/net/check');
      const rows = d.targets.map(t => {
        if (t.state === 'down' || !t.ok) return `<span class="nbad">✗ ${esc(t.name)}：连不上（${t.ms} ms）<br>${esc(String(t.detail || '').slice(0, 110))}</span>`;
        if (t.state === 'auth') return `<span class="nwarn">⚠ ${esc(t.name)}：网络已通（${t.ms} ms），${esc(t.detail)} = 密钥或 API 未启用</span>`;
        return `<span class="nok">✓ ${esc(t.name)}：网络已通（${t.ms} ms，${esc(t.detail)}）</span>`;
      });
      if (note) note.innerHTML = `<b>当前代理：</b>${d.proxy ? esc(d.proxy) : '不使用（直连）'}` +
        (d.system && !d.proxy ? `　<b>系统代理：</b>${esc(d.system)}（设置里填了 off 才不用它）` : '') +
        '<br>' + rows.join('<br>');
    } catch (e) {
      if (note) note.textContent = '测试失败：' + e.message;
    } finally {
      btn.disabled = false; btn.textContent = old;
    }
  };
  if ($('#btnQuota')) $('#btnQuota').onclick = async () => { await refreshQuota(); toast('额度已刷新'); };
  /* 「清除 Token」已去掉：误点一次就得重新去 AI Studio 复制，风险高过收益 */
  $('#btnResetSettings').onclick = async () => {
    state.settings = await api('/api/settings'); fillSettings(); toast('已恢复默认（未保存）');
  };
  $('#setOpenUploads').onclick = () => api('/api/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ which: 'uploads' }) }).catch(e => toast(e.message));
  $('#setOpenResults').onclick = () => api('/api/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ which: 'results' }) }).catch(e => toast(e.message));
  $('#setManage').onclick = () => { $('#drawer').hidden = true; $('#drawerMask').hidden = true; openData(); };
  $('#setLan').onchange = async e => {
    const on = e.target.checked;
    try {
      const d = await api('/api/lan', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: on, port: parseInt($('#setLanPort').value, 10) || 7861 })
      });
      renderLan(d); state.settings.allow_lan = !!d.enabled;
      toast(d.enabled ? '局域网访问已开启' : '已关闭局域网访问');
    } catch (err) {
      e.target.checked = !on; toast('开启失败：' + err.message, 3600);
    }
  };

  /* 整本重跑的确认已挪进 fileAction('parse')（原来绑在早已不存在的 #btnReParse 上，等于没生效） */
  $('#btnPower').onclick = () => powerAskStop();
  $('#pwStart').onclick = () => powerStart();
  $('#btnHelp').onclick = () => $('#helpMask').hidden = false;
  if ($('#btnCloseHelp')) $('#btnCloseHelp').onclick = () => $('#helpMask').hidden = true;
  /* 只点空白遮罩才关（以前整块 mask 都绑了关闭，点正文/配图一下就没了） */
  if ($('#helpMask')) {
    $('#helpMask').onclick = ev => { if (ev.target === $('#helpMask')) $('#helpMask').hidden = true; };
    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Escape') return;
      if ($('#imgView') && !$('#imgView').hidden) return;   /* 查看器开着时 Esc 只关查看器 */
      if (!$('#helpMask').hidden) $('#helpMask').hidden = true;
    });
  }
  if ($('#btnDonate')) {
    const dOpen = () => { const m = $('#donateMask'); if (m) m.hidden = false; };
    const dClose = () => { const m = $('#donateMask'); if (m) m.hidden = true; };
    $('#btnDonate').onclick = dOpen;
    if ($('#btnCloseDonate')) $('#btnCloseDonate').onclick = dClose;
    if ($('#btnDonateDone')) $('#btnDonateDone').onclick = dClose;
    if ($('#donateMask')) {
      $('#donateMask').onclick = ev => { if (ev.target === $('#donateMask')) dClose(); };
      document.addEventListener('keydown', ev => {
        if (ev.key !== 'Escape') return;
        if ($('#imgView') && !$('#imgView').hidden) return;   /* 查看器开着时 Esc 只关查看器 */
        if (!$('#donateMask').hidden) dClose();
      });
    }
  }
  /* 点帮助配图 / 收款码：用全站同款图片查看器就地放大（滚轮缩放、拖动平移、双击 1:1、R/L 旋转、Esc 关闭），不再开新标签页 */
  document.addEventListener('click', ev => {
    const a = ev.target.closest && ev.target.closest('[data-zoom]');
    if (!a) return;
    ev.preventDefault();
    const img = a.querySelector('img');
    ivOpen(a.getAttribute('data-zoom'), (img && (img.getAttribute('alt') || '')) || '');
  });
  /* 右键菜单：默认那套用不上，换成只有一个「使用帮助」的小菜单；
     输入框 / 文本域 / 可编辑段落里保持系统菜单，不然复制粘贴没法用 */
  if ($('#ctxMenu')) {
    const ctx = $('#ctxMenu');
    const ctxHide = () => { ctx.hidden = true; };
    document.addEventListener('contextmenu', ev => {
      if (ev.defaultPrevented) return;                 /* 表格单元格等自己处理了 */
      const t = ev.target;
      if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
      ev.preventDefault();
      ctx.hidden = false;
      const w = 150, h = ctx.offsetHeight || 40;
      const x = Math.min(ev.clientX, window.innerWidth - w - 8);
      const y = Math.min(ev.clientY, window.innerHeight - h - 8);
      ctx.style.left = Math.max(6, x) + 'px';
      ctx.style.top = Math.max(6, y) + 'px';
    });
    ctx.addEventListener('click', ev => {
      const it = ev.target.closest('.ctx-item');
      if (!it) return;
      ctxHide();
      if (it.dataset.act === 'help') $('#helpMask').hidden = false;
    });
    document.addEventListener('mousedown', ev => {
      if (!ctx.hidden && !(ev.target.closest && ev.target.closest('#ctxMenu'))) ctxHide();
    });
    document.addEventListener('keydown', ev => { if (ev.key === 'Escape') ctxHide(); });
    window.addEventListener('scroll', ctxHide, true);
  }
  $('#btnAbout').onclick = async () => {
    $('#aboutUrl').textContent = location.origin;
    $('#aboutMask').hidden = false;
    refreshLan();
    try {
      const h = await api('/api/health');
      $('#aboutEnv').textContent = `模型：${h.model} · Paddle ${h.paddle}${h.cuda ? ' · CUDA 就绪' : ' · CPU'}`;
    } catch (e) { }
  };
  $('#btnCloseAbout').onclick = $('#aboutMask').onclick = () => $('#aboutMask').hidden = true;

  $('#btnMenu').onclick = () => document.body.classList.toggle('side-collapsed');
  if ($('#btnLayoutReset')) $('#btnLayoutReset').onclick = () => layoutReset();
  $('#btnQueue').onclick = () => {
    $('#queueMask').hidden = false;
    renderQueue();
    api('/api/jobs').then(d => { state.jobs = d.items || []; updateQueueBadge(); renderQueue(); }).catch(() => { });
  };
  // 关闭按钮与点遮罩空白处都能关（原来把同一个带 target 判断的 handler 同时绑给按钮，
  // 导致点 ✕ 时 target 是按钮 → 被判定为内部点击直接 return，按钮形同失效）
  $('#btnCloseQueue').onclick = e => {
    e.stopPropagation();
    $('#queueMask').hidden = true;
  };
  $('#queueMask').onclick = e => {
    if (e.target !== $('#queueMask')) return;
    $('#queueMask').hidden = true;
  };
  $('#queueClearDone').onclick = async () => {
    const done = state.jobs.filter(j => ['done', 'error', 'cancelled'].includes(j.status));
    if (!done.length) return toast('没有可清除的已完成任务');
    for (const j of done) { try { await api(`/api/jobs/${j.id}`, { method: 'DELETE' }); } catch (e) { } }
    const d = await api('/api/jobs'); state.jobs = d.items || [];
    renderQueue(); updateQueueBadge(); toast('已清除完成记录');
  };
  $('#queueList').onclick = e => {
    const row = e.target.closest('.q-row'); if (!row) return;
    const act = e.target.closest('[data-act]'); if (!act) return;
    queueAction(act.dataset.act, row.dataset.id);
  };
  $('#btnStop').onclick = async () => {
    if (!state.current) return;
    try { await api(`/api/jobs/${state.current}/cancel`, { method: 'POST' }); toast('正在停止…（等当前这几页跑完，通常 1 分钟内）'); }
    catch (e) { toast(e.message); }
  };

  $$('.side-tab').forEach(t => t.onclick = () => {
    if (t.dataset.view === 'data') openData();
    else closeData();
  });
  $('#fileSearch').oninput = e => { state.query = e.target.value; renderFiles(); };
  const bnf = $('#btnNewFolder');
  if (bnf) bnf.onclick = newFolder;

  /* 右键文件＝同一张菜单，直接浮在鼠标位置（点「⋯」是旧入口，留着但内容一样） */
  $('#sidebar').addEventListener('contextmenu', e => {
    const item = e.target.closest && e.target.closest('.file-item');
    if (!item) return;
    if (e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    e.preventDefault();
    e.stopPropagation();
    openFileMenuAt(item.dataset.id, e.clientX, e.clientY);
  });

  /* 文件列表 + 底部文件夹条共用一套点击/拖拽 */
  $('#sidebar').addEventListener('click', e => {
    /* 文件夹图标：点＝进去看文件；⋯＝文件夹操作；＋＝新建 */
    const tile = e.target.closest('.fold-tile');
    if (tile) {
      const fav = e.target.closest('[data-fact]');
      if (fav) {
        e.stopPropagation();
        if (fav.dataset.fact === 'menu') return folderMenu(fav, fav.dataset.fid);
        return;
      }
      if (tile.dataset.newfold) return newFolder();
      return openFolder(tile.dataset.foldId);
    }
    if (e.target.closest('#foldBack')) return folderBack();
    const head = e.target.closest('.fg-head');
    if (head) {
      const act = e.target.closest('[data-fact]');
      if (act) {
        e.stopPropagation();
        if (act.dataset.fact === 'unarchAll') { unarchiveAll(); return; }
        if (act.dataset.fact === 'menu') { folderMenu(act, head.dataset.fid); return; }
        return;
      }
      const key = head.dataset.fkey;
      setOpen(key, !isOpen(key, !head.classList.contains('fg-arch')));
      renderFiles();
      return;
    }
    const item = e.target.closest('.file-item');
    if (!item) return;
    const act = e.target.closest('[data-act]');
    if (act) {
      e.stopPropagation();
      if (act.dataset.act === 'menu') return openFileMenu(e, item.dataset.id, act);
      if (act.dataset.act === 'del') return deleteFiles([item.dataset.id]);
    }
    selectFile(item.dataset.id);
  });

  /* 把文件拖到文件夹图标上＝移入；拖到「未分类」＝移出；拖到返回栏/顶部空白＝移到上一层 */
  const fl = $('#sidebar');
  const dropTarget = t => t && t.closest
    ? t.closest('.fold-tile[data-fold-id], .file-sec[data-dropfolder], [data-dropup]') : null;
  const clearOver = () => $$('#sidebar .over').forEach(x => x.classList.remove('over'));
  const showDropUp = on => {
    const z = $('#dropUp');
    if (z) z.hidden = !on;
    const fb = $('#sidebar .fold-bar');
    if (fb) fb.classList.toggle('up-on', !!on);
  };
  fl.addEventListener('dragstart', e => {
    const item = e.target.closest('.file-item');
    if (!item) return;
    state.dragId = item.dataset.id;
    state.internalDrag = true;                       /* 内部拖动，别触发「松开鼠标上传」遮罩 */
    const ov = $('#dragOverlay'); if (ov) ov.hidden = true;
    try { e.dataTransfer.setData('text/plain', item.dataset.id); } catch (er) { }
    e.dataTransfer.effectAllowed = 'move';
    item.classList.add('dragging');
    fl.classList.add('is-dragging');
    if (foldViewId() && folderOf(foldViewId())) showDropUp(true);   /* 在文件夹里才提示「移到上一层」 */
  });
  fl.addEventListener('dragend', () => {
    state.dragId = '';
    state.internalDrag = false;
    fl.classList.remove('is-dragging');
    showDropUp(false);
    $$('#sidebar .dragging').forEach(x => x.classList.remove('dragging'));
    clearOver();
  });
  fl.addEventListener('dragover', e => {
    const t = dropTarget(e.target);
    if (!t || !state.dragId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    $$('#sidebar .over').forEach(x => { if (x !== t) x.classList.remove('over'); });
    t.classList.add('over');
  });
  fl.addEventListener('dragleave', e => {
    const t = dropTarget(e.target);
    if (t && !t.contains(e.relatedTarget)) t.classList.remove('over');
  });
  fl.addEventListener('drop', async e => {
    const t = dropTarget(e.target);
    if (!t) return;
    e.preventDefault();
    t.classList.remove('over');
    showDropUp(false);
    let id = '';
    try { id = e.dataTransfer.getData('text/plain') || ''; } catch (er) { }
    id = id || state.dragId || '';
    const f = state.files.find(x => x.id === id);
    if (!f) return;
    const up = t.dataset.dropup !== undefined;
    const to = up ? '' : (t.dataset.foldId !== undefined ? t.dataset.foldId : '');
    if ((f.folder || '') === to) {
      return toast(up ? '这个文件已经不在文件夹里' : (to ? '已经在这个文件夹里' : '这个文件本来就在未分类'));
    }
    await fileMeta(id, { folder: to });
    toast(up ? '已移到上一层（未分类）' : (to ? '已移入文件夹「' + folderName(to) + '」' : '已移回未分类'));
  });

  /* my data */
  $('#btnCloseData').onclick = closeData;
  $('#dataMask').addEventListener('click', e => { if (e.target === $('#dataMask')) closeData(); });
  $('#dmSearch').oninput = e => { state.dmQuery = e.target.value; renderData(); };
  $('#dmSelectAll').onclick = () => { state.files.forEach(f => state.sel.add(f.id)); renderData(); };
  $('#dmInvert').onclick = () => {
    state.files.forEach(f => state.sel.has(f.id) ? state.sel.delete(f.id) : state.sel.add(f.id));
    renderData();
  };
  $('#dmDelSel').onclick = () => deleteFiles(Array.from(state.sel));
  $('#dmOpenDir').onclick = () => api('/api/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ which: 'uploads' }) }).catch(e => toast(e.message));
  $('#dmParseSel').onclick = async () => {
    const ids = [...state.sel].filter(id => { const f = state.files.find(x => x.id === id); return f && !f.parsed; });
    if (!ids.length) return toast('所选文件都已解析，可用行内「解析」强制重解析');
    const d = await api('/api/parse_batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, force: false })
    });
    toast(`已加入队列 ${d.started} 个`); await loadFiles(); renderData();
  };
  $('#dmParseAll').onclick = async () => {
    const ids = state.files.filter(f => !f.parsed).map(f => f.id);
    if (!ids.length) return toast('没有未解析的文件');
    const d = await api('/api/parse_batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, force: false })
    });
    toast(`已加入队列 ${d.started} 个`); await loadFiles(); renderData();
  };
  $('#dmClear').onclick = async () => {
    if (!state.files.length) return toast('没有可清空的数据');
    const up = state.files.reduce((s, f) => s + (f.size || 0) + (f.result_size || 0), 0);
    const ok = await askConfirm({
      title: '清空全部数据',
      text: `将删除全部 ${state.files.length} 个文件的上传原件与解析结果，约 ${fmtBytes(up)}。<br><b>此操作不可恢复，确定继续？</b>`,
      ok: '全部清空'
    });
    if (!ok) return;
    try {
      const d = await api('/api/data/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'all' }) });
      toast(`已清空 ${d.deleted || 0} 个文件，释放 ${fmtBytes(d.freed)}`, 3000);
      state.sel.clear(); resetView(); await loadFiles(); renderData(); loadStats();
    } catch (e) { toast('清空失败：' + e.message); }
  };
  $('#dmClearResults').onclick = async () => {
    const ok = await askConfirm({
      title: '清空解析结果',
      text: '仅删除解析结果（Markdown / JSON / 裁图 / 页面图），上传原件保留，可随时重新解析。正在解析的文件会跳过。<br><b>确定继续？</b>',
      ok: '清空结果'
    });
    if (!ok) return;
    try {
      const d = await api('/api/data/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'results' }) });
      toast(`已清空解析结果，释放 ${fmtBytes(d.freed)}${d.skipped ? `，跳过 ${d.skipped} 个进行中` : ''}`, 3200);
      resetView(); await loadFiles(); renderData(); loadStats();
    } catch (e) { toast('清空失败：' + e.message); }
  };
  $('#dmCleanOrphans').onclick = async () => {
    try {
      const d0 = await api('/api/data/clean_orphans', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!d0.cleaned) return toast('没有发现残留结果目录');
      toast(`已清理 ${d0.cleaned} 个残留结果目录，释放 ${fmtBytes(d0.freed)}`, 3200);
      await loadFiles(); renderData(); loadStats();
    } catch (e) { toast('清理失败：' + e.message); }
  };
  $('#dmList').addEventListener('click', e => {
    const row = e.target.closest('.dm-row'); if (!row) return;
    const id = row.dataset.id;
    if (e.target.classList.contains('dm-check')) {
      e.target.checked ? state.sel.add(id) : state.sel.delete(id);
      $('#dmSelInfo').textContent = `已选 ${state.sel.size} 项`;
      $('#dmDelSel').disabled = !state.sel.size;
      return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) { closeData(); selectFile(id); return; }
    e.stopPropagation();
    if (act.dataset.act === 'del') return deleteFiles([id]);
    if (act.dataset.act === 'parse') { closeData(); return startParse(id, true); }
    if (act.dataset.act === 'dl') return download(id, 'md');
    if (act.dataset.act === 'rename') { const f = state.files.find(x => x.id === id); if (f) renameFile(f); return; }
    if (act.dataset.act === 'open') { closeData(); return selectFile(id); }
  });

  $$('.tab').forEach(t => t.onclick = () => {
    const was = state.tab;
    $$('.tab').forEach(x => x.classList.remove('active'));
    t.classList.add('active'); state.tab = t.dataset.tab; renderResultTab();
    /* 切到 Markdown：整本排好后落在当前这一页上 */
    if (state.tab === 'md') {
      try { mdRawSync(); } catch (e) { }
      try { mdBookBuild(function () { mdScrollToPage(state.page); }); } catch (e) { }
    }
    /* 切到全文翻译：三栏各就各位，落在当前这一页 */
    if (state.tab === 'tri' && was !== 'tri') {
      try { triBuild(function () { triScrollToPageSafe(state.page); triPlan(state.page); }); } catch (e) { }
    }
  });
  /* 三栏对照：强制整本翻译 / 停止 / 两根可以拖的隔条 */
  if ($('#btnTrAll')) $('#btnTrAll').onclick = () => { triAll(); };
  /* Markdown 页：噪声隐藏 / 原样切换（默认隐藏，记在本地） */
  if ($('#btnMdRaw')) $('#btnMdRaw').onclick = () => {
    MDB.raw = !MDB.raw;
    try { localStorage.setItem('mdRaw', MDB.raw ? '1' : '0'); } catch (e) { }
    mdRawSync();
    const keep = state.page;
    mdBookReset();
    try { mdBookBuild(function () { mdScrollToPage(keep); }); } catch (e) { }
  };
  if ($('#btnTrStop')) $('#btnTrStop').onclick = async () => {
    if (!TRI.job) return;
    try { await fetch('/api/job/' + TRI.job + '/cancel', { method: 'POST' }); } catch (e) { }
    toast('已请求停止：这一页译完就停手，译好的都留着', 3600);
  };
  wsPaneBind();
  window.addEventListener('resize', () => {
    clearTimeout(window._paneRz);
    window._paneRz = setTimeout(() => { try { paneRelayout(); } catch (e) { } }, 90);
  });
  /* 浏览器缩放（Ctrl +/-）不一定每次都发 resize，加 visualViewport 兜一手 */
  if (window.visualViewport) window.visualViewport.addEventListener('resize', () => {
    clearTimeout(window._paneRz);
    window._paneRz = setTimeout(() => { try { paneRelayout(); } catch (e) { } }, 90);
  });
  $('#modelSelect').onchange = e => {
    state.settings.pipeline_version = e.target.value;
    const eng = $('#setEngine');
    if (eng && state.settings.ocr_backend !== 'online') eng.value = engValue(state.settings);
    saveSettings();
  };

  $('#chkBoxes').onchange = e => { state.showBoxes = e.target.checked; renderBoxes(); };
  /* 左边「连续滚动」只管原图：按页连着排，滚轮一直往下翻 */
  const setStripMode = on => {
    state.strip = !!on;
    const a = $('#chkScroll');
    if (a) a.checked = state.strip;
    if (!state.result) return;
    if (state.strip) {
      stripShow();
      toast('原图连续滚动：左边按页连着排，滚轮一直往下翻');
    } else {
      $('#pageStrip').hidden = true;
      $('#pageWrap').style.display = 'block';
      renderImage(); renderBoxes();
      toast('原图：已切回单页');
    }
  };
  $('#chkScroll').onchange = e => setStripMode(e.target.checked);
  /* 解析结果放大缩小：按钮 / Ctrl+滚轮 都行，和左边原图一个手感 */
  if ($('#btnResZoomIn')) $('#btnResZoomIn').onclick = () => resZoomStep(0.1);
  if ($('#btnResZoomOut')) $('#btnResZoomOut').onclick = () => resZoomStep(-0.1);
  if ($('#btnResZoomFit')) $('#btnResZoomFit').onclick = () => { state.resZoom = 1; applyResZoom(); };
  /* 译文栏头部那组 − ＋：给只点鼠标的人用；点数字直接回 100% */
  if ($('#btnTrZoomIn')) $('#btnTrZoomIn').onclick = () => trZoomStep(0.1);
  if ($('#btnTrZoomOut')) $('#btnTrZoomOut').onclick = () => trZoomStep(-0.1);
  if ($('#trZoomLabel')) {
    $('#trZoomLabel').title = '点一下回到 100%';
    $('#trZoomLabel').onclick = () => { state.trZoom = 1; applyTrZoom(); };
  }
  if ($('#zoomLabel')) {
    $('#zoomLabel').title = '点一下回到 100%';
    $('#zoomLabel').onclick = () => { state.zoom = 1; applyZoom(); };
  }
  $('#resultScroll').addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    resZoomStep(e.deltaY < 0 ? 0.1 : -0.1);
  }, { passive: false });
  /* 译文栏：Ctrl+滚轮只缩译文，别让浏览器把整页放大 */
  if ($('#trScroll')) $('#trScroll').addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    trZoomStep(e.deltaY < 0 ? 0.1 : -0.1);
  }, { passive: false });
  /* 滚解析结果 → 左边原图跟到同一段（30ms 合并一次，不用 rAF：
     后台标签页里 rAF 会被浏览器挂起，同步就断了） */
  let resTick = 0;
  $('#resultScroll').addEventListener('scroll', () => {
    if (state.tab === 'md') {                 /* Markdown 页：滚到哪页，左边原图跟到哪页 */
      if (resTick) return;
      resTick = setTimeout(() => { resTick = 0; try { mdOnScroll(); } catch (e) { } }, 40);
      return;
    }
    if (state.tab === 'tri') {                /* 三栏对照：两栏互相跟，左边原图也跟 */
      if (resTick) return;
      resTick = setTimeout(() => { resTick = 0; try { triScrollFrom('mid'); } catch (e) { } }, 40);
      return;
    }
    if (!state.syncScroll) return;
    if (resTick) return;
    resTick = setTimeout(() => { resTick = 0; rssResToViewer(); }, 30);
  }, { passive: true });
  /* 译文栏滚 → 解析结果栏跟（同一个 tick 变量不行，各自一套） */
  let trTick = 0;
  if ($('#trScroll')) $('#trScroll').addEventListener('scroll', () => {
    if (state.tab !== 'tri' || trTick) return;
    trTick = setTimeout(() => { trTick = 0; try { triScrollFrom('right'); } catch (e) { } }, 40);
  }, { passive: true });
  /* 两栏的段落：鼠标划上去＝两栏同时亮那一段（不改滚动）；点一下＝两栏对齐到那一段 */
  [['#triBook', '#resultScroll', '#trScroll', '#trBook'], ['#trBook', '#trScroll', '#resultScroll', '#triBook']]
    .forEach(function (cfg) {
      const book = $(cfg[0]);
      if (!book) return;
      book.addEventListener('mouseover', e => {
        if (state.tab !== 'tri') return;
        const p = e.target.closest && e.target.closest('.tri-p[data-bid]');
        if (!p) return;
        const sec = p.closest('.tri-page');
        triPaintHi(sec ? +sec.dataset.page : 0, p.dataset.bid);
      });
      book.addEventListener('mouseleave', () => {
        if (state.tab !== 'tri') return;
        triPaintHi(TRI_HI.page, TRI_HI.bid);
      });
      book.addEventListener('click', e => {
        if (state.tab !== 'tri') return;
        const tg = e.target.closest && e.target.closest('.tri-tag');
        if (tg) { e.preventDefault(); e.stopPropagation(); triTagDo(tg); return; }
        const ab = e.target.closest && e.target.closest('.tri-act .ta-btn');
        if (ab) { e.preventDefault(); e.stopPropagation(); triActDo(ab); return; }
        const p = e.target.closest && e.target.closest('.tri-p[data-bid]');
        if (!p) return;
        const sec = p.closest('.tri-page');
        TRI_HI.page = sec ? +sec.dataset.page : 0;
        TRI_HI.bid = p.dataset.bid;
        triPaintHi(TRI_HI.page, TRI_HI.bid);
        triBringPair($(cfg[1]), book, $(cfg[2]), $(cfg[3]), TRI_HI.page, TRI_HI.bid);
        triSettle($(cfg[1]), book, $(cfg[2]), $(cfg[3]), TRI_HI.page, TRI_HI.bid);
        triKeepPlace(function () { triActOpen(p); });
      });
    });
  /* 原图区滚动 → 切页 + 右侧同步（rAF 节流） */
  let scrollTick = 0;
  $('#viewerScroll').addEventListener('scroll', () => {
    if (!state.strip || state.stripScrolling) return;
    if (scrollTick) return;
    scrollTick = requestAnimationFrame(() => { scrollTick = 0; stripOnScroll(); });
  }, { passive: true });
  /* 单页模式下滚原图 → 结果滚到对应段落 */
  let vsTick = 0;
  $('#viewerScroll').addEventListener('scroll', () => {
    if (state.strip) return;
    if (vsTick) return;
    vsTick = setTimeout(() => { vsTick = 0; rssViewerToRes(); }, 30);
  }, { passive: true });
  window.addEventListener('resize', () => {
    if (state.strip && state.result) { stripMeasure(); stripScrollTo(state.page); }
    if (!$('#reviewMask').hidden) rvFitImg();      /* 校对中心右侧原图跟着重新贴合 */
  });
  $('#btnThumbs').onclick = () => {
    state.thumbsOpen = !state.thumbsOpen;
    $('#btnThumbs').classList.toggle('on', state.thumbsOpen);
    renderThumbs();
  };
  $('#btnThClose').onclick = () => {
    state.thumbsOpen = false;
    $('#btnThumbs').classList.remove('on');
    renderThumbs();
  };
  $('#btnFit').onclick = $('#btnResetZoom').onclick = () => { state.zoom = 1; applyZoom(); };
  $('#btnZoomIn').onclick = () => { state.zoom = Math.min(3, +(state.zoom + .2).toFixed(2)); applyZoom(); };
  $('#btnZoomOut').onclick = () => { state.zoom = Math.max(.4, +(state.zoom - .2).toFixed(2)); applyZoom(); };
  $('#btnFirst').onclick = () => gotoPage(0);
  $('#btnLast').onclick = () => gotoPage(state.result ? state.result.pages.length - 1 : 0);
  $('#btnPrev').onclick = () => gotoPage(state.page - 1);
  $('#btnNext').onclick = () => gotoPage(state.page + 1);
  $('#pageInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = parseInt($('#pageInput').value, 10);
      if (!isNaN(v)) gotoPage(v - 1);
      else $('#pageInput').value = state.page + 1;
      $('#pageInput').blur();
    }
  });
  $('#pageInput').addEventListener('blur', () => { $('#pageInput').value = state.page + 1; });
  $('#btnReveal').onclick = () => state.current ? revealFile(state.current) : toast('请先选择文件');

  /* 复制解析：工具条上的按钮已撤掉，页脚那个「复制」照旧能用 */
  const copyAll = () => {
    if (!state.result) return toast('暂无解析结果');
    copyText(state.tab === 'json' ? JSON.stringify(currentPage(), null, 2) : state.result.markdown);
  };
  $('#btnCopyFoot').onclick = copyAll;
  /* 「编辑本页」按钮撤掉后，Markdown 标签双击即可打开编辑器，功能没丢 */
  const mdTab = $('.tab[data-tab="md"]');
  if (mdTab) {
    mdTab.title = '双击可直接编辑本页 Markdown';
    mdTab.addEventListener('dblclick', () => { if (state.result) openMdEditor(); });
  }
  /* 编辑开关：默认「可编辑」（双击就能改字）；想防误改的人自己切「已锁定」，
     切过之后记在本机。v2 换键名，让老用户的旧「锁定」偏好不再自动继承。 */
  if ($('#btnEditLock')) {
    try { state.editLock = localStorage.getItem(EDIT_LOCK_KEY) === '1'; } catch (e) { }
    $('#btnEditLock').onclick = () => applyEditLock(!state.editLock);
    applyEditLock(state.editLock, true);
    /* 「撤回/重做」宽屏绝对居中；结果区不够宽时切到 .narrow（退回普通流、紧贴右边按钮，仍是一行）。
       判据：居中需要两侧各留 actW/2，所以需求宽 ≈ 撤回组 + 2×(右侧按钮组 + 边距) */
    const lb0 = $('#lockBar');
    if (lb0) {
      const syncLB = () => {
        const mid = lb0.querySelector('.lockbar-mid');
        const act = lb0.querySelector('.lockbar-actions');
        let actW = 0;
        if (act) {
          const kids = [].slice.call(act.children);
          actW = kids.reduce((s, b) => s + b.offsetWidth, 0) + Math.max(0, kids.length - 1) * 8;
        }
        const need = (mid ? mid.offsetWidth : 0) + 2 * (actW + 42);
        lb0.classList.toggle('narrow', lb0.clientWidth < need);
        /* 再窄一档（比「锁钮 + 撤回组」还窄）：整个撤回组换到第二行，
           宁可两行也别把「重新解析此页」裁掉半截 */
        lb0.classList.toggle('ultra', lb0.clientWidth < (mid ? mid.offsetWidth : 0) + 70);
      };
      syncLB();
      window.addEventListener('resize', syncLB);
      setInterval(syncLB, 800);
    }
  }
  /* ✕ 必须能关：原来把同一个带 target 判断的 handler 绑给按钮，点 ✕ 时
     e.target 是按钮本身 → 被当成内部点击直接 return，✕ 就失效了 */
  $('#btnCloseMd').onclick = () => { $('#mdMask').hidden = true; };
  $('#mdMask').onclick = e => { if (e.target === $('#mdMask')) $('#mdMask').hidden = true; };
  $('#btnCancelMd').onclick = () => $('#mdMask').hidden = true;
  $('#btnSaveMd').onclick = saveMd;
  $('#mdText').addEventListener('input', updateMdPreview);

  window.addEventListener('resize', () => { const h1 = $('#searchHits'), h2 = $('#searchHist'); if (h1 && !h1.hidden) placeHitsPanel(); if (h2 && !h2.hidden) placeSearchHist(); });

  const openDlMenu = function (anchor) {
    const m = $('#dlMenu');
    m.hidden = false;
    const r = anchor.getBoundingClientRect();
    m.style.top = (r.bottom + 6) + 'px';
    m.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
  };
  if ($('#btnDownload2')) $('#btnDownload2').onclick = e => {
    e.stopPropagation();
    if (!state.current) return toast('请先选择文件');
    const m = $('#dlMenu');
    if (!m.hidden) { m.hidden = true; return; }
    openDlMenu(e.currentTarget);
  };
  $('#dlMenu').onclick = e => {
    const it = e.target.closest('[data-fmt],[data-act]');
    if (!it) return;
    $('#dlMenu').hidden = true;
    if (!state.current) return;
    if (it.dataset.act === 'folder') return api('/api/open', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ which: 'results', id: state.current })
    }).catch(err => toast(err.message));
    if (it.dataset.fmt === 'star') return downloadStar();
    download(state.current, it.dataset.fmt);
  };
  document.addEventListener('click', e => {
    if (!e.target.closest('#dlMenu') && !e.target.closest('#btnDownload2')) $('#dlMenu').hidden = true;
    if (!e.target.closest('#fileMenu')) $('#fileMenu').hidden = true;
    /* 点命中项时面板会重建 innerHTML，e.target 已脱离文档，closest('#searchHits') 会失真，故补 .hit 判定 */
    const hh = $('#searchHits'), sh2 = $('#searchHist');
    if (hh && !e.target.closest('#searchHits') && !e.target.closest('.search-box') && !e.target.closest('.hit')) hh.hidden = true;
    if (sh2 && !e.target.closest('#searchHist') && !e.target.closest('.search-box')) sh2.hidden = true;
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      /* 图片查看器在最上层：Esc 只关它，别把下面的帮助/打赏面板一起关掉 */
      if ($('#imgView') && !$('#imgView').hidden) return;
      ['#drawer', '#drawerMask', '#modalMask', '#dlMenu', '#fileMenu', '#helpMask', '#aboutMask', '#dataMask', '#queueMask', '#mdMask', '#donateMask'].forEach(s => { const el = $(s); if (el) el.hidden = true; });
      if (state.pickMode || state.pick.size) {          /* Esc 退出选择模式并清空已选 */
        state.pickMode = false; state.pick.clear();
        pickRender(); renderResultTab();
      }
      if (state.thumbsOpen) { }
      return;
    }
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag)) return;
    if (e.key === 'ArrowLeft') gotoPage(state.page - 1);
    if (e.key === 'ArrowRight') gotoPage(state.page + 1);
  });
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!$('#mdMask').hidden) { saveMd(); return; }
      if (state.current) startParse(state.current, true);
    }
  });

  $('#viewerScroll').addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    state.zoom = Math.min(3, Math.max(.4, +(state.zoom + (e.deltaY < 0 ? .1 : -.1)).toFixed(2)));
    applyZoom();
  }, { passive: false });

  document.addEventListener('paste', e => {
    if (!e.clipboardData) return;
    const files = Array.from(e.clipboardData.files || []).filter(f => /^image\//.test(f.type));
    if (files.length) { e.preventDefault(); uploadFiles(files); }
  });

  let dragDepth = 0;
  /* 侧栏内部「拖文件到文件夹」时不要弹「松开鼠标上传并解析」：用 state.internalDrag 挡住 */
  const hasFiles = e => !!(e.dataTransfer && e.dataTransfer.types &&
    Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0);
  document.addEventListener('dragenter', e => {
    if (state.internalDrag) return;
    e.preventDefault();
    if (!hasFiles(e)) return;          /* 拖文字/拖内部元素不算上传 */
    dragDepth++; $('#dragOverlay').hidden = false;
  });
  document.addEventListener('dragover', e => {
    if (state.internalDrag) return;
    e.preventDefault();
  });
  document.addEventListener('dragleave', e => {
    if (state.internalDrag) return;
    e.preventDefault();
    if (--dragDepth <= 0) { dragDepth = 0; $('#dragOverlay').hidden = true; }
  });
  document.addEventListener('drop', e => {
    if (state.internalDrag) { dragDepth = 0; $('#dragOverlay').hidden = true; return; }
    e.preventDefault(); dragDepth = 0; $('#dragOverlay').hidden = true;
    if (e.dataTransfer && e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files);
  });
}

/* ---------------- 校对中心（全书待确认清单） ---------------- */
const RV = { filter: 'pending', q: '', page: '', offset: 0, limit: 40, items: [], total: 0,
  stats: {}, sel: new Set(), editing: '', busy: false, cur: 0, keysHint: true, resumePage: null };

function rvKey(it) { return it.page + ':' + it.bid; }

function rvOpen() {
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  clearTimeout(rvSaveT); rvSaveT = 0;
  $('#reviewMask').hidden = false;
  winOpen('rv');
  RV.filter = 'pending'; RV.q = ''; RV.page = ''; RV.resumePage = null; RV.offset = 0; RV.items = [];
  RV.sel = new Set(); RV.editing = ''; RV.cur = 0;
  RV.imgWhole = false; RV.img = null;
  const ib = $('#rvImgBox'); if (ib) { ib.dataset.key = ''; ib.innerHTML = '<div class="rv-imgempty">点左侧任意一条，这里直接显示它所在的原图位置，不用退出校对中心</div>'; }
  const iw = $('#rvImgWhole'); if (iw) iw.textContent = '整页';
  $('#rvSearch').value = ''; $('#rvPage').value = ''; $('#rvBreak').textContent = '';
  const cf = $('#rvConf'); if (cf) cf.value = LOW_CONF.toFixed(2);
  $$('.rv-tab').forEach(b => b.classList.toggle('on', b.dataset.f === 'pending'));
  rvProgress();
  /* 先把断点读回来（恢复筛选/搜索/页码），再由 rvResume 统一触发一次加载，
     避免"先按默认条件读一遍、再按恢复条件读一遍"的两次请求 */
  rvResume();
}
async function rvResume() {                    /* 断点续做：恢复上次的筛选与位置 */
  try {
    const p = await api('/api/progress/' + state.current + '?conf=' + LOW_CONF.toFixed(2));
    const st = p.state || {};
    /* 若这次是「带着指定搜索词打开的」（比如从术语库点进来），断点里的筛选不要覆盖它 */
    const explicit = !!RV.explicit;
    RV.explicit = '';
    if (st.updated) $('#rvBreak').textContent = `上次校对 ${st.cur || '—'} · ${st.updated}`;
    if (!explicit && st.filter && st.filter !== RV.filter) {
      RV.filter = st.filter;
      $$('.rv-tab').forEach(b => b.classList.toggle('on', b.dataset.f === RV.filter));
    }
    if (!explicit && st.q) { RV.q = st.q; $('#rvSearch').value = st.q; }
    /* 断点里记的页码只用来「打开后滚到那一条」，绝不能当筛选条件：
       以前它会把整个清单过滤成那一页，那一页没有待确认条目时就成了空白（待确认 255 却 0 条） */
    if (!explicit && st.page !== null && st.page !== undefined && st.page !== '' && st.page < 1e6) {
      RV.resumePage = Number(st.page);
    }
  } catch (e) { }
  rvLoad(false);
}
let rvSaveT = 0;
function rvSaveBreakNow() {                     /* 立刻把当前筛选/位置写进断点 */
  if (!state.current) return Promise.resolve();
  const it = RV.items[RV.cur];
  return api('/api/progress/' + state.current, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filter: RV.filter, q: RV.q, page: RV.page,
      cur: it ? ('P' + (it.page + 1)) : '',
    })
  }).catch(() => { });
}
function rvSaveBreak() {                        /* 节流保存断点 */
  clearTimeout(rvSaveT);
  rvSaveT = setTimeout(() => { rvSaveT = 0; rvSaveBreakNow(); }, 800);
}
function rvProgress() {
  const st = RV.stats || {}, low = st.low ?? 0, ver = st.verified ?? 0;
  const pct = low ? Math.round(ver * 1000 / low) / 10 : 100;
  $('#rvPbar').style.width = pct + '%';
  $('#rvProgText').textContent = `已检查 ${ver} / ${low}（${pct}%）`;
}
function rvClose() {
  /* 关面板时先落一次断点，并取消排队中的节流保存，
     否则关掉后定时器会用「刚被重置的空筛选」把断点覆盖掉 */
  clearTimeout(rvSaveT);
  rvSaveT = 0;
  rvSaveBreakNow();
  $('#reviewMask').hidden = true;
  if (state.current) {
    api('/api/result/' + state.current).then(r => { setResult(r); renderAll(); }).catch(() => { });
  }
}
async function rvLoad(more) {
  /* 正在读的时候又来了新请求（比如打开面板后立刻用术语词搜索、恢复断点），
     就把最新一次记下来，等当前请求结束再按最新筛选条件重读，避免旧结果盖掉新条件 */
  if (RV.busy) { RV.queued = more ? 'more' : 'fresh'; return; }
  RV.busy = true;
  RV.queued = null;
  const mBtn = $('#rvMore');
  if (more && mBtn) { mBtn.disabled = true; mBtn.textContent = '加载中…'; }
  try {
    const qs = new URLSearchParams({
      filter: RV.filter, q: RV.q, offset: more ? RV.offset : 0, limit: RV.limit,
      conf: LOW_CONF.toFixed(2),
    });
    if (RV.page !== '') qs.set('page', RV.page);
    const d = await api(`/api/review/${state.current}?${qs.toString()}`);
    RV.items = more ? RV.items.concat(d.items) : d.items;
    RV.total = d.total; RV.stats = d.stats || {}; RV.offset = RV.items.length;
    if (!more && RV.cur >= RV.items.length) RV.cur = Math.max(0, RV.items.length - 1);
    if (!more) $('#rvList').scrollTop = 0;
    rvRender();
    rvProgress();
    if (!more) rvApplyResume();
    rvSaveBreak();
  } catch (e) { toast('读取失败：' + e.message); }
  RV.busy = false;
  if (mBtn) { mBtn.disabled = false; mBtn.textContent = '加载更多'; }
  if (RV.queued) {
    const q = RV.queued;
    RV.queued = null;
    rvLoad(q === 'more');
    return;
  }
  if (!more) rvAutoForward();          /* 这一页处理干净了就把后面的待确认接上来，别停在空白 */
}
/* 当前（页）待确认处理完 → 自动往后找还有待确认的页，把内容接进来；后面没了就绕回全书开头 */
let rvFwdBusy = false;
async function rvAutoForward() {
  if (rvFwdBusy) return;
  const mask = $('#reviewMask');
  if (!mask || mask.hidden) return;
  if (RV.filter !== 'pending' || RV.q) return;   /* 只在「待确认」且没搜索时自动接力 */
  if (RV.items.length) return;
  const pend = (RV.stats || {}).pending ?? 0;
  if (!pend) return;                             /* 全书都确认完了：空状态里会把账说清楚 */
  const base = (RV.page !== '') ? (+RV.page + 1) : 0;
  rvFwdBusy = true;
  try {
    const q1 = new URLSearchParams({ filter: 'pending', q: '', offset: 0, limit: String(RV.limit), conf: LOW_CONF.toFixed(2), from_page: String(base) });
    let d = await api(`/api/review/${state.current}?${q1.toString()}`);
    let wrapped = false;
    if (!d.items || !d.items.length) {
      if (!base) return;
      q1.set('from_page', '0');                  /* 后面没有了：绕回全书开头 */
      d = await api(`/api/review/${state.current}?${q1.toString()}`);
      wrapped = true;
    }
    if (!d.items || !d.items.length) return;
    RV.page = ''; $('#rvPage').value = '';
    RV.items = d.items; RV.total = d.total; RV.stats = d.stats || RV.stats;
    RV.offset = RV.items.length; RV.cur = 0; RV.editing = ''; RV.sel.clear();
    $('#rvList').scrollTop = 0;
    rvRender(); rvProgress(); rvSaveBreak();
    rvPaintCur();
    const it0 = RV.items[0];
    toast(`${wrapped ? '这页之后的待确认也清了，已绕回全书开头' : '本页待确认都处理完了，已自动接上后面的'}：从 P${it0.page + 1} 继续，全书还剩 ${RV.stats.pending ?? 0} 条`, 4600);
  } catch (e) { } finally { rvFwdBusy = false; }
}
function rvApplyResume() {                       /* 打开校对中心后，滚到上次停下的那一条 */
  const p = RV.resumePage;
  RV.resumePage = null;
  if (p === null || p === undefined) return;
  const i = RV.items.findIndex(it => it.page === p);
  if (i < 0) return;
  RV.cur = i;
  rvPaintCur();
  const el = $('#rvList').querySelector('.rv-item.cur');
  if (el) $('#rvList').scrollTop = Math.max(0, el.offsetTop - 60);
}
function rvRender() {
  const f = state.files.find(x => x.id === state.current) || {};
  $('#rvFile').textContent = f.name || '—';
  const st = RV.stats;
  $('#rvCntPend').textContent = st.pending ?? 0;
  $('#rvCntOk').textContent = st.verified ?? 0;
  $('#rvCntAll').textContent = st.low ?? 0;
  $('#rvStat').textContent = `待确认 ${st.pending ?? 0} · 已检查 ${st.verified ?? 0} · 全书 ${st.pages ?? 0} 页`;
  const list = $('#rvList');
  list.innerHTML = RV.items.map((it, i) => {
    const k = rvKey(it), sel = RV.sel.has(k), edit = RV.editing === k;
    const score = it.score < 0.6 ? ' vlow' : '';
    return `<div class="rv-item${it.verified ? ' ok' : ''}${sel ? ' sel' : ''}${i === RV.cur ? ' cur' : ''}${it.noise ? ' noiseitem' : ''}" data-k="${esc(k)}" data-i="${i}" data-page="${it.page}" data-bid="${esc(it.bid)}" data-key="${esc(it.uid)}">
      <label class="rv-chk" title="勾选后可与其他块合并"><input type="checkbox" ${sel ? 'checked' : ''}></label>
      <div class="rv-main">
        <div class="rv-meta"><span class="rv-p">P${it.page + 1}</span><span class="rv-label">${esc(it.label)}</span>
          <span class="rv-score${score}">${(it.score || 0).toFixed(2)}</span>
          ${it.verified ? '<span class="rv-oktag">已检查</span>' : ''}
          ${it.noise ? '<span class="rv-noisetag">噪声</span>' : ''}</div>
        <div class="rv-text" ${edit ? 'hidden' : ''}>${esc(it.text)}</div>
        <div class="rv-edit" ${edit ? '' : 'hidden'}>
          <textarea class="rv-ta" spellcheck="false">${esc(it.text)}</textarea>
          <div class="rv-ebtns"><button data-act="save">保存修改</button><button data-act="cancel">取消</button></div>
        </div>
        <div class="rv-acts">
          <button data-act="goto" title="跳到这一块：关掉校对中心，在主视图滚到这一块并用蓝框标出 10 秒">定位</button>
          <button data-act="ok">${it.verified ? '✓ 已检查' : '检查'}</button>
          <button data-act="edit">改文字</button>
          <button data-act="star" class="rv-star${it.starred ? ' on' : ''}">${it.starred ? '★ 已星标' : '☆ 星标'}</button>
          <button data-act="noise">${it.noise ? '取消噪声' : '标为噪声'}</button>
          ${it.merged > 1 ? `<button data-act="unmerge">拆回 ${it.merged} 块</button>` : ''}
          <button data-act="pageonly" title="只翻到这一页开头（会关闭校对中心）">只看整页</button>
        </div>
      </div>
    </div>`;
  }).join('');
  if (!list.innerHTML) {
    const _st = RV.stats || {};
    const _pend = _st.pending ?? 0, _all = _st.low ?? 0, _ver = _st.verified ?? 0, _nz = _st.noise ?? 0;
    if (RV.page !== '') {          /* 只筛了某一页：这一页清了，但全书还有别处没确认 */
      list.innerHTML = `<div class="rv-empty">第 ${(+RV.page) + 1} 页的待确认都处理完了${_pend ? `，全书还有 <b>${_pend}</b> 条待确认` : ''}<br>
        <button class="mini-btn primary" data-act="clearflt">看全书待确认${_pend ? `（还剩 ${_pend} 条）` : ''}</button>
        ${_all ? `<button class="mini-btn" data-act="seeall">看全部存疑（${_all} 条）</button>` : ''}</div>`;
    } else if (RV.q) {
      list.innerHTML = `<div class="rv-empty">当前筛选：含「${esc(RV.q)}」，这个条件下没有内容<br>
        <button class="mini-btn primary" data-act="clearflt">清空筛选，看全部${RV.filter === 'pending' ? '待确认' : ''}条目</button></div>`;
    } else if (_all) {             /* 全书阈值内的存疑都处理完了：把账说清楚，别让人以为卡住了 */
      list.innerHTML = `<div class="rv-empty">存疑阈值 ${LOW_CONF.toFixed(2)} 下的内容都处理完了 🎉<br>
        <span class="rv-dim">共 ${_all} 条：已检查 ${_ver} 条${_nz ? ` · 标为噪声 ${_nz} 条` : ''}</span><br>
        ${_nz ? `<span class="rv-dim">噪声块导出时会被剔除，误标的可在「全部存疑」里取消</span>` : ''}</div>`;
    } else {
      list.innerHTML = `<div class="rv-empty">这份文档没有被标为存疑的内容了 🎉</div>`;
    }
  }
  const scopeTxt = RV.page !== '' ? `只看第 ${(+RV.page) + 1} 页` : (RV.q ? `含「${RV.q}」` : '按页序');
  $('#rvFoot').textContent = `已加载 ${RV.items.length} / ${RV.total} 条（${scopeTxt}）`;
  /* 「取消本页可信」只在能看到已确认项的视图里出现，待确认视图里没有可撤的项 */
  const nokBtn = $('#rvNoOkPage');
  if (nokBtn) nokBtn.style.display = RV.filter === 'pending' ? 'none' : '';
  const cf = list.querySelector('[data-act="clearflt"]');
  if (cf) cf.onclick = () => {
    RV.q = ''; RV.page = ''; RV.resumePage = null; RV.offset = 0;
    $('#rvSearch').value = ''; $('#rvPage').value = '';
    rvLoad(false);
  };
  const sa = list.querySelector('[data-act="seeall"]');
  if (sa) sa.onclick = () => {
    RV.q = ''; RV.page = ''; RV.resumePage = null; RV.offset = 0; RV.cur = 0;
    $('#rvSearch').value = ''; $('#rvPage').value = '';
    $$('.rv-tab').forEach(x => x.classList.toggle('on', x.dataset.f === 'all'));
    RV.filter = 'all';
    rvLoad(false);
  };
  $('#rvMore').style.display = RV.items.length >= RV.total ? 'none' : '';
  rvMergeBar();
  if (RV.items.length) rvShowImg(RV.items[Math.min(RV.cur, RV.items.length - 1)]);
  list.querySelectorAll('.rv-item').forEach(el => {
    const it = RV.items.find(x => rvKey(x) === el.dataset.k);
    el.onclick = e => {
      if (e.target.closest('button') || e.target.closest('input') || e.target.closest('textarea')) return;
      RV.cur = +el.dataset.i; rvPaintCur(); rvSaveBreak();
    };
    const chk = el.querySelector('.rv-chk input');
    if (chk) chk.onchange = () => {
      if (chk.checked) RV.sel.add(el.dataset.k); else RV.sel.delete(el.dataset.k);
      el.classList.toggle('sel', chk.checked);
      rvMergeBar();
    };
    el.querySelectorAll('button[data-act]').forEach(btn => {
      btn.onclick = async ev => {
        ev.stopPropagation();
        const act = btn.dataset.act;
        if (act === 'goto') {
          rvClose();
          const okLoc = await locateBlockMain(it.page, it.bid, it.text, (it.bbox || []).join(','));
          toast(okLoc
            ? `已定位到 P${it.page + 1} · 块 #${it.bid}（蓝框保留 10 秒）`
            : `已切到 P${it.page + 1}（左边原图已标蓝框）`, 3000);
          return;
        }
        if (act === 'pageonly') {
          rvClose();
          await gotoPage(it.page, true);
          $('#resultScroll').scrollTop = 0;
          return;
        }
        if (act === 'edit') {
          if (lockHi()) return;
          RV.editing = el.dataset.k; RV.cur = +el.dataset.i; return rvRender(), rvFocusEdit();
        }
        if (act === 'cancel') { RV.editing = ''; return rvRender(); }
        if (act === 'noise') {
          if (lockHi()) return;
          try {
            const on = !it.noise;
            await api('/api/noise/' + state.current, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ page: it.page, bid: it.bid, noise: on })
            });
            toast(on ? '已标为噪声，导出时会被剔除（可随时点「取消噪声」恢复）' : '已取消噪声，这条回到待确认清单', on ? 3000 : 2400);
            RV.editing = ''; await loadNoiseKeys(); try { renderChips(); applyBlockFilter(); } catch (e) { } await rvLoad(false); rvSaveBreak();
          } catch (e) { toast('操作失败：' + e.message); }
          return;
        }
        if (act === 'save') {
          if (lockHi()) return;
          return rvActSave(el.querySelector('.rv-ta').value, it);
        }
        if (act === 'ok') {
          await markVerified([it.key], !it.verified, it.page).catch(() => { });
          await rvLoad(false);
          return;
        }
        if (act === 'unmerge') {
          if (lockHi()) return;
          try {
            const d = await api('/api/blocks/unmerge', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: state.current, page: it.page, bid: it.bid })
            });
            toast(`已拆回 ${d.restored} 块`);
            await rvLoad(false);
          } catch (e) { toast('拆回失败：' + e.message, 3200); }
          return;
        }
        if (act === 'retr') {
          if (lockHi()) return;
          btn.disabled = true; btn.textContent = '翻译中…';
          try {
            const d = await api('/api/translate', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ file: state.current, page: it.page, block: it.bid, force: true })
            });
            const zh = (d.zh || '').trim();
            toast(zh ? '已重新翻译：' + zh.slice(0, 40) + (zh.length > 40 ? '…' : '')
                     : '返回空译文，换个引擎再试', 4200);
            await rvLoad(false);
          } catch (e) {
            toast('重新翻译失败：' + e.message, 4200);
            btn.disabled = false; btn.textContent = '重新翻译';
          }
          return;
        }
        if (act === 'star') {
          const on = !it.starred;
          btn.disabled = true;
          try {
            await starAt(state.current, it.page, it.bid, on);
            it.starred = on;
          } catch (e) { toast('星标操作失败：' + e.message, 3600); }
          btn.disabled = false;
          rvRender();
          return;
        }
      };
    });
  });
}
function rvMergeBar() {
  const bar = $('#rvMerge'), n = RV.sel.size;
  bar.hidden = n < 2;
  if (n >= 2) $('#rvMergeInfo').textContent = `已选 ${n} 项`;
}
async function rvMergeDo() {
  const sel = Array.from(RV.sel).map(k => RV.items.find(x => rvKey(x) === k)).filter(Boolean);
  if (sel.length < 2) return;
  const pages = new Set(sel.map(x => x.page));
  if (pages.size > 1) return toast('只能合并同一页里的区块', 3200);
  const txt = $('#rvMergeText').value.trim();
  try {
    const d = await api('/api/blocks/merge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: state.current, page: sel[0].page, bids: sel.map(x => x.bid), text: txt })
    });
    toast(`已合并 ${d.merged} 个区块，想还原可在正文区点该块的「拆回」`, 3200);
    RV.sel.clear(); $('#rvMergeText').value = '';
    await rvLoad(false);
  } catch (e) { toast('合并失败：' + e.message, 3200); }
}

/* ---------- 键盘流校对：j/k 上下，y ～ 记成已检查，e 编辑，Enter 保存跳下一条，n 噪声，g 定位 ---------- */
function rvPaintCur() {
  $$('#rvList .rv-item').forEach(el => el.classList.toggle('cur', +el.dataset.i === RV.cur));
  rvScrollCur();
  const it = RV.items[RV.cur];
  if (it) rvShowImg(it);          /* 键盘 j/k 移动时右侧原图跟着走 */
  try { paintPageRot(it ? it.page : null); } catch (e) { }   /* 「⟳ 旋转」按钮跟着显示这页转了多少度 */
}
/* ---------- 校对中心右侧：原图就地预览 ---------- */
function rvShowImg(it) {
  const box = $('#rvImgBox');
  if (!box) return;
  if (!it) {
    box.innerHTML = '<div class="rv-imgempty">点左侧任意一条，这里直接显示它所在的原图位置，不用退出校对中心</div>';
    $('#rvImgTitle').textContent = '点左侧一条，直接看原图';
    return;
  }
  RV.img = it;
  const pg = (state.result && state.result.pages && state.result.pages[it.page]) || {};
  $('#rvImgTitle').textContent = `P${(it.page || 0) + 1} · ${it.label || '区块'} · ${(it.score || 0).toFixed(2)}`;
  const key = it.page + ':' + (it.bbox || []).join(',');
  if (box.dataset.key === key && box.querySelector('img')) { rvFitImg(); return; }
  box.dataset.key = key;
  box.innerHTML = `<img id="rvImg" alt="未载入原图" src="/api/page/${state.current}/${it.page}">`
    + '<div class="rv-imghl" id="rvImgHl"></div>';
  const img = $('#rvImg');
  img.onload = () => rvFitImg();
  img.onerror = () => { box.innerHTML = '<div class="rv-imgempty">这一页的原图读不出来</div>'; };
  if (img.complete && img.naturalWidth) rvFitImg();
}
function rvFitImg() {
  const img = $('#rvImg'), box = $('#rvImgBox'), hl = $('#rvImgHl'), it = RV.img;
  if (!img || !box || !it || !img.naturalWidth) return;
  const boxW = box.clientWidth, boxH = box.clientHeight;
  if (!boxW || !boxH) return;
  const nW = img.naturalWidth, nH = img.naturalHeight;
  const pg = (state.result && state.result.pages && state.result.pages[it.page]) || {};
  const W = pg.width || nW, H = pg.height || nH;
  const k = nW / W;                              /* bbox 坐标 → 图片像素 */
  let bb = (it.bbox || []).map(Number);
  if (bb.length < 4 || !isFinite(bb[0])) bb = [0, 0, W, H];
  const x1 = bb[0] * k, y1 = bb[1] * k, x2 = bb[2] * k, y2 = bb[3] * k;
  const deg = pageRotGet(it.page);               /* 这页转过多少度，这里跟着转 */
  const swap = (deg % 180) !== 0;                /* 90 / 270：可用的宽高要互换来算 */
  let s, tx, ty;
  if (RV.imgWhole || (x2 - x1) <= 0 || (y2 - y1) <= 0) {
    const fitW = swap ? Math.min(boxW / nH, boxH / nW) : Math.min(boxW / nW, boxH / nH);
    s = fitW;                                    /* 整页铺满 */
    tx = (boxW - nW * s) / 2; ty = (boxH - nH * s) / 2;
  } else {
    const pad = 12;
    const bw = Math.max(6, x2 - x1), bh = Math.max(6, y2 - y1);
    /* 上限 2.4 倍：再放大就糊了；宁可多给一点上下文 */
    s = swap ? Math.min((boxW - pad * 2) / bh, (boxH - pad * 2) / bw, 2.4)
             : Math.min((boxW - pad * 2) / bw, (boxH - pad * 2) / bh, 2.4);
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
    tx = boxW / 2 - cx * s; ty = boxH / 2 - cy * s;
  }
  img.style.width = nW * s + 'px';
  img.style.height = nH * s + 'px';
  /* 旋转统一绕「可视框中心」转：图和框都绕同一点，位置不会错开 */
  img.style.transformOrigin = `${boxW / 2 - tx}px ${boxH / 2 - ty}px`;
  img.style.transform = deg ? `translate(${tx}px,${ty}px) rotate(${deg}deg)` : `translate(${tx}px,${ty}px)`;
  if (hl) {
    hl.style.display = 'block';                  /* CSS 里默认 display:none，之前这里写成 '' 所以红框一直没显出来 */
    hl.style.left = (tx + x1 * s) + 'px';
    hl.style.top = (ty + y1 * s) + 'px';
    hl.style.width = Math.max(2, (x2 - x1) * s) + 'px';
    hl.style.height = Math.max(2, (y2 - y1) * s) + 'px';
    hl.style.opacity = RV.imgWhole ? '1' : '0.3';
    hl.style.transformOrigin = `${boxW / 2 - (tx + x1 * s)}px ${boxH / 2 - (ty + y1 * s)}px`;
    hl.style.transform = deg ? `rotate(${deg}deg)` : '';
  }
}
function rvScrollCur() {
  const el = $('#rvList').querySelector('.rv-item.cur');
  if (el) el.scrollIntoView({ block: 'nearest' });
  rvSaveBreak();
}
function rvFocusEdit() {
  const ta = $('#rvList .rv-item.cur .rv-ta');
  if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
}
function rvMove(d) {
  if (!RV.items.length) return;
  const n = RV.cur + d;
  if (n >= RV.items.length) {
    if (RV.items.length < RV.total) return rvLoad(true).then(() => { RV.cur = n; rvPaintCur(); });
    RV.cur = RV.items.length - 1;
  } else RV.cur = Math.max(0, n);
  rvPaintCur();
}
async function rvActOK() {
  const it = RV.items[RV.cur]; if (!it) return;
  await markVerified([it.key], !it.verified, it.page).catch(() => { });
  RV.editing = ''; RV.sel.delete(rvKey(it));
  await rvLoad(false);
}
async function rvActNoise() {
  const it = RV.items[RV.cur]; if (!it) return;
  try {
    const on = !it.noise;
    await api('/api/noise/' + state.current, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: it.page, bid: it.bid, noise: on })
    });
    toast(on ? '已标为噪声（在「全部存疑」里可点「取消噪声」恢复）' : '已取消噪声', on ? 3000 : 2000);
    RV.editing = ''; await loadNoiseKeys(); try { renderChips(); applyBlockFilter(); } catch (e) { } await rvLoad(false);
  } catch (e) { toast('操作失败：' + e.message); }
}
async function rvActSave(txt, item) {
  const it = item || RV.items[RV.cur]; if (!it) return toast('没有当前条目');
  if (!txt.trim()) return toast('不能保存空内容');
  const wasOk = !!it.verified;
  try {
    const d = await api('/api/correct', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: state.current, page: it.page, block_id: it.bid, content: txt })
    });
    RV.editing = ''; RV.sel.delete(rvKey(it));
    /* 人工改过字＝人已经看过这一处了：顺手记成已检查，不用再点一次「检查」 */
    if (!wasOk) { try { await markVerified([it.key], true, it.page); } catch (e) { } }
    await rvLoad(false);
    if (RV.cur > RV.items.length - 1) RV.cur = Math.max(0, RV.items.length - 1);
    rvPaintCur();
    toast(d.md_synced === false ? '已保存，并记成已检查（整页 Markdown 里定位不到该块）'
        : (wasOk ? '已保存修改' : '已保存，并记成已检查 ✓'), wasOk ? 2200 : 2800);
  } catch (e) { toast('保存失败：' + e.message); }
}
function bindReviewKeys() {
  document.addEventListener('keydown', e => {
    const mask = $('#reviewMask');
    if (!mask || mask.hidden) return;
    const others = ['#modalMask', '#toolsMask', '#galMask', '#starMask', '#confirmMask', '#promptMask'];
    if (others.some(sel => { const el = $(sel); return el && !el.hidden; })) return;
    const t = e.target || {}, tag = (t.tagName || '').toLowerCase();
    const field = tag === 'input' || tag === 'textarea' || t.isContentEditable;
    const it = RV.items[RV.cur];
    if (e.key === 'Escape') {
      if ($('#rvList .rv-item.cur .rv-edit:not([hidden])')) {
        RV.editing = ''; rvRender(); e.preventDefault();
      } else if (!field) rvClose();
      return;
    }
    if (e.key === 'Enter') {
      const cur = $('#rvList .rv-item.cur .rv-edit:not([hidden]) .rv-ta');
      const ta = tag === 'textarea' && t.closest('.rv-edit') ? t : cur;
      if (ta && ta.value !== undefined) { e.preventDefault(); rvActSave(ta.value); }
      return;
    }
    if (field) return;
    switch (e.key) {
      case 'j': case 'J': case 'ArrowDown': e.preventDefault(); rvMove(1); break;
      case 'k': case 'K': case 'ArrowUp': e.preventDefault(); rvMove(-1); break;
      case 'y': case 'Y': e.preventDefault(); rvActOK(); break;
      case 'e': case 'E': e.preventDefault(); if (it) { RV.editing = rvKey(it); rvRender(); rvFocusEdit(); } break;
      case 'n': case 'N': e.preventDefault(); rvActNoise(); break;
      case 'g': case 'G':
        e.preventDefault();
        if (it) { RV.imgWhole = !RV.imgWhole; const b = $('#rvImgWhole'); if (b) { b.textContent = RV.imgWhole ? '局部' : '整页'; b.title = RV.imgWhole ? '切回局部放大' : '看整页位置'; } rvFitImg(); }
        break;
    }
  });
}

function bindReview() {
  $('#btnReview').onclick = rvOpen;
  bindReviewKeys();
  $('#btnCloseReview').onclick = rvClose;
  $('#rvClose').onclick = rvClose;
  $$('.rv-tab').forEach(b => b.onclick = () => {
    $$('.rv-tab').forEach(x => x.classList.toggle('on', x === b));
    RV.filter = b.dataset.f; RV.offset = 0; RV.sel.clear(); rvLoad(false);
  });
  let rvTimer = 0;
  $('#rvSearch').oninput = e => {            /* 输入即搜，400ms 防抖；回车立刻搜 */
    clearTimeout(rvTimer);
    const v = e.target.value.trim();
    rvTimer = setTimeout(() => { RV.q = v; RV.offset = 0; rvLoad(false); }, 400);
  };
  $('#rvSearch').onkeydown = e => {
    if (e.key === 'Enter') {
      clearTimeout(rvTimer);
      RV.q = e.target.value.trim(); RV.offset = 0; rvLoad(false);
    }
  };
  $('#rvPage').onkeydown = e => { if (e.key === 'Enter') $('#rvPageGo').click(); };
  $('#rvPageGo').onclick = () => {
    const v = $('#rvPage').value.trim();
    if (v && !/^\d+$/.test(v)) {           /* 以前填个字母会被当成第 1 页，把清单一键清空 */
      return toast('页码只填数字，比如 6；留空再点一次就是看全部', 3000);
    }
    const n = v ? parseInt(v, 10) : 0;
    const total = (RV.stats.pages || 0);
    if (v && total && n > total) return toast(`全书只有 ${total} 页`, 2600);
    RV.page = v ? String(Math.max(0, n - 1)) : '';
    RV.offset = 0; rvLoad(false);
  };
  $('#rvRefresh').onclick = () => rvLoad(false);
  /* 命中更新的：术语库改过之后，把还没跟上最新术语的已译段落重译（先说明，再选范围） */
  if ($('#rvTermSync')) {
    $('#rvTermSync').onclick = async () => {
      if (!state.current) return toast('先打开一本书再同步术语', 3000);
      try { await trSyncStale(); } catch (e) { toast('同步失败：' + (e.message || e), 6000); }
    };
  }
  const cfSel = $('#rvConf');
  if (cfSel) {
    cfSel.value = LOW_CONF.toFixed(2);
    cfSel.onchange = e => {
      const v = confSet(e.target.value);           /* 红框、页码 chip 立刻跟着变 */
      RV.offset = 0; RV.cur = 0; rvLoad(false);    /* 清单与三个计数按新阈值重算 */
      toast(`存疑阈值改为 ${v.toFixed(2)}`, 2200);
    };
  }
  $('#rvMore').onclick = () => rvLoad(true);
  const iwBtn = $('#rvImgWhole');
  if (iwBtn) iwBtn.onclick = () => {
    RV.imgWhole = !RV.imgWhole;
    iwBtn.textContent = RV.imgWhole ? '局部' : '整页';
    iwBtn.title = RV.imgWhole ? '切回局部放大' : '看整页位置';
    rvFitImg();
  };
  $('#rvMergeDo').onclick = rvMergeDo;
  $('#rvMergeCancel').onclick = () => { RV.sel.clear(); $('#rvMergeText').value = ''; rvRender(); };
  $('#rvOkPage').onclick = async () => {
    const keys = RV.items.filter(x => !x.verified);
    if (!keys.length) return toast('没有需要检查的项');
    const byPage = {};
    keys.forEach(x => { (byPage[x.page] = byPage[x.page] || []).push(x.key); });
    for (const [pg, ks] of Object.entries(byPage)) await markVerified(ks, true, +pg);
    toast(`已把当前列表 ${keys.length} 项记成已检查`);
    await rvLoad(false);
  };
  /* 撤销：把列表里已检查的项整批退回「没检查」，误点「本页全部检查」也能救回来 */
  if ($('#rvNoOkPage')) $('#rvNoOkPage').onclick = async () => {
    const items = RV.items.filter(x => x.verified);
    if (!items.length) return toast('当前列表里没有已检查的项');
    const yes = await askConfirm({
      title: '撤回检查',
      text: `当前列表有 <b>${items.length}</b> 项已记成「已检查」，要全部撤回吗？<br>撤回后这些块会重新出现在待确认清单里。`,
      ok: '撤回这些检查',
    });
    if (!yes) return;
    const byPage = {};
    items.forEach(x => { (byPage[x.page] = byPage[x.page] || []).push(x.key); });
    for (const [pg, ks] of Object.entries(byPage)) await markVerified(ks, false, +pg);
    toast(`已撤回 ${items.length} 项检查`);
    await rvLoad(false);
  };
}

/* ==================== 校对工具：术语库 / 清理 / 噪声 / 留痕 / 表格 ==================== */
const TG = { tab: 'terms', noise: new Set(['header', 'footer', 'number']), hist: [], table: null, tablePage: -1 };

function tgOpen(tab, opts) {
  if (typeof tab !== 'string') { tab = null; opts = null; }
  if (!(opts && opts.noFile) && (!state.current || !state.result)) return toast('先选择一个已解析的文件');
  $('#toolsMask').hidden = false;
  const f = state.files.find(x => x.id === state.current) || {};
  $('#tgFile').textContent = f.name || '—';
  if (tab) TG.tab = tab;
  tgWinRestore();
  tgWinDrag();
  tgShow(TG.tab);
  return true;
}
function tgClose() { $('#toolsMask').hidden = true; }

/* 浮窗通用：可拖动、50%/75%/全屏三档，位置与档位分别记在 localStorage */
const WINCFG = {
  tg:   { key: 'tgwin',   mask: '#toolsMask',  sel: '.tools-modal' },
  rv:   { key: 'rvwin',   mask: '#reviewMask', sel: '.review-modal' },
  star: { key: 'starwin', mask: '#starMask',   sel: '.starw-modal' },
  term: { key: 'termwin', mask: '#termMask',   sel: '.termw-modal' },
  kw:   { key: 'kwwin',   mask: '#kwMask',     sel: '.kw-modal' },
  gal:  { key: 'galwin',  mask: '#galMask',    sel: '.gal-modal' },
};
function winEl(cfg) { return document.querySelector(cfg.mask + ' ' + cfg.sel); }
function winSave(cfg) {
  const m = winEl(cfg); if (!m) return;
  const w = parseFloat(m.style.width), h = parseFloat(m.style.height);
  try {
    localStorage.setItem(cfg.key, JSON.stringify({
      size: m.dataset.size || 'mid',
      x: parseInt(m.style.left, 10) || 0,
      y: parseInt(m.style.top, 10) || 0,
      w: isFinite(w) && w > 0 ? Math.round(w) : 0,   /* 手动拖出来的尺寸；0 表示用档位默认尺寸 */
      h: isFinite(h) && h > 0 ? Math.round(h) : 0,
    }));
  } catch (e) { /* 忽略 */ }
}
function winClamp(cfg) {
  const m = winEl(cfg); if (!m) return;
  const maxx = Math.max(6, innerWidth - m.offsetWidth - 6);
  const maxy = Math.max(6, innerHeight - m.offsetHeight - 6);
  let x = parseInt(m.style.left, 10);
  let y = parseInt(m.style.top, 10);
  if (isNaN(x)) x = Math.max(6, (innerWidth - m.offsetWidth) / 2);
  if (isNaN(y)) y = Math.max(6, (innerHeight - m.offsetHeight) / 2);
  m.style.left = Math.min(Math.max(6, x), maxx) + 'px';
  m.style.top = Math.min(Math.max(6, y), maxy) + 'px';
}
function winSize(cfg, size) {
  const m = winEl(cfg); if (!m) return;
  const placed = !!m.style.left;
  const r = m.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  m.dataset.size = size || 'mid';
  m.style.width = ''; m.style.height = '';      /* 换档就回到档位默认尺寸，手动拖过的尺寸作废 */
  if (placed) {
    // 换档时以原中心为锚点缩放，面板不会突然跑到左上角
    const nr = m.getBoundingClientRect();
    m.style.left = Math.round(cx - nr.width / 2) + 'px';
    m.style.top = Math.round(cy - nr.height / 2) + 'px';
  }
  winClamp(cfg);
  // 档位切换后浏览器可能还在重排，收尾再 clamp 一次，防止跑出视口
  setTimeout(() => winClamp(cfg), 120);
  winSave(cfg);
  const el = winEl(cfg);
  el.querySelectorAll('.sz-btn, .tg-sz').forEach(b => b.classList.toggle('on', b.dataset.sz === el.dataset.size));
}
function winRestore(cfg) {
  const m = winEl(cfg); if (!m) return;
  let st = {};
  try { st = JSON.parse(localStorage.getItem(cfg.key) || '{}') || {}; } catch (e) { st = {}; }
  if (typeof st.x === 'number' && typeof st.y === 'number' && (st.x || st.y)) {
    m.style.left = st.x + 'px';
    m.style.top = st.y + 'px';
  }
  winSize(cfg, st.size || 'mid');
  /* 上次是手动拖出来的尺寸，就照原样恢复（换过档位的话 winSize 已经把它清掉了） */
  if (st.w > 0 && st.h > 0) {
    m.style.width = Math.min(st.w, innerWidth - 20) + 'px';
    m.style.height = Math.min(st.h, innerHeight - 20) + 'px';
    winClamp(cfg);
  }
}
function winDrag(cfg) {
  const m = winEl(cfg); if (!m) return;
  const head = m.querySelector('.tg-drag');
  if (head && head.dataset.drag !== '1') {
    head.dataset.drag = '1';
    head.addEventListener('mousedown', e => {
      if (e.button !== 0 || e.target.closest('button')) return;
      const r = m.getBoundingClientRect();
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      const mv = ev => {
        const maxx = Math.max(6, innerWidth - m.offsetWidth - 6);
        const maxy = Math.max(6, innerHeight - m.offsetHeight - 6);
        m.style.left = Math.min(Math.max(6, ev.clientX - dx), maxx) + 'px';
        m.style.top = Math.min(Math.max(6, ev.clientY - dy), maxy) + 'px';
      };
      const up = () => {
        document.removeEventListener('mousemove', mv);
        document.removeEventListener('mouseup', up);
        document.body.style.userSelect = '';
        winSave(cfg);
      };
      document.addEventListener('mousemove', mv);
      document.addEventListener('mouseup', up);
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });
    // 双击标题栏：50% 与全屏之间切换
    head.addEventListener('dblclick', e => {
      if (e.target.closest('button')) return;
      winSize(cfg, m.dataset.size === 'half' ? 'full' : 'half');
    });
  }
  m.querySelectorAll('.sz-btn').forEach(b => {
    if (b.dataset.bind === '1') return;
    b.dataset.bind = '1';
    b.onclick = () => winSize(cfg, b.dataset.sz);
  });
  winResize(cfg);
  // 极窄屏（面板比视口还大）时自动落到全屏档，避免横向溢出
  if (!m.dataset.sizeFixed && innerWidth < 560) {
    m.dataset.sizeFixed = '1';
    if (innerWidth < 560) winSize(cfg, 'full');
  }
}
/* 右下角抓手：自由拖动改宽高（比 50%/75%/全屏 三档更细），双击回到当前档位默认尺寸 */
function winResize(cfg) {
  const m = winEl(cfg); if (!m) return;
  if (m.dataset.mzresize === '1') return;
  m.dataset.mzresize = '1';
  const g = document.createElement('div');
  g.className = 'mz-grip';
  g.title = '拖我：自由调整窗口大小（双击恢复该档默认尺寸）';
  m.appendChild(g);
  let on = false, sx = 0, sy = 0, sw = 0, sh = 0;
  g.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const r = m.getBoundingClientRect();
    if (!m.style.width) { m.style.width = Math.round(r.width) + 'px'; m.style.height = Math.round(r.height) + 'px'; }
    sx = e.clientX; sy = e.clientY; sw = r.width; sh = r.height; on = true;
    try { g.setPointerCapture(e.pointerId); } catch (_) { }
    document.body.style.userSelect = 'none';
  });
  g.addEventListener('pointermove', e => {
    if (!on) return;
    const w = Math.max(560, Math.min(innerWidth - 16, sw + (e.clientX - sx)));
    const h = Math.max(320, Math.min(innerHeight - 16, sh + (e.clientY - sy)));
    m.style.width = Math.round(w) + 'px';
    m.style.height = Math.round(h) + 'px';
  });
  const stop = () => {
    if (!on) return;
    on = false;
    document.body.style.userSelect = '';
    try { winClamp(cfg); } catch (_) { }
    winSave(cfg);
  };
  g.addEventListener('pointerup', stop);
  g.addEventListener('pointercancel', stop);
  g.addEventListener('dblclick', e => {
    e.stopPropagation();
    m.style.width = ''; m.style.height = '';
    try { winClamp(cfg); } catch (_) { }
    winSave(cfg);
  });
}
function winOpen(key) {
  const cfg = WINCFG[key]; if (!cfg) return;
  winRestore(cfg);
  winDrag(cfg);
}
/* 兼容旧调用（校对工具那套） */
function tgWinEl() { return winEl(WINCFG.tg); }
function tgWinSave() { winSave(WINCFG.tg); }
function tgWinClamp() { winClamp(WINCFG.tg); }
function tgWinSize(size) { winSize(WINCFG.tg, size); }
function tgWinRestore() { winRestore(WINCFG.tg); }
function tgWinDrag() { winDrag(WINCFG.tg); }
window.addEventListener('resize', () => {
  Object.keys(WINCFG).forEach(k => {
    const cfg = WINCFG[k], mk = document.querySelector(cfg.mask);
    if (mk && !mk.hidden) winClamp(cfg);
  });
});
function tgShow(tab) {
  TG.tab = tab;
  $$('.tg-tab').forEach(b => b.classList.toggle('on', b.dataset.t === tab));
  $$('.tg-pane').forEach(p => { p.hidden = p.dataset.p !== tab; });
  if (tab === 'terms') { tgLoadTerms(); tgBiSyncUI(); }
  else if (tab === 'noise') tgLoadNoise();
  else if (tab === 'hist') tgLoadHist();
  else if (tab === 'table') tgLoadTableList();
  else if (tab === 'xl') tgLoadXl();
}

/* ---- 术语库里的「译文附英文原名」：设置立即保存；勾选/取消后弹窗问是否同步当前文档已译内容 ----
   同步只改「（英文）」格式本身，不重新调翻译引擎、不花在线额度。 */
function tgBiSyncUI() {
  const cb = $('#tgBilingual');
  if (!cb || cb.disabled) return;
  cb.checked = !!(state.settings && state.settings.translate_bilingual);
}

async function tgBiToggle(want) {
  const cb = $('#tgBilingual'), tip = $('#tgBiTip');
  const prev = !!(state.settings && state.settings.translate_bilingual);
  if (want === prev) return;
  const fid = state.current || '';
  if (cb) { cb.disabled = true; cb.checked = want; }
  if (tip) tip.textContent = '正在保存设置…';
  let r = null;
  try {
    r = await api('/api/translate/bilingual', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bilingual: want, file: fid, apply_file: false })
    });
  } catch (e) {
    if (cb) cb.checked = prev;
    toast('保存失败：' + (e.message || ''), 4000);
  }
  if (!r || !r.ok) {
    if (tip) tip.textContent = '保存失败，已恢复原状态';
    if (cb) cb.disabled = false;
    return;
  }
  if (r.settings) state.settings = r.settings; else state.settings.translate_bilingual = want;
  const label = want ? '已开启「译文附英文原名」' : '已关闭「译文附英文原名」';
  const tipDef = '勾选或取消后设置立即生效；可选择是否同步更新当前文档所有已翻译内容（只改格式，不重翻）';
  const n = (r.translated | 0);
  if (cb) cb.disabled = false;
  if (tip) tip.textContent = tipDef;

  if (!fid || !n) {
    toast(label + '（当前文档暂无已译内容，之后的翻译生效）', 3600);
    return;
  }
  const bookName = ((state.files || []).find(x => x.id === fid) || {}).name || fid;
  const pick = await askChoose({
    title: label + ' · 要同步旧译文吗？',
    text: '设置已保存。当前文档《' + esc(String(bookName).replace(/\.pdf$/i, '')) + '》已有 <b>' + n + '</b> 处翻译。'
      + '<br>选「同步更新」会把这些已译内容里的术语/专名统一' + (want ? '补上' : '去掉') + '英文原名——直接改现有译文格式，'
      + '<b>不重新调用引擎、不花在线额度</b>，也不影响已核实的标记。'
      + '<br>选「暂不同步」则只改设置，现有旧译文保持原样，以后新翻的按新设置来。',
    choices: [
      { key: 'file', label: '同步更新当前文档（' + n + ' 处）', cls: 'primary', title: '立即把当前文档所有已译内容更新为当前格式' },
      { key: 'keep', label: '暂不同步（只改设置）', cls: '', title: '保留现有已译内容原样，只对以后的新翻译生效' },
    ]
  });
  if (pick !== 'file') {
    toast(label + '：本次未同步旧译文，只对新翻译生效', 4000);
    return;
  }

  if (cb) cb.disabled = true;
  if (tip) tip.textContent = '正在同步更新当前文档已译内容（只改格式，不重翻）…';
  try {
    const d = await api('/api/translate/bilingual', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bilingual: want, file: fid, apply_file: true })
    });
    await trSyncRefresh();
    toast('已同步更新当前文档 ' + ((d && d.updated) | 0) + ' 处译文（未重新调用翻译）', 4200);
  } catch (e) {
    toast('同步失败：' + (e.message || '') + '（设置本身已保存）', 5000);
  } finally {
    if (cb) cb.disabled = false;
    if (tip) tip.textContent = tipDef;
  }
}
(function bindTgBi() {
  const cb = $('#tgBilingual');
  if (cb) cb.addEventListener('change', function () { tgBiToggle(!!cb.checked); });
})();

/* -------- 跨页续接：阈值 + 一键接上强证据 -------- */
async function tgLoadXl() {
  const box = $('#tgXlResult');
  if (!state.current || !state.result) { if (box) box.innerHTML = '<div class="tg-dim">先载入一本书再来看这里。</div>'; return; }
  const off = !XL_CHIP_SHOW;      /* 主页面没有「跨页待定」按钮＝不启用跨页校对（提示条、一键接上一起停） */
  ['tgXlConf', 'tgXlRefresh', 'tgXlAuto'].forEach(id => { const b = $('#' + id); if (b) b.disabled = off; });
  const inp = $('#tgXlConf');
  if (inp) inp.value = XL_CONF.toFixed(2);
  const tip = $('#tgXlConfTip');
  if (tip) tip.textContent = off
    ? '跨页校对已停用：勾上下面这一项才能用'
    : `阈值 ${XL_CONF.toFixed(2)} ＝ 证据达到 ${xlLevel(XL_CONF)} 分（满分 8）才算「够强」`;
  if ($('#tgXlChipShow')) $('#tgXlChipShow').checked = XL_CHIP_SHOW;
  if ($('#tgXlChipTip')) $('#tgXlChipTip').textContent = XL_CHIP_SHOW
    ? '主页面标签行里保留「跨页待定」按钮，随时能看到还有几处要定'
    : '已隐藏：主页面不再出现「跨页待定」按钮，页面提示条、一键接上、跨页修正一并停用（勾上就恢复）';
  if (off) {
    if (box) box.innerHTML = '<div class="tg-dim">跨页校对已停用：主页面没有「跨页待定」按钮，识别结果里也不出「接上／不是一段」提示条。勾上上面这一项就恢复（已接好的不受影响）。</div>';
    return;
  }
  if (box) box.innerHTML = '<div class="tg-loading">统计中…</div>';
  try {
    const d = await api('/api/crosslinks/' + encodeURIComponent(state.current) + '/pending?conf=' + XL_CONF.toFixed(2));
    const need = d.count || 0, auto = d.auto || 0, total = d.total || 0, weak = d.weak || 0;
    const per = {};
    (d.items || []).forEach(x => { per[x.score] = (per[x.score] || 0) + 1; });
    const hist = Object.keys(per).sort((a, b) => a - b).map(k => `${k}分 ${per[k]}处`).join(' · ');
    if (box) box.innerHTML =
      `<div class="tg-sum">全书 ${total} 处跨页断点：证据 ≥ ${XL_CONF.toFixed(2)} 的 <b>${auto}</b> 处（可自动接上，不必你看）· 低于阈值的 <b>${need}</b> 处（要逐处确认）</div>`
      + `<div class="tg-dim">待确认里按分数分布：${hist || '—'}（每中一个信号 +2 分，满分 8）</div>`;
    const btn = $('#tgXlAuto');
    if (btn) {
      btn.disabled = auto === 0;
      btn.textContent = auto ? `接上这 ${auto} 处` : '没有可接的';
      btn.title = auto ? `把证据 ≥ ${XL_CONF.toFixed(2)} 的 ${auto} 处直接当成同一段（可撤回）` : '当前阈值下没有够强的跨页';
    }
  } catch (e) {
    if (box) box.innerHTML = '<div class="tg-dim">统计失败：' + esc(e.message) + '</div>';
  }
}
async function tgXlAutoDo() {
  if (!state.current) return toast('先载入一本书');
  const d0 = await api('/api/crosslinks/' + encodeURIComponent(state.current) + '/pending?conf=' + XL_CONF.toFixed(2));
  const auto = d0.auto || 0;
  if (!auto) return toast('当前阈值下没有够强的跨页可接', 2600);
  const yes = await askConfirm({
    title: '自动接上跨页',
    text: `证据 ≥ <b>${XL_CONF.toFixed(2)}</b> 的 <b>${auto}</b> 处跨页，会被直接当成「同一段」（翻译连起来读、导出不断开）。<br>低于阈值的那 <b>${d0.count || 0}</b> 处仍留在「跨页待定」里等你确认。<br>接错了可在「撤回」里一步还原。`,
    ok: `接上这 ${auto} 处`,
  });
  if (!yes) return;
  try {
    const d = await api('/api/crosslinks/' + encodeURIComponent(state.current) + '/auto', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conf: XL_CONF })
    });
    toast(`已自动接上 ${d.added} 处跨页（阈值 ${XL_CONF.toFixed(2)}），可在「撤回」里还原`, 4200);
    await tgLoadXl();
    xlLoadPending(true);
    try { await loadResult(true); } catch (e) { }
  } catch (e) { toast('自动接上失败：' + e.message, 4000); }
}

/* -------- 术语 / 人名库 -------- */
async function tgLoadTerms() {
  try {
    const d = await api('/api/terms');
    $('#tgTerms').value = (d.names || []).join('\n');
  } catch (e) { toast('读取词库失败：' + e.message); }
}
function tgTermList() {
  return $('#tgTerms').value.split(/[\r\n,、;；，]+/).map(s => s.trim()).filter(Boolean);
}
async function tgTermsSave(silent) {
  const raw = tgTermList();
  const names = Array.from(new Set(raw));          /* 去重，保持输入顺序 */
  const d = await api('/api/terms', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ names })
  });
  if (!silent) {
    $('#tgTerms').value = names.join('\n');        /* 整理成「一行一个」，方便继续编辑分类 */
    const dup = raw.length - names.length;
    toast(`词库已保存 ${d.names} 个词` + (dup > 0 ? `（合并了 ${dup} 个重复）` : ''));
  }
  return names;
}
async function tgTermsScan() {
  const names = await tgTermsSave(true);
  if (!names.length) return toast('词库是空的，先填几个词再扫描');
  $('#tgTermsResult').innerHTML = '<div class="tg-loading">扫描中…（全书文本量较大时需要几秒）</div>';
  try {
    const d = await api('/api/terms/scan/' + state.current, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names })
    });
    const its = d.items || [];
    const miss = its.filter(x => x.missing).length;
    const risk = its.filter(x => (x.variants || []).length).length;
    const altWords = its.filter(x => (x.echo || []).some(e => !e.same)).length;
    $('#tgTermsResult').innerHTML =
      `<div class="tg-sum">共 ${its.length} 个词 · ${d.chars} 字 · 未出现 ${miss} 个 · 命中异体写法 ${altWords} 个 · 疑似截断 ${risk} 个</div>` +
      `<table class="tg-tb"><thead><tr><th>术语</th><th>出现</th><th>实际命中的写法（蓝色＝简繁 / 空格连字符差异，点击进校对中心搜索）</th><th>疑似截断</th></tr></thead><tbody>` +
      its.map(x => `<tr class="${x.missing ? 'miss' : ''}">
        <td class="tg-w">${esc(x.term)}</td>
        <td class="tg-c">${x.count}</td>
        <td>${(x.echo || []).map(v => `<a class="tg-var${v.same ? '' : ' alt'}" data-q="${esc(v.text)}">${esc(v.text)} ×${v.count}</a>`).join(' ') || '<span class="tg-dim">—</span>'}</td>
        <td>${(x.variants || []).map(v => `<a class="tg-var" data-q="${esc(v.text)}">${esc(v.text)} ×${v.count}</a>`).join(' ') || '<span class="tg-dim">—</span>'}</td>
      </tr>`).join('') + '</tbody></table>';
    $$('#tgTermsResult .tg-var').forEach(a => a.onclick = () => rvOpenQ(a.dataset.q));
  } catch (e) {
    $('#tgTermsResult').innerHTML = `<div class="tg-loading">扫描失败：${esc(e.message)}</div>`;
  }
}
function rvOpenQ(q) {
  tgClose();
  rvOpen();
  RV.explicit = q;                 /* 本次的搜索词是显式指定的，别被断点恢复覆盖 */
  RV.filter = 'all'; RV.q = q; RV.page = ''; $('#rvPage').value = '';
  $('#rvSearch').value = q;
  $$('.rv-tab').forEach(b => b.classList.toggle('on', b.dataset.f === 'all'));
  /* 不用在这里再读一遍：rvOpen 里的 rvResume 读完断点后会统一触发加载，此时 RV.q 已是新词 */
}

/* -------- 批量清理 -------- */
function tgCleanOps() {
  const ops = [];
  if ($('#tgOpSpaces').checked) ops.push('spaces');
  if ($('#tgOpPunct').checked) ops.push('punct');
  if ($('#tgOpTrail').checked) ops.push('trail');
  return ops;
}
async function tgClean(preview) {
  if (lockHi()) return;
  const ops = tgCleanOps();
  if (!ops.length) return toast('至少勾一项清理规则');
  const scope = $('#tgCleanScope').value;
  const page = scope === 'page' ? state.page : 'all';
  const box = $('#tgCleanResult');
  box.innerHTML = '<div class="tg-loading">处理中…</div>';
  try {
    const d = await api('/api/cleanup/' + state.current, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops, apply: !preview, page })
    });
    if (preview) {
      $('#tgCleanResult').innerHTML =
        `<div class="tg-sum">预览：${d.pages} 页有改动 · ${d.blocks} 个文字块会变</div>` +
        (d.samples || []).map(s => `<div class="tg-diff"><div class="tg-p">P${s.page + 1}</div>
          <div class="tg-b">${esc(s.before)}</div><div class="tg-a">${esc(s.after)}</div></div>`).join('') ||
        '<div class="tg-dim">没有需要清理的内容</div>';
    } else {
      box.innerHTML = `<div class="tg-sum">已清理 ${d.pages} 页 / ${d.blocks} 处，可在「改动留痕」里一键撤销</div>`;
      toast(`清理完成：${d.pages} 页 / ${d.blocks} 处`);
      await reloadCurrent();
    }
  } catch (e) { box.innerHTML = `<div class="tg-loading">失败：${esc(e.message)}</div>`; }
}

/* -------- 整页合段：把明显属于一块的相邻块并起来 -------- */
async function tgMerge(preview) {
  if (lockHi()) return;
  const box = $('#tgMergeResult');
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  const gap = parseFloat($('#tgMergeGap').value) || 1.2;
  const tol = parseFloat($('#tgMergeTol').value) || 0.25;
  const keepPar = $('#tgMergePar').checked;
  box.innerHTML = '<div class="tg-loading">处理中…</div>';
  try {
    const d = await api('/api/page/automerge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: state.current, page: state.page, preview: !!preview,
        gap, tol, keep_par: keepPar })
    });
    if (!d.groups || !d.groups.length) {
      box.innerHTML = `<div class="tg-sum">第 ${state.page + 1} 页：${d.before} 块，没有可以并的（已经是整块，或中间有标题／图片／字号变化）</div>`;
      if (!preview) toast('这页没有可并的块');
      return;
    }
    const nG = d.groups.length;
    const head = preview
      ? `预览 · 第 ${state.page + 1} 页：${d.before} 块 → ${d.after} 块（并 ${nG} 处）`
      : `已合段 · 第 ${state.page + 1} 页：${d.before} 块 → ${d.after} 块（并 ${nG} 处）`;
    box.innerHTML = `<div class="tg-sum">${head}</div>` + d.groups.map(g =>
      `<div class="tg-diff"><div class="tg-p">并 ${g.ids.length} 块 → 1 块</div>
        <div class="tg-a">${esc(g.text)}…</div></div>`).join('');
    if (!preview) {
      toast(`合段完成：${d.before} → ${d.after} 块`);
      await reloadCurrent();
    }
  } catch (e) { box.innerHTML = `<div class="tg-loading">失败：${esc(e.message)}</div>`; }
}

/* -------- 噪声块治理 -------- */
async function tgLoadNoise() {
  try {
    tgSyncScopeTip();
    const d = await api('/api/noise/' + state.current);
    if (!TG.noise.size) d.labels.slice(0, 3).forEach(lb => TG.noise.add(lb));
    $('#tgNoiseOpts').innerHTML = d.labels.map(lb =>
      `<label class="tg-lb"><input type="checkbox" data-lb="${lb}" ${TG.noise.has(lb) ? 'checked' : ''}>
        ${lb} <b>${d.totals[lb] || 0}</b></label>`).join('');
    $$('#tgNoiseOpts input').forEach(inp => inp.onchange = () => {
      if (inp.checked) TG.noise.add(inp.dataset.lb); else TG.noise.delete(inp.dataset.lb);
    });
    const rows = d.pages.filter(p => p.marked).slice(0, 20);
    $('#tgNoiseResult').innerHTML =
      `<div class="tg-sum">已标为噪声：${d.marked} 个块（导出 Markdown / Word 时自动剔除）</div>` +
      (rows.length ? `<div class="tg-noise-list">` + rows.map(p =>
        `<div class="tg-noise-p"><b>P${p.page + 1}</b> 标记 ${p.marked} / ${p.blocks} 块</div>`).join('') + '</div>'
        : '<div class="tg-dim">还没有标记噪声块。勾选下面的类别后点「按类别标为噪声」可批量处理页眉页脚与页码。</div>');
  } catch (e) { toast('读取噪声信息失败：' + e.message); }
}
/* 统一「作用范围」：全书 = -1，仅当前页 = state.page。
   所有批量噪声操作都先按这个范围问后端要一份「会改多少块」的预演，
   用户确认后才真正落盘 —— 避免「点一下动了 190 块却不知道波及几页」。 */
function tgScopePage() {
  const el = $('#tgNoiseScope');
  return (el && el.value === 'page') ? state.page : -1;
}
function tgScopeLabel(scope, page) {
  const total = (state.result && state.result.pages) ? state.result.pages.length : 0;
  return (scope === 'page') ? `仅当前页（第 ${(page | 0) + 1} 页）` : `全书（${total} 页）`;
}
function tgSyncScopeTip() {
  const el = $('#tgNoiseScope');
  if (!el) return;
  const pg = state.page | 0;
  if (el.options[1]) el.options[1].textContent = `仅当前页（第 ${pg + 1} 页）`;
}
async function tgNoiseBulk(on) {
  if (lockHi()) return;
  const labels = Array.from(TG.noise);
  if (!labels.length) return toast('先勾选要处理的类别');
  const page = tgScopePage();
  try {
    const pre = await api('/api/noise/' + state.current + '/bulk', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels, noise: on, page, preview: true })
    });
    if (!pre.changed) {
      return toast(`${tgScopeLabel(pre.scope, pre.page)}、类别 ${labels.join('/')}：没有可${on ? '标记' : '取消'}的块`, 3600);
    }
    const yes = await askConfirm({
      title: on ? '按类别标为噪声' : '按类别取消噪声',
      text: `作用范围：<b>${tgScopeLabel(pre.scope, pre.page)}</b><br>类别：<b>${labels.join(' / ')}</b><br>将影响 <b>${pre.changed}</b> 个块，分布在 <b>${pre.pages_hit}</b> 页。<br>可在「撤回」里整批还原。`,
      ok: on ? '标记' : '取消噪声', danger: on
    });
    if (!yes) return;
    const d = await api('/api/noise/' + state.current + '/bulk', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels, noise: on, page })
    });
    toast(`${on ? '已标记' : '已取消'} ${d.changed} 个块 · ${tgScopeLabel(d.scope, d.page)}（当前噪声 ${d.marked}）`, 3800);
    await tgLoadNoise();
    await reloadCurrent();
  } catch (e) { toast('批量处理失败：' + e.message); }
}
/* 按几何区域处理页眉 / 页脚：which = head | foot | both；on=false 表示撤回 */
async function tgNoiseZone(which, on) {
  if (lockHi()) return;
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  const hp = Math.max(0, Math.min(40, parseFloat($('#tgHeadPct').value) || 0));
  const fp = Math.max(0, Math.min(40, parseFloat($('#tgFootPct').value) || 0));
  const head = which === 'foot' ? 0 : hp;
  const foot = which === 'head' ? 0 : fp;
  if (!head && !foot) return toast('先把页眉或页脚的百分比填大于 0');
  const page = tgScopePage();
  const band = [head ? `页眉 ${head}%` : '', foot ? `页脚 ${foot}%` : ''].filter(Boolean).join(' + ');
  try {
    const pre = await api('/api/noise/' + state.current + '/zone', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ head, foot, noise: on, page, preview: true })
    });
    if (!pre.changed) {
      return toast(`${tgScopeLabel(pre.scope, pre.page)}里没有落在 ${band} 区域的块`, 3600);
    }
    const yes = await askConfirm({
      title: on ? '按区域标为噪声' : '按区域取消噪声',
      text: `作用范围：<b>${tgScopeLabel(pre.scope, pre.page)}</b><br>区域：<b>${band}</b><br>将影响 <b>${pre.changed}</b> 个块，分布在 <b>${pre.pages_hit}</b> 页。<br>可在「撤回」里整批还原。`,
      ok: on ? '标记' : '取消', danger: on
    });
    if (!yes) return;
    const d = await api('/api/noise/' + state.current + '/zone', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ head, foot, noise: on, page })
    });
    toast(`${band}：${on ? '已标记' : '已撤回'} ${d.changed} 个块 · ${tgScopeLabel(d.scope, d.page)}（当前噪声 ${d.marked}）`, 4200);
    await tgLoadNoise();
    await reloadCurrent();
  } catch (e) { toast('按区域处理失败：' + e.message); }
}

/* -------- 改动留痕 -------- */
async function tgLoadHist() {
  try {
    const d = await api('/api/history/' + state.current);
    TG.hist = d.items || [];
    if (!TG.hist.length) {
      $('#tgHistResult').innerHTML = '<div class="tg-dim">还没有改动记录。改文字、编辑表格、批量清理、标噪声都会记在这里。</div>';
      return;
    }
    const KIND = { correct: '改文字', table: '表格', cleanup: '清理', noise: '噪声', reparse: '重识别' };
    $('#tgHistResult').innerHTML = `<div class="tg-sum">共 ${d.total} 条记录（最新在上）</div><div class="tg-hist">` +
      TG.hist.map(x => `<div class="tg-hist-row">
        <div class="tg-hmeta"><span class="tg-hk">${KIND[x.kind] || x.kind}</span>
          <span class="tg-hp">${x.page >= 0 ? 'P' + (x.page + 1) : '全书'}</span>
          <span class="tg-ht">${esc(x.t)}</span>
          <span class="tg-hn">${esc(x.note || '')}</span></div>
        <div class="tg-hbody"><div class="tg-b">${esc((x.before || '').slice(0, 160))}</div>
          <div class="tg-a">${esc((x.after || '').slice(0, 160))}</div></div>
        <button class="mini-btn" data-idx="${x.idx}">撤销</button>
      </div>`).join('') + '</div>';
    $$('#tgHistResult button[data-idx]').forEach(b => b.onclick = () => tgUndo(+b.dataset.idx));
  } catch (e) { toast('读取留痕失败：' + e.message); }
}
async function tgUndo(idx) {
  try {
    const d = await api('/api/history/' + state.current + '/undo', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idx })
    });
    toast(`已撤销（${d.kind}）`);
    await tgLoadHist();
    await reloadCurrent();
  } catch (e) { toast('撤销失败：' + e.message, 4000); }
}

/* -------- 表格可视校对 -------- */
function tgEnumTables(pi) {
  const pg = (state.result.pages || [])[pi];
  const tbs = ((pg && pg.blocks) || []).filter(b => /table/.test(String(b.label || '')));
  $('#tgTablePick').innerHTML = tbs.length
    ? tbs.map(b => `<option value="${esc(b.id)}">${esc(b.label)} · ${esc(b.id)} · ${(b.content || '').length} 字</option>`).join('')
    : '<option value="">该页没有表格块</option>';
  TG.tablePage = pi;
  return tbs;
}
function tgLoadTableList() {
  const pi = state.page;
  $('#tgTablePage').value = pi + 1;
  $('#tgTableWrap').innerHTML = '';
  const tbs = tgEnumTables(pi);
  if (tbs.length) tgTableLoad(tbs[0].id);
}
async function tgTableLoad(bid) {
  const pv = parseInt($('#tgTablePage').value, 10);
  const pi = Number.isFinite(pv) ? Math.max(0, pv - 1) : state.page;
  if (TG.tablePage !== pi) tgEnumTables(pi);
  bid = bid || $('#tgTablePick').value;
  if (!bid) return toast('这页没有表格块，换个页码再试');
  try {
    const d = await api(`/api/table/${state.current}/${pi}/${encodeURIComponent(bid)}`);
    TG.table = { page: pi, bid, grid: d.grid || [] };
    tgRenderTable();
    $('#tgTablePage').value = pi + 1;
  } catch (e) { toast('载入表格失败：' + e.message); }
}
function tgRenderTable() {
  const g = TG.table.grid;
  if (!g.length) { $('#tgTableWrap').innerHTML = '<div class="tg-dim">这个块没有可解析的表格结构</div>'; return; }
  const w = Math.max(...g.map(r => r.length));
  const rows = g.map(r => r.concat(Array(w - r.length).fill('')));
  TG.table.grid = rows;
  $('#tgTableWrap').innerHTML = '<table class="tg-tbl">' + rows.map((r, ri) =>
    '<tr>' + r.map((c, ci) => `<td contenteditable="true" data-r="${ri}" data-c="${ci}">${esc(c)}</td>`).join('') + '</tr>'
  ).join('') + '</table>';
  $$('#tgTableWrap td').forEach(td => {
    td.oncontextmenu = async e => {
      e.preventDefault();
      const ri = +td.dataset.r;
      const ok = await askConfirm({
        title: '删除该行？', text: `第 ${ri + 1} 行会被从表格里删掉（保存后生效）`, ok: '删除该行'
      });
      if (!ok) return;
      tgTableSync();
      TG.table.grid.splice(ri, 1);
      tgRenderTable();
    };
  });
}
function tgTableSync() {
  const tb = $('#tgTableWrap table');
  if (!tb) return false;
  TG.table.grid = Array.from(tb.querySelectorAll('tr')).map(tr =>
    Array.from(tr.querySelectorAll('td')).map(td => td.innerText.trim()));
  return true;
}
async function tgTableSave() {
  if (!TG.table || !TG.table.grid.length) return toast('没有表格可保存');
  tgTableSync();
  try {
    const d = await api(`/api/table/${state.current}/${TG.table.page}/${encodeURIComponent(TG.table.bid)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grid: TG.table.grid })
    });
    toast(d.md_synced === false ? '表格已保存（整页 Markdown 未同步，多为合并单元格）' : '表格已保存', 3200);
    const pi = TG.table.page, bid = TG.table.bid;
    await reloadCurrent();
    $('#tgTablePage').value = pi + 1;
    tgEnumTables(pi);
    await tgTableLoad(bid);
  } catch (e) { toast('保存失败：' + e.message); }
}

/* ==================== 大图查看器（缩放 / 旋转 / 平移） ==================== */
const IV = { scale: 1, fit: 1, rot: 0, x: 0, y: 0, drag: null, key: '', page: -1, bid: '' };
function ivStageEl() { return $('#ivStage'); }
function ivApply() {
  const img = $('#ivImg');
  if (!img) return;
  img.style.transform = 'translate(' + IV.x + 'px,' + IV.y + 'px) rotate(' + IV.rot + 'deg) scale(' + IV.scale + ')';
  const pct = Math.round(IV.scale * 100);
  $('#ivPct').textContent = pct + '%';
}
function ivFit() {
  const img = $('#ivImg'), st = ivStageEl();
  if (!img || !img.naturalWidth || !st) return;
  const swap = Math.abs(IV.rot % 180) === 90;
  const w = swap ? img.naturalHeight : img.naturalWidth;
  const h = swap ? img.naturalWidth : img.naturalHeight;
  const availW = Math.max(60, st.clientWidth - 48);
  const availH = Math.max(60, st.clientHeight - 48);
  IV.fit = Math.min(availW / w, availH / h);
  IV.scale = IV.fit;
  IV.x = 0; IV.y = 0;
  ivApply();
}
function ivZoomAt(factor, clientX, clientY) {
  const st = ivStageEl(); if (!st) return;
  const r = st.getBoundingClientRect();
  const cx = (clientX == null ? r.left + r.width / 2 : clientX) - (r.left + r.width / 2);
  const cy = (clientY == null ? r.top + r.height / 2 : clientY) - (r.top + r.height / 2);
  const old = IV.scale;
  const ns = Math.min(8, Math.max(0.04, old * factor));
  if (Math.abs(ns - old) < 1e-6) return;
  IV.x = IV.x + (1 - ns / old) * (cx - IV.x);
  IV.y = IV.y + (1 - ns / old) * (cy - IV.y);
  IV.scale = ns;
  ivApply();
}
function ivRotate(deg) {
  IV.rot = ((IV.rot + deg) % 360 + 360) % 360;
  ivFit();                       /* 转完自动适应，保证整张都在视野里 */
  ivSaveRot();
}
function ivReset() { IV.rot = 0; ivFit(); ivSaveRot(); }
/* 图片汇集里转过的角度存到后端：缩略图、点开的大图、导出的 PDF 都跟着这个方向走 */
function ivSaveRot() {
  if (!IV.key || !state.current) return;
  const key = IV.key, deg = IV.rot, page = IV.page, bid = IV.bid;
  ivMarkCard(key, deg);
  api('/api/imgrot/' + state.current, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ page: page, bid: bid, deg: deg })
  }).then(function () {
    try { galRender(); } catch (e) { }        /* 卡片缩略图换成转正后的，标上角度 */
    toast(deg ? ('已记住：这张图转 ' + deg + '°，导出也按这个方向') : '已记住：这张图方向复位');
  }).catch(function (e) { toast('旋转没存上：' + e.message); });
}
function ivMarkCard(key, deg) {
  const it = (GAL.items || []).find(x => x.key === key);
  if (it) it.rot = deg;
  /* 只改那一张卡片的缩略图，不整屏重排，免得闪一下 */
  const card = Array.prototype.find.call(
    document.querySelectorAll('#galGrid .gal-card'), c => c.dataset.k === key);
  if (!card) return;
  const img = card.querySelector('img');
  if (img && !($('#galWhole') && $('#galWhole').checked) && it) img.src = galSrc(it);
}
function galSrc(it) {
  const deg = (it.rot | 0) % 360;
  return deg ? it.src + (it.src.indexOf('?') < 0 ? '?' : '&') + 'rot=' + deg : it.src;
}
/* 点一下（不拖动）就关掉：点图片、点空白都算。双击放大的人会被 240ms 的等待放过 */
function ivTapClose() {
  clearTimeout(IV.tap);
  IV.tap = setTimeout(function () {
    if (!$('#imgView').hidden) ivClose();
  }, 240);
}
function ivOpen(src, title, opt) {
  const img = $('#ivImg');
  if (!img || !src) return;
  opt = opt || {};
  IV.key = opt.key || '';
  IV.page = (opt.page === undefined ? -1 : opt.page);
  IV.bid = opt.bid || '';
  IV.rot = ((opt.rot | 0) % 360 + 360) % 360;   /* 之前转过就直接开来就是正的 */
  IV.x = 0; IV.y = 0; IV.scale = 1;
  $('#imgView').hidden = false;
  $('#ivName').textContent = title || '';
  $('#ivPct').textContent = '…';
  img.onload = function () { ivFit(); };
  img.src = src;
  if (img.complete && img.naturalWidth) ivFit();
  /* 刚显示时舞台尺寸可能还没算稳，补两次「适应」，保证一打开就是整张可见 */
  setTimeout(function () { if (!$('#imgView').hidden) ivFit(); }, 60);
  setTimeout(function () { if (!$('#imgView').hidden) ivFit(); }, 220);
}
function ivClose() {
  const v = $('#imgView');
  if (v) v.hidden = true;
  const img = $('#ivImg');
  if (img) img.src = '';
}
function ivBind() {
  if (!$('#imgView')) return;
  $('#ivClose').onclick = ivClose;
  $('#ivZoomIn').onclick = function () { ivZoomAt(1.25); };
  $('#ivZoomOut').onclick = function () { ivZoomAt(1 / 1.25); };
  $('#ivFit').onclick = ivFit;
  $('#ivOne').onclick = function () { IV.scale = 1; IV.x = 0; IV.y = 0; ivApply(); };
  $('#ivRotL').onclick = function () { ivRotate(-90); };
  $('#ivRotR').onclick = function () { ivRotate(90); };
  $('#ivReset').onclick = ivReset;

  const st = ivStageEl();
  st.addEventListener('wheel', function (e) {
    e.preventDefault();
    ivZoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX, e.clientY);
  }, { passive: false });

  st.addEventListener('mousedown', function (e) {
    if (e.button !== 0) return;
    IV.drag = { sx: e.clientX, sy: e.clientY, ox: IV.x, oy: IV.y, moved: 0 };
    st.classList.add('grabbing');
    e.preventDefault();
  });
  window.addEventListener('mousemove', function (e) {
    if (!IV.drag) return;
    IV.x = IV.drag.ox + (e.clientX - IV.drag.sx);
    IV.y = IV.drag.oy + (e.clientY - IV.drag.sy);
    const dx = Math.abs(e.clientX - IV.drag.sx), dy = Math.abs(e.clientY - IV.drag.sy);
    if (Math.max(dx, dy) > IV.drag.moved) IV.drag.moved = Math.max(dx, dy);
    ivApply();
  });
  window.addEventListener('mouseup', function (e) {
    if (!IV.drag) return;
    const d = IV.drag;
    IV.drag = null;
    const s = ivStageEl(); if (s) s.classList.remove('grabbing');
    /* 没拖动（位移 < 6px）＝ 一次点击：关掉查看器；拖动了就是平移，不关 */
    if (d.moved < 6 && Math.abs(e.clientX - d.sx) < 6 && Math.abs(e.clientY - d.sy) < 6) ivTapClose();
  });

  st.addEventListener('dblclick', function (e) {
    clearTimeout(IV.tap);            /* 双击是放大/适应，不是关闭 */
    const one = Math.abs(IV.scale - 1) < 0.02;
    if (one) { ivFit(); }
    else { ivZoomAt(1 / IV.scale, e.clientX, e.clientY); }
  });

  window.addEventListener('keydown', function (e) {
    const v = $('#imgView');
    if (!v || v.hidden) return;
    const k = e.key;
    if (k === 'Escape') { ivClose(); e.preventDefault(); return; }
    if (k === '+' || k === '=') { ivZoomAt(1.25); e.preventDefault(); return; }
    if (k === '-' || k === '_') { ivZoomAt(1 / 1.25); e.preventDefault(); return; }
    if (k === '0') { ivFit(); e.preventDefault(); return; }
    if (k === '1') { IV.scale = 1; IV.x = 0; IV.y = 0; ivApply(); e.preventDefault(); return; }
    if (k === 'r' || k === 'R') { ivRotate(90); e.preventDefault(); return; }
    if (k === 'l' || k === 'L') { ivRotate(-90); e.preventDefault(); return; }
    const step = 60;
    if (k === 'ArrowLeft') { IV.x -= step; ivApply(); e.preventDefault(); }
    else if (k === 'ArrowRight') { IV.x += step; ivApply(); e.preventDefault(); }
    else if (k === 'ArrowUp') { IV.y -= step; ivApply(); e.preventDefault(); }
    else if (k === 'ArrowDown') { IV.y += step; ivApply(); e.preventDefault(); }
  });
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', ivBind);
} else {
  ivBind();
}

/* ==================== 图片汇集 ==================== */
const GAL = { items: [], page: '', pv: 0 };
const GAL_PER = 24;                       /* 一屏 24 张，避免一次加载上千张整页图 */
async function galOpen() {
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  $('#galMask').hidden = false;
  winOpen('gal');
  GAL.pv = 0;
  const f = state.files.find(x => x.id === state.current) || {};
  $('#galFile').textContent = f.name || '—';
  galLoad();
}
async function galLoad() {
  $('#galGrid').innerHTML = '<div class="tg-loading">扫描全书图片…</div>';
  try {
    const d = await api('/api/images/' + state.current);
    GAL.items = d.items || [];
    galRender();
  } catch (e) { $('#galGrid').innerHTML = `<div class="tg-loading">失败：${esc(e.message)}</div>`; }
}
let galPvTimer = 0;
/* 图片边长（页面坐标系 1:1 像素，等于裁剪图本身像素）：用于过滤小图标 */
function galSide(it) {
  const bb = (it.bbox || []).map(Number);
  if (bb.length < 4 || bb.some(v => !isFinite(v))) return Infinity;
  return Math.min(Math.abs(bb[2] - bb[0]), Math.abs(bb[3] - bb[1]));
}
function galMinPx() {
  if (!($('#galHideSmall') && $('#galHideSmall').checked)) return 0;
  return Math.max(0, parseInt($('#galMinPx') && $('#galMinPx').value, 10) || 0);
}
function galRender() {
  const pv = $('#galPage').value.trim();
  const only = pv ? String((parseInt(pv, 10) || 1) - 1) : '';
  const scope = only === '' ? GAL.items : GAL.items.filter(x => String(x.page) === only);
  const keep = GAL.items.filter(x => x.keep).length;
  const minpx = galMinPx();
  const shown = minpx > 0 ? scope.filter(x => galSide(x) >= minpx) : scope.slice();
  const hidden = scope.length - shown.length;
  /* 需要的排前面，不需要的一律沉到底部；两组内部仍按页序 */
  const all = shown.slice().sort((a, b) => ((b.keep ? 1 : 0) - (a.keep ? 1 : 0)) || (a.page - b.page));
  $('#galStat').textContent = `${GAL.items.length} 张 · 需要 ${keep} · 不要 ${GAL.items.length - keep}`
    + (hidden ? ` · 已隐藏小图 ${hidden}` : '');
  const whole = !$('#galWhole') || $('#galWhole').checked;
  const total = all.length;
  const nPv = Math.max(1, Math.ceil(total / GAL_PER));
  GAL.pv = Math.min(Math.max(0, GAL.pv | 0), nPv - 1);
  const list = all.slice(GAL.pv * GAL_PER, GAL.pv * GAL_PER + GAL_PER);
  $('#galGrid').classList.toggle('whole', whole);
  $('#galFoot').textContent = `共 ${total} 张${only !== '' ? '（仅 P' + (+only + 1) + '）' : ''}`
    + (hidden ? ` · 隐藏小图 ${hidden}` : '')
    + (total ? ' · 需要的在前、不需要的在后' : '')
    + ` · 第 ${GAL.pv + 1} / ${nPv} 屏`;
  $('#galPvInfo').textContent = `${GAL.pv + 1} / ${nPv}`;
  $('#galPv').value = GAL.pv + 1;
  $('#galPrev').disabled = GAL.pv <= 0;
  $('#galNext').disabled = GAL.pv >= nPv - 1;
  $('#galGrid').innerHTML = list.length ? list.map(it => {
    const pg = (state.result && state.result.pages && state.result.pages[it.page]) || {};
    const bb = (it.bbox || []).map(Number);
    let box = '';
    if (whole && pg.width && pg.height && bb.length >= 4 && !bb.some(v => !isFinite(v))) {
      const wp = Math.min(100, (bb[2] - bb[0]) / pg.width * 100);
      const hp = Math.min(100, (bb[3] - bb[1]) / pg.height * 100);
      box = `<div class="gal-box" style="left:${bb[0] / pg.width * 100}%;top:${bb[1] / pg.height * 100}%;`
        + `width:${wp}%;height:${hp}%"></div>`;
      /* 图块太小（印章、小图标）时加一圈虚线提示，缩小后也一眼能看到 */
      if (wp < 6 || hp < 6) {
        const cx = (bb[0] + bb[2]) / 2 / pg.width * 100, cy = (bb[1] + bb[3]) / 2 / pg.height * 100;
        const dd = Math.max(8, Math.max(wp, hp) * 3.2);
        box += `<div class="gal-ring" style="left:${cx - dd / 2}%;top:${cy - dd / 2}%;`
          + `width:${dd}%;height:${dd}%"></div>`;
      }
    }
    const src = whole ? `/api/page/${state.current}/${it.page}` : galSrc(it);
    const side = galSide(it);
    const sizeTag = isFinite(side)
      ? `<span class="gal-size" title="图片原始像素尺寸（宽×高）">${Math.round(Math.abs(bb[2] - bb[0]))}×${Math.round(Math.abs(bb[3] - bb[1]))}</span>`
      : '';
    const rotTag = it.rot ? `<span class="gal-rot" title="已转正 ${it.rot}°（导出也按这个方向）">∠${it.rot}°</span>` : '';
    /* 星标钮放在图片右上角（页脚那排按钮在窄卡片里放不下第三个），点它不会打开大图 */
    const starTag = `<button class="gal-star${it.starred ? ' starred' : ''}" title="${it.starred ? '已星标：点一下取消（进星标窗的回收站，能找回）' : '把这张图加进星标清单：星标窗里能看整页原图 + 页码，导出时一起带走'}">${it.starred ? '★' : '☆'}</button>`;
    return `
    <div class="gal-card${it.keep ? '' : ' drop'}" data-k="${esc(it.key)}" data-page="${it.page}" data-src="${esc(it.src || '')}" data-size="${esc(sizeTag ? Math.round(Math.abs(bb[2] - bb[0])) + '×' + Math.round(Math.abs(bb[3] - bb[1])) : '')}">
      <div class="gal-imgwrap"><img loading="lazy" draggable="false" src="${esc(src)}" alt="">${box}${starTag}</div>
      <div class="gal-meta"><span class="gal-p">P${it.page + 1}</span>${sizeTag}${rotTag}
        <span class="gal-lb">${esc(it.label || '')}</span>
        <button class="mini-btn gal-tg" data-keep="${it.keep ? 0 : 1}">${it.keep ? '不需要' : '需要'}</button>
        <button class="mini-btn gal-go" title="定位到该页">定位</button>
      </div>
    </div>`;
  }).join('') : `<div class="tg-dim">${hidden
      ? `这里 ${scope.length} 张图都小于 ${minpx}px，已按「隐藏小图」过滤；把阈值调小或取消勾选就能看到`
      : '全书没有识别出图片块（或在当前页没有图片）'}</div>`;
  $$('#galGrid .gal-card').forEach(card => {
    /* 星标：图片也能进星标清单，方便逐张核对 / 一起导出 */
    const starBtn = card.querySelector('.gal-star');
    if (starBtn) starBtn.onclick = async e => {
      e.stopPropagation();
      const itm = GAL.items.find(x => x.key === card.dataset.k);
      if (!itm) return;
      const on = !itm.starred;
      starBtn.disabled = true;
      try {
        await starAt(state.current, itm.page, itm.bid, on);
        itm.starred = on;
      } catch (er) { toast('星标操作失败：' + er.message, 3600); }
      starBtn.disabled = false;
      galRender();
    };
    card.querySelector('.gal-tg').onclick = async e => {
      e.stopPropagation();
      const keepOn = e.target.dataset.keep === '1';
      const it = GAL.items.find(x => x.key === card.dataset.k);
      if (!it) return;
      const old = it.keep;
      it.keep = keepOn ? 1 : 0;
      galRender();                       /* 先本地切换，点了立刻有反应 */
      try {
        await api('/api/images/' + state.current, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ page: it.page, bid: it.bid, keep: keepOn })
        });
      } catch (er) { it.keep = old; galRender(); toast('操作失败：' + er.message); }
    };
    const imw = card.querySelector('.gal-imgwrap');
    /* 整张卡（图 + 页脚条）都能点开，点哪张就放大它自己那张图（裁切图）；
       显示整页模式下缩略图是整页截图，不能拿它当点击结果，所以用 data-src */
    const openSelf = function (e) {
      if (e) e.stopPropagation();
      const im = card.querySelector('img');
      const lb = card.querySelector('.gal-lb');
      const own = card.dataset.src || (im && im.getAttribute('src'));
      if (!own) return;
      const it = (GAL.items || []).find(x => x.key === card.dataset.k);
      ivOpen(own,
        'P' + (+card.dataset.page + 1)
        + (card.dataset.size ? ' · ' + card.dataset.size : '')
        + (lb && lb.textContent ? ' · ' + lb.textContent : ''),
        it ? { key: it.key, page: it.page, bid: it.bid, rot: it.rot | 0 } : null);
    };
    if (imw) imw.onclick = openSelf;
    card.onclick = openSelf;
    card.title = '点击放大这张图';
    card.querySelector('.gal-go').onclick = async e => {
      e.stopPropagation();
      const p = +card.dataset.page;
      $('#galMask').hidden = true;
      await gotoPage(p);
    };
  });
}
async function galBulk(keep, pageOnly) {
  const pv = $('#galPage').value.trim();
  const page = pageOnly ? (pv ? Math.max(0, (parseInt(pv, 10) || 1) - 1) : state.page) : null;
  /* 统一「作用范围」：按钮文字只说明做什么，影响多大在这里讲清楚 */
  const pool = (page === null) ? (GAL.items || []) : (GAL.items || []).filter(x => (x.page | 0) === page);
  const nScope = pool.filter(x => !!x.keep !== !!keep).length;
  if (!pool.length) return toast(page === null ? '这本书还没有图片' : '当前页没有图片');
  if (!nScope) { await galBulkApply(keep, page); return toast(`这个范围里已经没有需要改的图片（${pool.length} 张）`); }
  const yes = await askConfirm({
    title: keep ? '把图片设为“需要”' : '把图片设为“不需要”',
    text: `作用范围：<b>${page === null ? `全书（${(state.result.pages || []).length} 页）` : `仅第 ${page + 1} 页`}</b><br>将改动 <b>${nScope}</b> 张图片（范围内共 ${pool.length} 张）。<br>只影响导出 PDF 时是否收录，不动原图。`,
    ok: keep ? '设为需要' : '设为不需要', danger: !keep
  });
  if (!yes) return;
  await galBulkApply(keep, page);
}
async function galBulkApply(keep, page) {
  try {
    const d = await api('/api/images/' + state.current + '/bulk', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep, page })
    });
    toast(`已${keep ? '全部设为需要' : '全部设为不需要'} ${d.changed} 张`);
    await galLoad();
  } catch (e) { toast('批量操作失败：' + e.message); }
}

/* ==================== 单页重新识别 ==================== */
let REPOLL = 0;
async function reparsePage() {
  if (!state.current) return toast('先选择一个文件');
  const pi = state.page;
  const n = (state.result.pages || []).length;
  const ok = await askConfirm({
    title: '重新识别这一页？',
    text: `将用模型重跑第 ${pi + 1} 页（共 ${n} 页），覆盖该页当前的识别结果，约 5–30 秒。其余页面不受影响。`,
    ok: '开始重跑', danger: false
  });
  if (!ok) return;
  try {
    const d = await api('/api/page_reparse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: state.current, page: pi })
    });
    toast(`第 ${pi + 1} 页开始重新识别（1 页约 5–30 秒）`);
    pollRepage(pi);
  } catch (e) { toast('启动失败：' + e.message, 4000); }
}
/* ------------------------------------------------------- 合段（锁定条上的入口）
   点「合段」弹两项：当前页合段 / 整个文档合段。两处规则完全一样（同一套 plan_merges：
   同栏、紧挨、字号一致才并；标题/图片/表格/公式/页眉页脚/页码一律断开） */
let MMENU = null;
function mergeMenuClose() {
  if (MMENU) { MMENU.remove(); MMENU = null; }
}
function mergeMenuOpen(btn) {
  mergeMenuClose();
  const box = document.createElement('div');
  box.className = 'merge-menu';
  box.innerHTML = '<button class="mm-item" data-scope="page">当前页合段<span>只合第 ' + (state.page + 1) + ' 页</span></button>'
    + '<button class="mm-item" data-scope="doc">整个文档合段<span>全书逐页各合各的</span></button>';
  document.body.appendChild(box);
  const r = btn.getBoundingClientRect();
  const w = box.offsetWidth || 190;
  let left = r.left;
  if (left + w > innerWidth - 8) left = Math.max(8, innerWidth - 8 - w);
  box.style.left = left + 'px';
  box.style.top = (r.bottom + 4) + 'px';
  MMENU = box;
  box.querySelectorAll('.mm-item').forEach(b => {
    b.onclick = () => { const scope = b.dataset.scope; mergeMenuClose(); runMerge(scope); };
  });
  setTimeout(() => {
    const off = e => {
      if (!MMENU) return;
      if (MMENU.contains(e.target) || e.target === btn || btn.contains(e.target)) return;
      mergeMenuClose();
      document.removeEventListener('pointerdown', off, true);
    };
    document.addEventListener('pointerdown', off, true);
  }, 0);
}
/* scope: 'page' 只合当前页 | 'doc' 整个文档 */
async function runMerge(scope) {
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  if (lockHi()) return;
  const btn = $('#btnMerge');
  const all = scope === 'doc';
  const n = (state.result.pages || []).length;
  /* 当前页合段：直接合，不再弹确认（合错了在「撤回」里一步还原）；
     整本合段影响面大，仍先确认一下 */
  if (all) {
    const ok = await askConfirm({
      title: '整个文档合段？',
      text: `将对全 ${n} 页逐页识别「其实属于同一段」的相邻块并合并：同栏、紧挨、字号一致才并，标题／图片／表格／公式／页眉页脚／页码处一律断开。约几秒，合完可在「撤回」里一步还原。`,
      ok: '开始合段（整本）', danger: false
    });
    if (!ok) return;
  }
  if (btn) { btn.disabled = true; btn.classList.add('busy'); btn.textContent = all ? '合段中…' : '合段中…'; }
  toast(all ? `正在整本合段（${n} 页）…` : `正在合第 ${state.page + 1} 页…`, 6000);
  try {
    const d = await api('/api/page/automerge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: state.current, page: state.page, all: all, gap: 1.2, tol: 0.25 })
    });
    if (btn) { btn.disabled = false; btn.classList.remove('busy'); btn.textContent = '合段'; }
    if (!d.merged) return toast(all ? '全书没有可并的块（本来就是整块，或中间有标题／图片／字号变化）' : '这页没有可并的块', 4200);
    toast(all
      ? `全书合段完成：${d.pages} 页有变化，${d.before} → ${d.after} 块`
      : `合段完成：${d.before} → ${d.after} 块`, 3600);
    await reloadCurrent();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.classList.remove('busy'); btn.textContent = '合段'; }
    toast('合段失败：' + (e.message || ''), 4600);
  }
}
function pollRepage(pi) {
  clearInterval(REPOLL);
  const btn = $('#btnRepage');
  btn.classList.add('busy');
  btn.disabled = true;           /* 跑的时候不能再点：一页 5–30 秒，别叠任务 */
  btn.textContent = '重新解析此页…';
  REPOLL = setInterval(async () => {
    try {
      const d = await api(`/api/page_reparse/${state.current}/${pi}`);
      if (d.status === 'running') {
        btn.textContent = '重新解析此页 ' + (d.percent || 0) + '%';
        btn.title = d.msg || '重识别中';
      } else if (d.status === 'done') {
        clearInterval(REPOLL);
        btn.textContent = '重新解析此页'; btn.classList.remove('busy'); btn.disabled = false;
        toast(d.msg || '本页已重新识别');
        await reloadCurrent();
        const ib = $('#rvImgBox'); if (ib) ib.dataset.key = '';   /* 让校对中心的原图预览也换新 */
        if (state.page === pi) await gotoPage(pi);
      } else if (d.status === 'error') {
        clearInterval(REPOLL);
        btn.textContent = '重新解析此页'; btn.classList.remove('busy'); btn.disabled = false;
        toast('重识别失败：' + (d.msg || '未知错误'), 5000);
      }
    } catch (e) { }
  }, 1500);
}
async function reloadCurrent() {
  if (!state.current) return;
  try {
    const r = await api('/api/result/' + state.current);
    await loadNoiseKeys();   /* 噪声标记变了，原图上的灰框要跟着更新 */
    setResult(r);
    state.verified = getVerified();
    renderAll();
  } catch (e) { }
  undoState();   /* 顺手刷新「撤销」按钮上的步数 */
}

/* ------------------------------------------------------- 撤销 / 重做（最多 100 步） */
async function undoState() {
  if (!state.current) { state.undoN = 0; state.redoN = 0; paintUndo(); return; }
  try {
    const r = await api('/api/undo/' + state.current);
    state.undoN = r.undo | 0;
    state.redoN = r.redo | 0;
    state.undoMax = r.max | 0;
    state.undoTip = (r.recent && r.recent[0] && r.recent[0].desc) || '';
  } catch (e) { state.undoN = 0; state.redoN = 0; }
  paintUndo();
}
function paintUndo() {
  const n = state.undoN | 0, m = state.redoN | 0;
  const L = !!state.editLock;   /* 锁定时撤销/重做一律不可点 */
  const u = $('#btnUndo'), rr = $('#btnRedo'), u2 = $('#btnUndo2');
  if (u) {
    u.textContent = n ? `撤回（${n}）` : '撤回';
    u.disabled = L || !n;
    u.title = L ? '已锁定：切成「可编辑」后才能撤回' : (n ? `撤回上一步（Ctrl+Z）· 还能撤 ${n} 步${state.undoTip ? '：最近一步是「' + state.undoTip + '」' : ''}`
                : '没有可撤回的操作');
  }
  if (rr) {
    rr.textContent = m ? `重做（${m}）` : '重做';
    rr.disabled = L || !m;
    rr.title = L ? '已锁定：切成「可编辑」后才能重做' : (m ? `重做（Ctrl+Shift+Z）· 可重做 ${m} 步` : '没有可重做的操作');
  }
  if (u2) {
    u2.textContent = n ? `↶ 撤销（${n}）` : '↶ 撤销';
    u2.disabled = L || !n;
  }
  /* 校对中心里的两个按钮：只管步数，不受「已锁定」影响（那边改字本来就不拦） */
  const ru = $('#rvUndo'), rd = $('#rvRedo');
  if (ru) {
    ru.textContent = n ? `↶ 撤回（${n}）` : '↶ 撤回';
    ru.disabled = !n;
    ru.title = n ? `撤回上一步（Ctrl+Z）· 还能撤 ${n} 步${state.undoTip ? '：最近一步是「' + state.undoTip + '」' : ''}`
                 : '没有可撤回的操作';
  }
  if (rd) {
    rd.textContent = m ? `↷ 重做（${m}）` : '↷ 重做';
    rd.disabled = !m;
    rd.title = m ? `重做（Ctrl+Shift+Z）· 可重做 ${m} 步` : '没有可重做的操作';
  }
}
async function doUndo(steps) {
  steps = steps || 1;
  if (!state.current) return toast('先选择一个已解析的文件');
  if (!(state.undoN | 0)) return toast('已经退到最早的记录了');
  const btns = ['#btnUndo', '#btnRedo', '#btnUndo2', '#rvUndo', '#rvRedo'].map(s => $(s)).filter(Boolean);
  btns.forEach(b => b.disabled = true);
  try {
    const r = await api('/api/undo/' + state.current, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ steps })
    });
    const item = (r.items || [])[(r.items || []).length - 1] || {};
    toast('已撤销：' + (item.desc || '上一步') + (r.left ? `（还剩 ${r.left} 步）` : '（已回到最早）'), 3200);
    await afterUndoRedo();
  } catch (e) {
    toast('撤销失败：' + (e.message || e), 4200);
    await undoState();
  }
}
async function doRedo(steps) {
  steps = steps || 1;
  if (!state.current) return toast('先选择一个已解析的文件');
  if (!(state.redoN | 0)) return toast('没有可重做的操作');
  const btns = ['#btnUndo', '#btnRedo', '#btnUndo2', '#rvUndo', '#rvRedo'].map(s => $(s)).filter(Boolean);
  btns.forEach(b => b.disabled = true);
  try {
    const r = await api('/api/redo/' + state.current, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ steps })
    });
    const item = (r.items || [])[(r.items || []).length - 1] || {};
    toast('已重做：' + (item.desc || '这一步'), 3000);
    await afterUndoRedo();
  } catch (e) {
    toast('重做失败：' + (e.message || e), 4200);
    await undoState();
  }
}
async function afterUndoRedo() {
  await reloadCurrent();          /* reloadCurrent 内部会再刷 undoState */
  if ($('#reviewMask') && !$('#reviewMask').hidden) { try { await rvLoad(); } catch (e) { } }
  if ($('#galMask') && !$('#galMask').hidden) { try { await galLoad(); } catch (e) { } }
  if ($('#toolsMask') && !$('#toolsMask').hidden) { try { await tgLoadNoise(); } catch (e) { } }
}

function bindUndo() {
  if ($('#btnUndo')) $('#btnUndo').onclick = () => doUndo(1);
  if ($('#btnRedo')) $('#btnRedo').onclick = () => doRedo(1);
  if ($('#btnUndo2')) $('#btnUndo2').onclick = () => doUndo(1);
  if ($('#rvUndo')) $('#rvUndo').onclick = () => doUndo(1);
  if ($('#rvRedo')) $('#rvRedo').onclick = () => doRedo(1);
  document.addEventListener('keydown', e => {
    const k = String(e.key || '').toLowerCase();
    if (!(e.ctrlKey || e.metaKey)) return;
    const el = e.target || {};
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || el.isContentEditable) return;  // 输入框里保留系统自带撤销
    const rvOpen = !!($('#reviewMask') && !$('#reviewMask').hidden);
    if (state.editLock && !rvOpen) { e.preventDefault(); toast('结果已锁定：切成「可编辑」后才能撤销/重做', 2400); return; }
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(1); }
    else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); doRedo(1); }
  });
  paintUndo();          /* 首屏先按「0 步」显示成不可点 */
}

function bindTools() {
  $('#btnTools').onclick = tgOpen;
  $('#btnCloseTools').onclick = tgClose;
  // 校对工具是浮窗（可拖动/可缩小），点空白处不再随手关掉，免得误触；用 ✕ 或 Esc 关闭
  $('#toolsMask').onclick = e => { if (e.target.id === 'toolsMask' && e.clientX === 0 && e.clientY === 0) tgClose(); };
  $$('.tg-tab').forEach(b => b.onclick = () => tgShow(b.dataset.t));
  /* 校对工具窗口的 50% / 75% / 全屏（以前这三颗没绑事件，点了没反应） */
  $$('#toolsMask .tg-sz').forEach(b => b.onclick = () => tgWinSize(b.dataset.sz));
  $('#tgTermsSave').onclick = () => tgTermsSave(false);
  $('#tgTermsScan').onclick = tgTermsScan;
  $('#tgCleanPreview').onclick = () => tgClean(true);
  $('#tgCleanApply').onclick = () => tgClean(false);
  if ($('#tgMergePreview')) $('#tgMergePreview').onclick = () => tgMerge(true);
  if ($('#tgMergeApply')) $('#tgMergeApply').onclick = () => tgMerge(false);
  $('#tgNoiseAdd').onclick = () => tgNoiseBulk(true);
  $('#tgNoiseDel').onclick = () => tgNoiseBulk(false);
  $('#tgNoiseRefresh').onclick = () => tgLoadNoise();
  if ($('#tgNoiseScope')) $('#tgNoiseScope').onchange = () => tgSyncScopeTip();
  if ($('#tgZoneHead')) $('#tgZoneHead').onclick = () => tgNoiseZone('head', true);
  if ($('#tgZoneFoot')) $('#tgZoneFoot').onclick = () => tgNoiseZone('foot', true);
  if ($('#tgZoneBoth')) $('#tgZoneBoth').onclick = () => tgNoiseZone('both', true);
  if ($('#tgZoneUndo')) $('#tgZoneUndo').onclick = () => tgNoiseZone('both', false);
  $('#tgHistRefresh').onclick = () => tgLoadHist();
  /* 跨页续接：可信度阈值 + 一键接上强证据 */
  if ($('#tgXlRefresh')) $('#tgXlRefresh').onclick = () => tgLoadXl();
  if ($('#tgXlAuto')) $('#tgXlAuto').onclick = tgXlAutoDo;
  if ($('#tgXlConf')) {
    $('#tgXlConf').onchange = e => {
      const v = xlConfSet(e.target.value);
      tgLoadXl();
      toast(`跨页可信度阈值改为 ${v.toFixed(2)}：证据达到这个分数的，不再列入「跨页待定」`, 4200);
    };
  }
  if ($('#tgXlChipShow')) {
    $('#tgXlChipShow').checked = XL_CHIP_SHOW;
    $('#tgXlChipShow').onchange = e => {
      const on = xlChipShowSet(e.target.checked);
      toast(on ? '主页面已显示「跨页待定」按钮，跨页校对已启用' : '主页面已隐藏「跨页待定」按钮：跨页校对（页面提示条、一键接上）一并停用，勾上就恢复', 4200);
    };
  }
  $('#tgTableLoad').onclick = () => tgTableLoad();
  $('#tgTablePick').onchange = () => tgTableLoad();
  $('#tgTableRowAdd').onclick = () => {
    if (!TG.table) return toast('先载入一个表格');
    TG.table.grid.push(Array(TG.table.grid[0].length).fill(''));
    tgRenderTable();
  };
  $('#tgTableColAdd').onclick = () => {
    if (!TG.table) return toast('先载入一个表格');
    TG.table.grid.forEach(r => r.push(''));
    tgRenderTable();
  };
  $('#tgTableSave').onclick = tgTableSave;

  $('#btnGallery').onclick = galOpen;
  starListBind();
  termBind();
  $('#btnCloseGal').onclick = () => { $('#galMask').hidden = true; };
  $('#galMask').onclick = e => { if (e.target.id === 'galMask') $('#galMask').hidden = true; };
  $('#galAllKeep').onclick = () => galBulk(true, false);
  $('#galAllDrop').onclick = () => galBulk(false, false);
  $('#galPageDrop').onclick = () => galBulk(false, true);
  $('#galPageOnly').onclick = () => galRender();
  $('#galPage').onkeydown = e => { if (e.key === 'Enter') galRender(); };
  $('#galPage').oninput = () => { clearTimeout(galPvTimer); galPvTimer = setTimeout(galRender, 300); };
  $('#galRefresh').onclick = () => galLoad();
  $('#galWhole').onchange = () => { GAL.pv = 0; galRender(); };
  if ($('#galHideSmall')) $('#galHideSmall').onchange = () => { GAL.pv = 0; galRender(); };
  if ($('#galMinPx')) {
    $('#galMinPx').onchange = () => { GAL.pv = 0; galRender(); };
    $('#galMinPx').onkeydown = e => { if (e.key === 'Enter') { GAL.pv = 0; galRender(); } };
  }
  $('#galPrev').onclick = () => { GAL.pv = (GAL.pv | 0) - 1; galRender(); $('#galGrid').scrollTop = 0; };
  $('#galNext').onclick = () => { GAL.pv = (GAL.pv | 0) + 1; galRender(); $('#galGrid').scrollTop = 0; };
  $('#galPv').onkeydown = e => {
    if (e.key !== 'Enter') return;
    GAL.pv = (parseInt($('#galPv').value, 10) || 1) - 1;
    galRender(); $('#galGrid').scrollTop = 0;
  };
  $('#galPv').onclick = e => e.target.select();
  $('#galExport').onclick = () => {
    const minpx = galMinPx();
    const keepList = GAL.items.filter(x => x.keep && (!minpx || galSide(x) >= minpx));
    if (!keepList.length) return toast(minpx ? `没有符合「≥ ${minpx}px」的图片可导出` : '还没有勾选任何图片');
    const dpi = ($('#galDpi') ? $('#galDpi').value : '0') || '0';
    const btn = $('#galExport');
    const q = dpi === '0' ? '原图（不缩像素）' : dpi + 'dpi';
    btn.disabled = true; const old = btn.textContent; btn.textContent = '生成中…';
    dlProgress('/api/images/export/' + state.current
      + '?dpi=' + dpi + '&q=95' + (minpx ? '&minpx=' + minpx : ''), '', `生成图片 PDF（${q} · ${keepList.length} 页）`)
      .then(r => {
        btn.disabled = false; btn.textContent = old;
        if (r && r.ok) toast(`图片 PDF 已下载（${keepList.length} 页 · ${q}）`, 4000);
      }, () => { btn.disabled = false; btn.textContent = old; });
  };

  $('#btnRepage').onclick = reparsePage;
  $('#btnMerge').onclick = () => { if (MMENU) { mergeMenuClose(); return; } mergeMenuOpen($('#btnMerge')); };
}

(async function init() {
  try { bind(); } catch (e) { console.error('BIND FAIL: ' + (e && e.stack || e)); }
  /* 上次是「停止飞桨」状态下关的页面：先问一句状态，停着就直接显示那一屏，别再往下初始化 */
  const pausedNow = await powerSync();
  if (pausedNow) return;
  /* 结果区/译文栏缩放沿用上次的档位 */
  try {
    const z = parseFloat(localStorage.getItem('reszoom'));
    if (z >= 0.7 && z <= 2.2) state.resZoom = z;
    applyResZoom();
  } catch (e) { }
  try {
    const tz = parseFloat(localStorage.getItem('trzoom'));
    if (tz >= 0.7 && tz <= 2.2) state.trZoom = tz;
    applyTrZoom();
  } catch (e) { }
  try { bindUndo(); } catch (e) { console.error('UNDO BIND FAIL: ' + (e && e.stack || e)); }
  try { bindReview(); } catch (e) { console.error('REVIEW BIND FAIL: ' + (e && e.stack || e)); }
  /* 旋转菜单的 DOM 排在 body 最末（在 app.js 之后），等整页解析完再绑，否则还拿不到菜单节点 */
  const bindRotLater = () => {
    try { bindPageRot(); } catch (e) { console.error('PAGEROT BIND FAIL: ' + (e && e.stack || e)); }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindRotLater);
  else bindRotLater();
  try { bindPick(); } catch (e) { console.error('PICK BIND FAIL: ' + (e && e.stack || e)); }
  try { bindTools(); } catch (e) { console.error('TOOLS BIND FAIL: ' + (e && e.stack || e)); }
  try {
    state.settings = await api('/api/settings');
    setCapability(state.settings);        /* 本机能不能本地识别，必须在 fillSettings 之前定下来 */
    fillSettings();
    const h = await api('/api/health');
    state.health = h;
    paintGpuBadge();
  } catch (e) { $('#gpuBadge').textContent = '服务未就绪'; }
  await loadFiles();
  loadStats();
  refreshLan();
  if (state.files.length) await selectFile(state.files[0].id, false);
  setInterval(tick, 1200);
  POWER.ticking = true;

  /* ---------------- 翻译浮窗 + 双语术语表 ---------------- */
  window.openTrans = (...a) => openTrans(...a);   // 结果块上的「译」按钮在 bindRblock 里调用
  const TRS = { blockId: null, data: null, busy: false, names: [], namesFold: true };
  window.TRS = TRS;            /* 外层的星标按钮要读「当前在翻译窗里打开的是哪一块」 */
  const GLS = { entries: [], enOnly: [], page: 0, size: 20, editing: null };

  function trWin() { return $('#trWin'); }

  function trOpenWin() {
    const w = trWin();
    if (!w) return;
    w.hidden = false;
    ensureWords();               /* 术语词表：原文/译文里命中的词加粗 */
    if (!w.dataset.placed) {
      const r = w.getBoundingClientRect();
      w.style.left = Math.max(16, Math.round((window.innerWidth - (r.width || 620)) / 2)) + 'px';
      w.style.top = Math.max(16, Math.round(window.innerHeight * 0.12)) + 'px';
      w.dataset.placed = '1';
    }
  }

  /* 浮窗标题栏里的引擎下拉：只放后端判为「已配置好」的引擎 */
  async function trLoadEngines() {
    const sel = $('#trEngineSel');
    if (!sel) return null;
    let d = null;
    try { d = await api('/api/translate/status'); } catch (e) { return null; }
    const list = (d && d.engines) || [];
    const hid = (d && d.hidden_engines) || [];
    const cur = String((d && d.engine) || '');
    sel.innerHTML = '';
    sel.title = '切换翻译引擎（只列出真能用的）'
      + (hid.length ? '　已隐藏：' + hid.map(function (h) { return h.name + '（' + h.reason + '）'; }).join('；') : '');
    if (!list.length) {
      sel.hidden = true;
      $('#trEngineTag').textContent = '没有可用引擎，先到「系统设置 → 翻译」配一个';
      return d;
    }
    list.forEach(function (it) {
      const o = document.createElement('option');
      o.value = it.id;
      o.textContent = it.name;
      if (it.note) o.title = it.name + ' · ' + it.note;
      sel.appendChild(o);
    });
    const hit = list.some(function (it) { return it.id === cur; });
    if (hit) {
      sel.value = cur;
      $('#trEngineTag').textContent = '';
    } else if (cur) {
      /* 当前引擎没配好：只留一条不可选的提示，免得下拉里冒出用不了的选项 */
      const o = document.createElement('option');
      o.value = '';
      o.disabled = true;
      o.textContent = '当前引擎未配置';
      sel.appendChild(o);
      sel.value = cur;
      $('#trEngineTag').textContent = '';
    } else {
      sel.value = list[0].id;
      $('#trEngineTag').textContent = '';
    }
    sel.hidden = false;
    return d;
  }

  /* 紧凑模式：只留译文一列（原文在结果区里已有，术语表这类不需要）；
     点标题栏「原文 / 名词」才展开三栏（原文 + 译文 + 本块名词，入库用） */
  function trSetCompact(on) {
    const w = $('#trWin');
    if (!w) return;
    TRS.compact = !!on;
    w.classList.toggle('tr-compact', !!on);
    const btn = $('#trWide');
    if (btn) {
      btn.textContent = on ? '原文 / 名词' : '只看译文';
      btn.title = on ? '展开原文列与本块名词，便于入库' : '收起原文与本块名词，只看译文';
    }
    if (on) {
      if (TRS.prevW === undefined) { TRS.prevW = w.style.width; TRS.prevH = w.style.height; }
      w.style.width = '';
      w.style.height = '';                                      /* 紧凑模式高度随内容 */
    } else {
      if (TRS.prevW) w.style.width = TRS.prevW;
      if (TRS.prevH) w.style.height = TRS.prevH;
    }
    /* 尺寸变了就把窗口拉回可视范围，别让标题栏的 ✕ 跑到屏幕外。
       窗口带 transition，宽度是慢慢变的，所以量两次 */
    const clampIn = function () {
      const r = w.getBoundingClientRect();
      let left = parseFloat(w.style.left) || 0, top = parseFloat(w.style.top) || 0;
      if (r.right > window.innerWidth - 8) left = Math.max(8, window.innerWidth - r.width - 8);
      if (r.bottom > window.innerHeight - 8) top = Math.max(8, window.innerHeight - r.height - 8);
      if (left !== (parseFloat(w.style.left) || 0)) w.style.left = Math.round(left) + 'px';
      if (top !== (parseFloat(w.style.top) || 0)) w.style.top = Math.round(top) + 'px';
    };
    clampIn();
    setTimeout(clampIn, 320);
    if (!on && TRS.data) { trRenderNames(TRS.data.names || []); trPaintLists(TRS.selName || null); }
  }

  async function openTrans(blockId, compact) {
    const b = blockById(blockId);
    if (!b) return;
    TRS.blockId = blockId;
    TRS.data = null;
    TRS.namesFold = true;
    const winEl = document.getElementById('trWin');
    if (winEl) winEl.dataset.blk = blockId;      /* 记住当前是哪一块，再点同一块就关掉 */
    paintStarUI();                               /* 这颗星要显示当前块是否已星标 */
    try { paintTrTv(); } catch (e) { }             /* 译文核实那颗钮跟着当前块走 */
    trSetCompact(compact !== false);             /* 点块看译文：默认只显示译文 */
    $('#trNamesList').innerHTML = '';
    $('#trNames').hidden = true;
    $('#trSrc').innerHTML = '';
    $('#trDst').innerHTML = '<p class="tr-loading">翻译中…</p>';
    $('#trEngineTag').textContent = '…';
    $('#trFoot').textContent = '正在翻译，请稍候';
    trOpenWin();
    await trLoadEngines();
    await trFetch(false);
    /* 后台验证可能晚一两秒才出结论，稍后刷几次下拉，把用不了的引擎摘掉 */
    [1500, 4500, 9000].forEach(function (ms) {
      setTimeout(function () { if (!$('#trWin').hidden) trLoadEngines(); }, ms);
    });
  }

  async function trFetch(force) {
    if (!TRS.blockId || TRS.busy) return;
    TRS.busy = true;
    const t0 = Date.now();
    const rbtn = $('#trRetry');
    if (force) {                       /* 重新译：给明确的进行中状态，别让人以为没反应 */
      if (rbtn) { rbtn.disabled = true; rbtn.textContent = '翻译中…'; }
      $('#trEngineTag').textContent = '重新翻译中…';
      $('#trFoot').textContent = '正在重新调用引擎，请稍候…';
    }
    try {
      const d = await api('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: state.current, page: state.page, block: TRS.blockId, force: !!force })
      });
      TRS.data = d;
      /* 只有命中缓存（＝看已有的译文）才保持只看译文；这次是真翻出来的就展开原文与名词 */
      if (d && d.ok !== false && !d.cached) trSetCompact(false);
      trRender();
      if (d && d.ok !== false) {
        state.trDone.add((state.page | 0) + ':' + TRS.blockId); paintTrDone();
        /* 翻译只是翻译：不再顺手记「已检查」，要算已检查请点那颗「检查」 */
        /* 这块要是星标块，顶部那条「星标还没翻译」和红框也得跟着退 */
        if (starHas(state.page, TRS.blockId)) { try { await loadStarKeys(); } catch (e2) { } }
      }
    } catch (e) {
      $('#trDst').innerHTML = '<p class="tr-err">' + esc(e.message || '翻译失败') + '</p>';
      $('#trFoot').textContent = '翻译失败。到「系统设置 → 翻译」检查引擎与密钥。';
      $('#trEngineTag').textContent = '失败';
    } finally {
      TRS.busy = false;
      if (rbtn) { rbtn.disabled = false; rbtn.textContent = '重新译'; }
      if (force) {
        const dt = ((Date.now() - t0) / 1000).toFixed(1);
        toast('重新译完成 · 用时 ' + dt + ' 秒');
      }
    }
  }

  /* 在一段已转义文本里把 needle 标黄；大小写不敏感（英文名常全大写） */
  function trMark(text, needle) {
    const t = esc(text);
    const n = esc(String(needle || '')).trim();
    if (!n) return t;
    const re = new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    return t.replace(re, function (m) { return '<mark class="nm-mark">' + m + '</mark>'; });
  }

  /* 原文列 / 译文列滚动联动：两边按句子序号对齐，滚一边另一边自动跟到同一句 */
  function trLinkScroll() {
    const a = $('#trSrc'), b = $('#trDst');
    if (!a || !b || a.dataset.trLinked) return;
    a.dataset.trLinked = '1'; b.dataset.trLinked = '1';
    let lockUntil = 0;
    const atEnd = el => el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    /* 取「顶边已经进入可视区」的第一句，连同它距顶的偏移 */
    function topSent(box) {
      const br = box.getBoundingClientRect();
      const list = box.querySelectorAll('.tr-sent');
      for (let i = 0; i < list.length; i++) {
        const r = list[i].getBoundingClientRect();
        if (r.bottom > br.top + 2) return { si: list[i].dataset.si, off: r.top - br.top };
      }
      return null;
    }
    function follow(from, to) {
      const maxTo = to.scrollHeight - to.clientHeight;
      if (maxTo <= 1) return;                       /* 对面一屏放得下，不用跟 */
      if (atEnd(from)) {                            /* 滚到底就一起到底 */
        if (Math.abs(to.scrollTop - maxTo) > 1) { lockUntil = Date.now() + 140; to.scrollTop = maxTo; }
        return;
      }
      const top = topSent(from);
      if (!top) return;
      const twin = to.querySelector('.tr-sent[data-si="' + top.si + '"]');
      if (!twin) return;
      const tr = to.getBoundingClientRect();
      const want = to.scrollTop + (twin.getBoundingClientRect().top - tr.top) - top.off;
      const clamped = Math.max(0, Math.min(maxTo, want));
      if (Math.abs(to.scrollTop - clamped) > 1) { lockUntil = Date.now() + 140; to.scrollTop = clamped; }
    }
    [[a, b], [b, a]].forEach(function (p) {
      p[0].addEventListener('scroll', function () {
        if (Date.now() < lockUntil) return;         /* 程序刚带动过对面，别再反弹 */
        follow(p[0], p[1]);
      }, { passive: true });
      /* 兜底：万一某些环境不发 scroll，滚轮停下 70ms 后再对一次 */
      p[0].addEventListener('wheel', function () {
        setTimeout(function () {
          if (Date.now() < lockUntil) return;
          follow(p[0], p[1]);
        }, 70);
      }, { passive: true });
    });
  }

  /* 跨页同段：pairs 里 seg=0 是上一页那截、1 是跨页粘接的那一句、2 是这一页接着的部分 */
  function trSeg(p) { return (p && p.seg != null) ? (p.seg | 0) : 0; }

  /* 重画原文/译文两列；sel = {en, zh} 时把命中的句子标黄并滚到第一处 */
  function trPaintLists(sel) {
    const pairs = (TRS.data && TRS.data.pairs) || [];
    const xl = (TRS.data && TRS.data.xl) || null;
    const en = (sel && sel.en) || '', zh = (sel && sel.zh) || '';
    function hit(p) {
      if (!sel) return false;
      if (en && new RegExp(en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(p.en || '')) return true;
      return !!(zh && String(p.zh || '').indexOf(zh) >= 0);
    }
    /* 不属于这一块的那几行淡掉，并在分界处插一句说明 */
    function cls(p) {
      let c = 'tr-sent';
      if (hit(p)) c += ' on';
      if (xl && ((xl.mode === 'tail' && trSeg(p) === 2) || (xl.mode === 'head' && trSeg(p) === 0))) {
        c += ' seg-other';
      }
      return c;
    }
    function sep(i) {
      if (!xl) return '';
      const seg = trSeg(pairs[i]);
      if (xl.mode === 'head' && seg === 0 && (i === 0 || trSeg(pairs[i - 1]) !== 0)) {
        return '<p class="tr-sep">灰字＝上一页那段（同一句连着），往下才是这块本身</p>';
      }
      if (xl.mode === 'tail' && seg === 2 && (i === 0 || trSeg(pairs[i - 1]) !== 2)) {
        return '<p class="tr-sep">↓ 下面接着下一页（同一句连着）</p>';
      }
      return '';
    }
    function col(text, isZh) {
      return pairs.map(function (p, i) {
        return sep(i) + '<p class="' + cls(p) + '" data-si="' + i + '">'
          + (!isZh && sel && en ? trMark(p.en, en) : esc(isZh ? p.zh : p.en)) + '</p>';
      }).join('') || '<p class="tr-raw">（空）</p>';
    }
    $('#trSrc').innerHTML = col(false, false);
    $('#trDst').innerHTML = col(true, true);
    /* 命中术语库的词在原文和译文里都加粗（译文的术语译名、原文的英文写法各认各的） */
    try { markTermsIn($('#trSrc')); markTermsIn($('#trDst')); } catch (e) { }
    $$('#trWin .tr-sent').forEach(function (el) {
      el.onmouseenter = function () { trHi(+el.dataset.si); };
      el.onclick = function () { trHi(+el.dataset.si); };
    });
    if (sel) {
      ['#trSrc', '#trDst'].forEach(function (q) {
        const el = $(q + ' .tr-sent.on');
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      });
    }
  }

  /* 点名词栏里的某条 → 原文/译文里对应的句子标黄 + 滚到位 */
  function trLocateName(en, zh, row) {
    $$('#trNamesList .tr-name').forEach(function (r) { r.classList.remove('sel'); });
    if (row) row.classList.add('sel');
    TRS.selName = { en: en, zh: zh };
    trPaintLists(TRS.selName);
  }

  function trRender() {
    const d = TRS.data;
    if (!d) return;
    const pairs = d.pairs || [];
    $('#trEngineTag').textContent = d.cached ? '已缓存' : '';
    TRS.selName = null;
    trPaintLists(null);
    const terms = (d.terms || []).map(function (t) { return t.zh + '（' + t.en + '）'; }).join('、');
    const missed = (d.missed || []).map(function (t) { return t.zh + '（' + t.en + '）'; }).join('、');
    let foot = terms
      ? '术语命中：' + esc(terms)
      : '没命中术语库。人名地名可在右侧「本块名词」里点「入库」，入库后点「重新译」。';
    if (missed) foot += '<br><span class="tr-missed">漏译未出现：' + esc(missed) + '（模型多半音译成了别的字，可在译文里直接改）</span>';
    if (d.xl && d.xl.mode) {
      const note = d.xl.mode === 'tail'
        ? '这段没写完、下一页接着写：已连同下一页开头拼成整句送模型，淡色那几行是下一页的部分。'
        : '这是上一页那段的下半句：已和上一页末段拼成整句一起翻译，淡色那几行是上一页的部分。';
      foot = '<span class="tr-xl">跨页同段 · P' + (d.xl.page + 1) + '</span> ' + esc(note) + '<br>' + foot;
    }
    $('#trFoot').innerHTML = foot;
    trRenderNames(d.names || []);
  }

  /* 本块名词（在译文右侧）：待入库的排前面，已入库的可折叠 */
  function trNameRow(n, i) {
    const done = !!n.in_glossary;
    return '<div class="tr-name' + (done ? ' in-db' : '') + '" data-i="' + i + '">'
      + '<input class="tr-name-zh" type="text" value="' + esc(n.zh || '') + '" spellcheck="false" placeholder="中文">'
      + '<span class="tr-name-en">' + esc(n.en || '') + '</span>'
      + (done
          ? '<span class="tr-name-tag">库内</span>'
          : '<button class="mini-btn tr-name-add" data-i="' + i + '">入库</button>'
            + '<button class="icon-btn tr-name-skip" data-i="' + i + '" title="忽略这个词，以后不再当专名">✕</button>')
      + '</div>';
  }

  function trRenderNames(names) {
    const box = $('#trNames');
    const list = $('#trNamesList');
    if (!box || !list) return;
    TRS.names = names || [];
    if (!TRS.names.length) {
      box.hidden = true;
      list.innerHTML = '';
      return;
    }
    box.hidden = false;
    const outDb = [], inDb = [];
    TRS.names.forEach(function (n, i) {
      (n.in_glossary ? inDb : outDb).push({ n: n, i: i });
    });
    let html = '';
    if (outDb.length) {
      html += '<div class="tr-name-sec">待入库 ' + outDb.length + '</div>'
        + outDb.map(function (x) { return trNameRow(x.n, x.i); }).join('');
    } else {
      html += '<div class="tr-name-empty">本块专名都已在术语库里</div>';
    }
    if (inDb.length) {
      html += '<button class="tr-name-fold" id="trNamesFold">已入库 ' + inDb.length
        + '<span class="tr-name-fold-ic">' + (TRS.namesFold ? '▸' : '▾') + '</span></button>';
      if (!TRS.namesFold) {
        html += inDb.map(function (x) { return trNameRow(x.n, x.i); }).join('');
      }
    }
    list.innerHTML = html;
    if ($('#trNamesFold')) {
      $('#trNamesFold').onclick = function () {
        TRS.namesFold = !TRS.namesFold;
        trRenderNames(TRS.names);
      };
    }
    $$('#trNamesList .tr-name-add').forEach(function (btn) {
      btn.onclick = function () {
        const i = +btn.dataset.i;
        const row = btn.closest('.tr-name');
        const zh = (row.querySelector('.tr-name-zh').value || '').trim();
        if (!zh) { toast('先填中文名'); row.querySelector('.tr-name-zh').focus(); return; }
        trNameAdd(TRS.names[i].en, zh, btn, row);
      };
    });
    $$('#trNamesList .tr-name-skip').forEach(function (btn) {
      btn.onclick = function () {
        const i = +btn.dataset.i;
        trNameSkip(TRS.names[i].en, btn.closest('.tr-name'));
      };
    });
    // 点一行 = 在原文/译文里定位（点输入框、按钮不算）
    $$('#trNamesList .tr-name').forEach(function (row) {
      row.onclick = function (e) {
        if (e.target.closest('input,button')) return;
        const n = TRS.names[+row.dataset.i];
        if (!n) return;
        const zh = (row.querySelector('.tr-name-zh').value || '').trim();
        trLocateName(n.en, zh, row);
      };
    });
    // 回车 = 入库
    $$('#trNamesList .tr-name-zh').forEach(function (inp) {
      inp.onkeydown = function (e) {
        if (e.key !== 'Enter') return;
        const row = inp.closest('.tr-name');
        const btn = row.querySelector('.tr-name-add');
        if (btn) btn.click();
      };
    });
  }

  async function trNameAdd(en, zh, btn, row) {
    if (btn) { btn.disabled = true; btn.textContent = '写入中…'; }
    try {
      await api('/api/glossary/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zh: zh, en: en })
      });
      if (btn) {
        const tag = document.createElement('span');
        tag.className = 'tr-name-tag';
        tag.textContent = '库内';
        btn.replaceWith(tag);
      }
      if (row) row.classList.add('in-db');
      if (TRS.data && TRS.data.names) {
        TRS.data.names.forEach(function (n) { if (n.en === en) { n.zh = zh; n.in_glossary = true; } });
      }
      toast('已入库：' + zh + '（' + en + '）');
      if (typeof glLoad === 'function') glLoad();
      await trSyncTerms(zh, en);
    } catch (e) {
      toast('入库失败：' + (e.message || ''));
      if (btn) { btn.disabled = false; btn.textContent = '入库'; }
    }
  }

  async function trNameSkip(en, row) {
    try {
      await api('/api/name/skip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ en: en, skip: true })
      });
      if (row) row.remove();
      if (TRS.data && TRS.data.names) {
        TRS.data.names = TRS.data.names.filter(function (n) { return n.en !== en; });
        if (!TRS.data.names.length) trRenderNames([]);
      }
      toast('已忽略「' + en + '」· 下次翻译不再当专名');
    } catch (e) {
      toast('忽略失败：' + (e.message || ''));
    }
  }

  function trHi(i) {
    $$('#trWin .tr-sent').forEach(function (el) {
      el.classList.toggle('on', +el.dataset.si === i);
    });
  }

  (function bindTrDrag() {
    const head = $('#trHead');
    if (!head) return;
    let on = false, sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('mousedown', function (e) {
      if (e.target.closest('button, select, input')) return;   /* 别把下拉框当拖拽把手 */
      const w = trWin();
      if (!w) return;
      const r = w.getBoundingClientRect();
      on = true; sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      e.preventDefault();
    });
    window.addEventListener('mousemove', function (e) {
      if (!on) return;
      const w = trWin();
      w.style.left = Math.max(0, ox + e.clientX - sx) + 'px';
      w.style.top = Math.max(0, oy + e.clientY - sy) + 'px';
      w.style.right = 'auto';
      w.style.bottom = 'auto';
    });
    window.addEventListener('mouseup', function () { on = false; });
  })();

  (function bindTrEngineSel() {
    const sel = $('#trEngineSel');
    if (!sel) return;
    sel.onchange = async function () {
      const id = sel.value;
      if (!id) { trLoadEngines(); return; }
      const op = sel.options[sel.selectedIndex];
      const label = op ? op.textContent : id;
      sel.disabled = true;
      try {
        const d = await api('/api/settings', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ translate_engine: id })
        });
        state.settings = (d && d.settings) || Object.assign({}, state.settings, { translate_engine: id });
        toast('已切到「' + label + '」，正在重新译');
        await trFetch(true);
        await trLoadEngines();
      } catch (e) {
        toast('切换引擎失败：' + e.message, 4000);
        await trLoadEngines();
      } finally {
        sel.disabled = false;
      }
    };
  })();

  async function glLoad() {
    try {
      const d = await api('/api/glossary');
      GLS.entries = d.entries || [];
      GLS.enOnly = d.en_only || [];
      glRender();
    } catch (e) {
      toast('术语表读取失败：' + e.message, 3000);
    }
  }

  /* 一行＝一条术语：双语条目和「只有英文」的单语条目排在一起。
     key 用 #中文名 / @英文写法，编辑、删除都按这个 key 找，
     因为单语条目没有中文名，光靠 zh 认不出是哪一条。 */
  function glRows() {
    const rows = GLS.entries.map(function (e) {
      return { zh: e.zh || '', en: e.en || [], note: e.note || '', enOnly: false, key: '#' + (e.zh || '') };
    });
    (GLS.enOnly || []).forEach(function (v) {
      rows.push({ zh: '', en: [v], note: '', enOnly: true, key: '@' + v });
    });
    return rows;
  }

  function glRender() {
    const box = $('#glList');
    if (!box) return;
    const kwEl = $('#glSearch');
    const kw = ((kwEl && kwEl.value) || '').trim().toLowerCase();
    const list = glRows().filter(function (r) {
      if (!kw) return true;
      if (String(r.zh).toLowerCase().indexOf(kw) >= 0) return true;
      return (r.en || []).some(function (v) { return String(v).toLowerCase().indexOf(kw) >= 0; });
    });
    const size = Math.max(5, parseInt(GLS.size, 10) || 20);
    const pages = Math.max(1, Math.ceil(list.length / size));
    if (GLS.page > pages - 1) GLS.page = pages - 1;
    if (GLS.page < 0) GLS.page = 0;
    const start = GLS.page * size;
    const slice = list.slice(start, start + size);
    box.innerHTML = slice.length
      ? slice.map(function (r, i) {
        const editing = GLS.editing === r.key;
        if (editing) {
          return '<div class="gl-item editing" data-key="' + esc(r.key) + '">'
            + '<span class="gl-no">' + (start + i + 1) + '.</span>'
            + '<input class="set-input gl-e-zh" value="' + esc(r.zh) + '" placeholder="中文名（可留空：只填英文＝单语术语）">'
            + '<input class="set-input gl-e-en" value="' + esc((r.en || []).join(', ')) + '" placeholder="英文写法，逗号分隔">'
            + '<button class="mini-btn primary" data-act="save">保存</button>'
            + '<button class="mini-btn" data-act="cancel">取消</button>'
            + '</div>';
        }
        const head = r.enOnly
          ? '<b>' + esc(r.en.join(' / ')) + '</b><span class="gl-tag">仅英文 · 只在正文里加粗</span>'
          : '<b>' + esc(r.zh) + '</b><span class="gl-en">' + esc((r.en || []).join(' / ') || '（未填英文）') + '</span>';
        return '<div class="gl-item' + (r.enOnly ? ' gl-enonly' : '') + '" data-key="' + esc(r.key) + '"><div class="gl-main"><span class="gl-no">' + (start + i + 1) + '.</span>' + head + '</div>'
          + '<div class="gl-acts"><button class="mini-btn" data-act="edit" title="修改这条">编辑</button>'
          + '<button class="mini-btn danger" data-act="del" title="删除这条">删除</button></div></div>';
      }).join('')
      : '<div class="gl-empty">' + (kw ? '没有匹配的条目。' : '还没有条目。上面填中文名和英文写法就能加；只填英文也算一条（只在正文里加粗，不改译文）。') + '</div>';
    box.scrollTop = 0;
    $$('#glList [data-act]').forEach(function (b) {
      b.onclick = function () {
        const row = b.closest('.gl-item');
        const key = row ? row.dataset.key : '';
        const act = b.dataset.act;
        if (act === 'del') return glDel(key);
        if (act === 'edit') { GLS.editing = key; glRender(); return; }
        if (act === 'cancel') { GLS.editing = null; glRender(); return; }
        if (act === 'save') return glSaveEdit(row, key);
      };
    });
    if (GLS.editing) {
      const row = box.querySelector('.gl-item.editing');
      const zhEl = row && row.querySelector('.gl-e-zh');
      const enEl = row && row.querySelector('.gl-e-en');
      [zhEl, enEl].forEach(function (inp) {
        if (!inp) return;
        inp.onkeydown = function (ev) {
          if (ev.key === 'Enter') { ev.preventDefault(); glSaveEdit(row, GLS.editing); }
          if (ev.key === 'Escape') { GLS.editing = null; glRender(); }
        };
      });
      if (zhEl) { zhEl.focus(); zhEl.select(); }
    }
    if ($('#glPageInfo')) $('#glPageInfo').textContent = (GLS.page + 1) + ' / ' + pages;
    const prev = $('#glPrev'), next = $('#glNext');
    if (prev) prev.disabled = GLS.page <= 0;
    if (next) next.disabled = GLS.page >= pages - 1;
    if ($('#glStat')) $('#glStat').textContent = list.length + ' 条' + (kw ? '（筛选中）' : '');
  }

  async function glAdd() {
    const zh = ($('#glZh').value || '').trim();
    const en = ($('#glEn').value || '').trim();
    if (!zh && !en) { toast('中文名和英文写法至少填一个'); $('#glZh').focus(); return; }
    try {
      const d = await api('/api/glossary/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zh: zh, en: en })
      });
      GLS.entries = d.entries || [];
      GLS.enOnly = d.en_only || [];
      glRender();
      $('#glZh').value = '';
      $('#glEn').value = '';
      const cf = d.conflicts || [];
      if (cf.length) {
        toast('已保存；' + cf.length + ' 个英文写法已被「' + cf[0].owner + '」占用，没重复加', 3200);
      } else if (!zh) {
        toast('已存成「仅英文」的单语术语：正文里命中的地方会加粗，不参与译文替换', 3600);
      } else {
        toast('已保存', 3200);
      }
      if (zh) await trSyncTerms(zh, en);
    } catch (e) {
      toast('保存失败：' + e.message, 3600);
    }
  }

  async function glSaveEdit(row, oldKey) {
    if (!row) { GLS.editing = null; glRender(); return; }
    const zhEl = row.querySelector('.gl-e-zh');
    const enEl = row.querySelector('.gl-e-en');
    const zh = ((zhEl && zhEl.value) || '').trim();
    const ens = ((enEl && enEl.value) || '').split(/[;,|，；、／/]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!zh && !ens.length) { toast('中文名和英文写法至少填一个'); if (zhEl) zhEl.focus(); return; }
    const old = glRows().filter(function (r) { return r.key === oldKey; })[0] || null;
    const wasEnOnly = !!(old && old.enOnly);
    const oldZh = old ? old.zh : '';
    let entriesNext = GLS.entries.slice();
    let enOnlyNext = (GLS.enOnly || []).slice();
    if (wasEnOnly) {
      enOnlyNext = enOnlyNext.filter(function (v) { return v !== (old.en || [])[0]; });
      if (zh) entriesNext.push({ zh: zh, en: ens, note: (old && old.note) || '' });
      else enOnlyNext = enOnlyNext.concat(ens);
    } else if (!zh) {
      /* 中文名清空了：这条就从双语降成「仅英文」的单语术语 */
      entriesNext = entriesNext.filter(function (e) { return e.zh !== oldZh; });
      enOnlyNext = enOnlyNext.concat(ens);
    } else {
      entriesNext = entriesNext.map(function (e) {
        return e.zh === oldZh ? { zh: zh, en: ens, note: e.note || '' } : e;
      });
    }
    try {
      const d = await api('/api/glossary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: entriesNext, en_only: enOnlyNext })
      });
      GLS.entries = d.entries || entriesNext;
      GLS.enOnly = d.en_only || enOnlyNext;
      GLS.editing = null;
      glRender();
      const cf = d.conflicts || [];
      if (cf.length) {
        toast('已保存；「' + cf[0].en + '」已被「' + cf[0].owner + '」占用，没绑到这条', 3600);
        return;
      }
      toast(zh ? '已保存修改' : '已保存：这条现在是「仅英文」的单语术语，正文里照样加粗，不改译文', 3600);
      /* 改了术语就问一句：旧译文要不要按新术语重译（本书 / 全部文档 / 不同步） */
      /* 改了术语：本书里已经有译文、命中了它的段落立刻按新术语重译（旧写法也算命中） */
      await trSyncTerms(zh, ens, { mode: 'edit', oldEn: (old && old.en) || [] });
    } catch (e) {
      toast('保存失败：' + e.message, 3600);
    }
  }

  async function glDel(key) {
    const old = glRows().filter(function (r) { return r.key === key; })[0] || null;
    if (!old) { GLS.editing = null; glRender(); return; }
    const label = old.enOnly ? (old.en || []).join(' / ') : old.zh;
    /* 用站内确认框，别用原生 window.confirm：原生框样式不一致，
       在嵌入/自动化环境里还会把整页挂住 */
    const ok = await askConfirm({
      title: '删除术语',
      text: old.enOnly
        ? '删除「' + label + '」？删掉后正文里就不再给它加粗了。'
        : '删除「' + label + '」？删掉后这条不再参与译文里的术语对照。',
      ok: '删除', danger: true
    });
    if (!ok) return;
    try {
      const body = old.enOnly ? { en: (old.en || [])[0] } : { zh: old.zh };
      const d = await api('/api/glossary/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      GLS.entries = d.entries || [];
      GLS.enOnly = d.en_only || [];
      glRender();
      toast('已删除');
      /* 术语删了，旧译文里那个中文名也得跟着消失：命中过它的段落重译一遍 */
      const wasEns = (old.en || []).slice();
      if (wasEns.length) {
        try { await trSyncTerms('', wasEns, { mode: 'del' }); } catch (e) { }
      }
    } catch (e) {
      toast('删除失败：' + e.message, 3600);
    }
  }

  (function bindTrUI() {
            if ($('#btnGlAdd')) $('#btnGlAdd').onclick = glAdd;
    if ($('#glSearch')) $('#glSearch').oninput = function () { GLS.page = 0; glRender(); };
    if ($('#glPrev')) $('#glPrev').onclick = function () { if (GLS.page > 0) { GLS.page--; glRender(); } };
    if ($('#glNext')) $('#glNext').onclick = function () { GLS.page++; glRender(); };
    if ($('#glPageSize')) {
      let ps = 20;
      try { ps = parseInt(localStorage.getItem('glsize') || '20', 10) || 20; } catch (e) { ps = 20; }
      GLS.size = ps;
      const sel = $('#glPageSize');
      if ([].some.call(sel.options, o => +o.value === ps)) sel.value = String(ps);
      sel.onchange = function () {
        GLS.size = parseInt(sel.value, 10) || 20;
        GLS.page = 0;
        try { localStorage.setItem('glsize', String(GLS.size)); } catch (e) { /* 忽略 */ }
        glRender();
      };
    }
    if ($('#trClose')) $('#trClose').onclick = function () { trWin().hidden = true; };
    trLinkScroll();                        /* 原文 / 译文两列滚动联动，只绑一次 */
    if ($('#trStar')) $('#trStar').onclick = function () {
      if (!TRS.blockId) return toast('还没打开哪一块的译文');
      toggleStar(state.page, TRS.blockId, !starHas(state.page, TRS.blockId));
    };
    if ($('#trTv')) $('#trTv').onclick = function () {
      const k = this.dataset.key;
      if (!TRS.blockId || !k) return toast('这一块没有坐标，单独标不了', 3000);
      markTrv([k], !this.classList.contains('on'));
    };
  if ($('#trWide')) $('#trWide').onclick = function () { trSetCompact(!TRS.compact); };
    if ($('#trRetry')) $('#trRetry').onclick = function () {
    trSetCompact(false);          /* 重新译要能对照原文、能入库名词，所以展开三栏 */
    trFetch(true);
  };
    if ($('#glZh')) $('#glZh').onkeydown = function (e) {
      if (e.key === 'Enter') $('#glEn').focus();
    };
    if ($('#glEn')) $('#glEn').onkeydown = function (e) {
      if (e.key === 'Enter') { e.preventDefault(); glAdd(); }
    };
    glLoad();  /* 进页面先载一次术语表缓存（正文/译文加粗等共用） */
  })();
})();

/* ================ 多关键词检索页（「已锁定」行的 🔍 关键词） ================
   目的：几个关键词任一命中，就把全书的块全列出来；逐条看过、译完之后
   导出与「星标 PDF」完全同款的 PDF。也可以「没检查，直接自动翻译导出」，但要先警告。 */
const KW = { file: '', name: '', pages: 0, raw: '', kws: [], items: [],
             /* scope：'' ＝ 只查当前这本书；文件夹 id ＝ 一次查完这个文件夹里的所有书 */
             scope: '', folderName: '', groups: [], pg: 1,
             viewed: new Set(), canExport: false, force: false,
             added: new Set(),   /* 本次开窗里刚入库的术语（id = 条目 uid ~中文名）：只有这些才给「取消入库」 */
             warn: new Map(),    /* 英文写法没绑上的：id → 说明 */
             sel: new Set(),     /* 勾选导出用：勾中的条目 uid；空集合＝不挑，导出全部 */
             trBusy: false,      /* 正在「翻译勾选的条目」 */
             filter: 'all',      /* 页签：all 全部 / todo 未译 */
             view: [],           /* 当前页签＋检索后真正显示的条目（翻页按它算） */
             edit: '' };         /* 正在就地编辑的那条术语 id，'' 表示没有 */

function kwEl(id) { return document.getElementById(id); }
/* 这次要导出的条目：勾了就只导勾中的，一条没勾就导全部（默认行为不变） */
function kwPick() {
  if (!KW.sel || !KW.sel.size) return KW.items.slice();
  return KW.items.filter(x => KW.sel.has(x.uid));
}
/* 一条检索结果的身份：同一个「页:块」在不同书里会重名，所以用「文件|页:块」当唯一号 */
function kwTagItems(items, fid, fname, pages) {
  (items || []).forEach(it => {
    it.file = it.file || it.fid || fid || '';
    it.fname = it.fname || fname || '';
    if (!it.pages) it.pages = pages || 0;
    it.uid = it.file + '|' + it.key;
  });
  return items || [];
}
function kwFindById(id) { return KW.items.find(x => x.uid === id) || null; }
function kwIsFolder() { return !!KW.scope; }               /* 范围＝某个文件夹时才是「多文件检索」 */
function kwFolderId() { return KW.scope === '__none__' ? '' : KW.scope; }
function kwFolderName(id) {
  if (!id) return '未分类';
  const fo = (state.folders || []).find(x => String(x.id) === String(id));
  return fo ? fo.name : id;
}
/* 顶栏「范围」下拉：当前文件 + 未分类 + 各个文件夹（等于把「文件夹检索」搬进来） */
function kwScopeOpts() {
  const sel = kwEl('kwScope');
  if (!sel) return;
  const counts = liveCounts();
  const folds = (state.folders || []).filter(x => !x.archived);
  const noneN = state.files.filter(f => !isArchived(f) && !f.folder).length;
  const nm = ((state.files || []).find(x => x.id === state.current) || {}).name || '—';
  sel.innerHTML = `<option value="">📄 当前文件 · ${esc(String(nm).replace(/\.pdf$/i, ''))}</option>`
    + `<option value="__none__">🗂 未分类（${noneN} 个文件）</option>`
    + folds.map(fo => `<option value="${esc(fo.id)}">🗂 ${esc(fo.name)}（${counts[fo.id] || 0} 个文件）</option>`).join('');
}
function kwTitlePaint() {
  const el = kwEl('kwFile');
  if (!el) return;
  el.textContent = kwIsFolder()
    ? `🗂 ${KW.folderName || '未分类'}（${KW.fileCount || 0} 个文件）`
    : (KW.name || '—');
}

function kwOpen() {
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  KW.file = state.current;
  KW.name = (state.files.find(x => x.id === state.current) || {}).name || '';
  KW.pages = (state.result.pages || []).length;
  KW.scope = ''; KW.groups = []; KW.fileCount = 0; KW.pg = 1;   /* 每次开窗都回到「当前文件」，不乱查 */
  kwScopeOpts();
  const sel = kwEl('kwScope'); if (sel) sel.value = '';
  kwTitlePaint();
  kwEl('kwMask').hidden = false;
  winOpen('kw');
  ensureWords();               /* 术语词表：原文/译文里命中的词加粗 */
  kwRender();
  setTimeout(() => { try { kwEl('kwInput').focus(); } catch (e) { } }, 60);
}

/* 左侧「结果内搜索」回车 → 打开同一个检索面板并带上关键词：
   空格/逗号/顿号分隔的多个词都能一次命中，版式与「多关键词检索」完全一致 */
function openKwWith(q) {
  if (!state.current || !state.result) return toast('先选择一个已解析的文件');
  kwOpen();
  const inp = kwEl('kwInput');
  inp.value = String(q || '');
  if (!inp.value.trim()) {
    /* 空着回车也要清干净，不能把上一次的命中留在面板里 */
    KW.raw = ''; KW.kws = []; KW.items = [];
    kwRender();
    return toast('先输入关键词（多个用「，」「、」「。」分隔），回车或点「检索」', 2800);
  }
  try { searchHistAdd(inp.value.trim()); } catch (e) { }
  kwSearch();
}

function kwClose() { kwEl('kwMask').hidden = true; }

/* 命中词高亮：先按关键词切，再逐段转义，避免把原文里的尖括号当标签 */
function kwHl(text, kws) {
  const s = String(text || '');
  const ks = (kws || []).filter(Boolean);
  if (!ks.length) return esc(s);
  const safe = ks.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                          .replace(/[\s\-–—_·]+/g, '[\\s\\-–—_·]*'));   /* 词内空格/连字符按柔性空格匹配 */
  let re;
  try { re = new RegExp('(' + safe.join('|') + ')', 'ig'); } catch (e) { return esc(s); }
  let out = '', last = 0, m;
  while ((m = re.exec(s))) {
    if (m.index > last) out += esc(s.slice(last, m.index));
    out += '<mark class="kw-hit">' + esc(m[0]) + '</mark>';
    last = m.index + m[0].length;
    if (!m[0].length) re.lastIndex++;
  }
  return out + esc(s.slice(last));
}

function kwTerms(it) {
  return termRows(it, it.uid, KW.added, KW.edit, KW.warn);
}

/* 术语/专名行：星标清单与多关键词检索共用同一套版面与交互——
   点中文名就地改（回车＝保存+入库+重译这一块，Esc 取消）；未入库给「入库」；
   本次刚点过「入库」的给「取消入库」。两窗各自的点击处理器按 data-kw / data-act 认领。 */
function termRows(it, key, added, edit, warn) {
  const out = [], done = new Set();
  /* 先扫一遍：同一个中文名可能同时出现在 terms 和 names 里，
     terms 那份常常不带「已入库」标记，所以按中文名汇总「只要有标就算在库」 */
  const marked = new Set();
  [...(it.terms || []), ...(it.names || [])].forEach(t => {
    const raw = String(t);
    if (!/已入库/.test(raw)) return;
    const base = raw.replace(/(\s*·\s*已入库)+/g, '').trim();
    const mm = base.match(/^(.+?)（(.+?)）$/);
    marked.add(((mm ? mm[1] : base) || '').replace(/\s+/g, '').toLowerCase());
  });
  const all = [...(it.terms || []).map(t => t), ...(it.names || []).map(n => n)];
  all.forEach(t => {
    const raw = String(t);
    const s = raw.replace(/(\s*·\s*已入库)+/g, '').trim();
    const m = s.match(/^(.+?)（(.+?)）$/);
    const zh = m ? m[1] : s;
    const tag = zh.replace(/\s+/g, '').toLowerCase();
    if (!tag || done.has(tag)) return;
    done.add(tag);
    const inDb = marked.has(tag);
    if (!m) { out.push(`<span class="sw-term">${esc(s)}</span>`); return; }
    const en = m[2].trim();
    const id = key + '~' + tag;
    const justAdded = added && added.has(id);
    /* 编辑态：只有两个输入框，改好回车就保存（Esc 取消），不放按钮 */
    if (edit === id) {
      out.push(`<span class="sw-termwrap editing" data-id="${esc(id)}" data-key="${esc(key)}" data-zh="${esc(zh)}">`
        + `<input class="sw-tedit sw-tedit-zh" value="${esc(zh)}" placeholder="中文名" title="中文名：回车保存，Esc 取消">`
        + `<input class="sw-tedit sw-tedit-en" value="${esc(en)}" placeholder="英文写法" title="英文写法：多个用「，」「/」隔开都行；回车保存，Esc 取消">`
        + '</span>');
      return;
    }
    const btns = [];
    if (!inDb) {
      /* 未入库：文字本身就能点开改，不再另放一颗「编辑」钮 */
      btns.push(`<button class="mini-btn sw-add" data-kw="kgl" data-act="gl" data-key="${esc(key)}" data-id="${esc(id)}" data-zh="${esc(zh)}" data-en="${esc(en)}" title="把「${esc(zh)}（${esc(en)}）」写进术语库，以后翻译会照着用">入库</button>`);
    } else if (justAdded) {
      /* 只有本次刚点过「入库」的才给撤销；本来就在库里的不给，免得误删积累的译名 */
      btns.push(`<button class="mini-btn sw-del" data-kw="kglrm" data-act="glrm" data-key="${esc(key)}" data-id="${esc(id)}" data-zh="${esc(zh)}" data-en="${esc(en)}" title="撤销刚才这次入库（只对本次新加的生效，已译好的译文不会回滚）">取消入库</button>`);
    }
    const chipCls = inDb ? 'sw-term' : 'sw-term sw-term-edit';
    const chipAttr = inDb ? '' : ` data-kw="kgledit" data-act="gledit" data-key="${esc(key)}" data-id="${esc(id)}" data-zh="${esc(zh)}" data-en="${esc(en)}" title="点这段文字就能改中文名 / 英文写法：回车 = 保存 + 入库 + 重译这一块（Esc 取消）"`;
    out.push('<span class="sw-termwrap"><span class="' + chipCls + '"' + chipAttr + '>' + esc(zh) + '（' + esc(en) + '）</span>'
      + '<span class="sw-tga">' + (inDb ? '<span class="sw-indb">已入库</span>' : '')
      + ((inDb && warn && warn.get(id)) ? `<span class="sw-warn" title="${esc(warn.get(id))}">⚠ 英文没绑上</span>` : '')
      + btns.join('') + '</span></span>');
  });
  return out.length ? '<div class="sw-terms">' + out.join('') + '</div>' : '';
}

/* 改一条术语的中文名 / 英文写法（就地重写卡片上的那串「中文（EN）」） */
function kwTermReplace(key, oldZh, zh, en) {
  const it = kwFindById(key);
  if (!it) return;
  const oldTag = String(oldZh || '').replace(/\s+/g, '').toLowerCase();
  const fix = s => {
    const raw = String(s);
    const inD = /已入库/.test(raw);
    const base = raw.replace(/(\s*·\s*已入库)+/g, '').trim();
    const mm = base.match(/^(.+?)（(.+?)）$/);
    const z = (mm ? mm[1] : base).replace(/\s+/g, '').toLowerCase();
    if (!oldTag || z !== oldTag) return s;
    return zh + '（' + en + '）' + (inD ? ' · 已入库' : '');
  };
  it.terms = (it.terms || []).map(fix);
  it.names = (it.names || []).map(fix);
}

function kwFocusEdit() {
  const el = document.querySelector('#kwList .sw-termwrap.editing .sw-tedit-zh');
  if (!el) return;
  try { el.focus(); el.select(); } catch (e) { }
}

/* 回车 = 改词 + 自动入库 + 立刻重译这一块。只改名不入库、或入库了不重译，
   卡片上的③翻译内容和术语行都还是老样子，看着就像「改了没用」 */
async function kwSaveEdit(key, box) {
  box = box || document.querySelector('#kwList .sw-termwrap.editing');
  if (!box) return;
  const zh = (box.querySelector('.sw-tedit-zh') || {}).value || '';
  const en = (box.querySelector('.sw-tedit-en') || {}).value || '';
  const z = zh.trim(), e = en.trim();
  if (!z) return toast('中文名不能空：它就是术语库的主键', 3000);
  if (!e) return toast('英文写法不能空，不然翻了也套不上', 3000);
  const it = kwFindById(key);
  const oldId = key + '~' + (box.dataset.zh || '');
  const id = key + '~' + z;
  if (oldId !== id) KW.added.delete(oldId);
  kwTermReplace(key, box.dataset.zh || '', z, e);
  KW.edit = '';
  kwCardRefresh(key);
  toast('已改：' + z + '（' + e + '）· 正在入库并重译这一块…', 3000);
  const ok = await kwAddTerm(key, z, e, id, null, true);
  if (!ok) return;
  await kwTranslate(key, true, '已改并入库：' + z + '（' + e + '）· 这一块已按新译名重译');
}

/* 只重画这一张卡片：清单不整页重排，滚动位置和别的卡片都不跳动
   （之前每次入库整页重画 + 自动滚，紧接着再点别的「入库」常常点空） */
function kwCardRefresh(key) {
  const list = kwEl('kwList');
  const it = kwFindById(key);
  if (!list || !it) { kwRender(); return; }
  const el = list.querySelector('.sw-item[data-key="' + String(key).replace(/"/g, '\\"') + '"]');
  const box = document.createElement('div');
  box.innerHTML = kwItem(it);
  const fresh = box.firstElementChild;
  if (!el || !fresh) { kwRender(); return; }
  const y0 = el.getBoundingClientRect().top;
  el.replaceWith(fresh);
  const y1 = fresh.getBoundingClientRect().top;
  if (Math.abs(y1 - y0) > 1) { list.scrollTop += (y1 - y0); }   /* 高度变了也把视野按住 */
  fresh.classList.add('flash');
  setTimeout(() => { try { fresh.classList.remove('flash'); } catch (e) { } }, 1100);
}

/* 就地入库 / 取消入库：只改这一条卡片上的标记，不整页重拉 */
function kwTermMark(key, zh, on) {
  const it = kwFindById(key);
  if (!it) return;
  const tag = String(zh || '').replace(/\s+/g, '').toLowerCase();
  const mark = s => {
    const raw = String(s).replace(/(\s*·\s*已入库)+/g, '').trim();
    const mm = raw.match(/^(.+?)（(.+?)）$/);
    const z = (mm ? mm[1] : raw).replace(/\s+/g, '').toLowerCase();
    if (!tag || z !== tag) return s;
    return on ? raw + ' · 已入库' : raw;
  };
  it.terms = (it.terms || []).map(mark);
  it.names = (it.names || []).map(mark);
}

function kwScrollTo(key) {
  const list = kwEl('kwList');
  const el = list && list.querySelector('.sw-item[data-key="' + String(key).replace(/"/g, '\\"') + '"]');
  if (!el) return;
  try { el.scrollIntoView({ block: 'center' }); } catch (e) { }
  el.classList.add('flash');
  setTimeout(() => { try { el.classList.remove('flash'); } catch (e) { } }, 1200);
}

async function kwAddTerm(key, zh, en, id, btn, silent) {
  if (!zh || !en) return false;
  if (btn) { btn.disabled = true; btn.textContent = '写入中…'; }
  try {
    const d = await api('/api/glossary/add', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zh: zh, en: en }) });
    const cf = (d && d.conflicts) || [];
    const wid = id || (key + '~' + String(zh).replace(/\s+/g, '').toLowerCase());
    if (cf.length) KW.warn.set(wid, '「' + cf[0].en + '」已被「' + cf[0].owner + '」占用，这次只存了中文名。点中文名换个英文写法再回车');
    else KW.warn.delete(wid);
    kwTermMark(key, zh, true);
    if (id) KW.added.add(id);
    kwCardRefresh(key);
    if (!silent) {
      toast(cf.length
        ? `已入库：${zh}；但「${cf[0].en}」已被「${cf[0].owner}」占用，英文写法没绑上。点中文名换个英文写法重填即可`
        : `已入库：${zh}（${en}）`, cf.length ? 5600 : 3200);
    }
    if (typeof glLoad === 'function') glLoad();
    if (!silent) await trSyncTerms(zh, cf.length ? '' : en);
    return true;
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '入库'; }
    toast('入库失败：' + (e.message || ''), 3800);
    return false;
  }
}

/* 取消入库：只对「本次刚加的」开放（卡片上也只有这种才出按钮）。
   撤销自己刚做的一步，不再弹确认框，点错再点一次「入库」就回来了 */
async function kwDelTerm(key, zh, en, id, btn) {
  if (!zh) return;
  if (btn) { btn.disabled = true; btn.textContent = '移除中…'; }
  try {
    await api('/api/glossary/delete', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zh: zh }) });
    kwTermMark(key, zh, false);
    if (id) KW.added.delete(id);
    KW.warn.delete(id || (key + '~' + String(zh).replace(/\s+/g, '').toLowerCase()));
    kwCardRefresh(key);
    toast('已取消入库：' + zh + '。要重新加回来点同一条的「入库」即可。', 3600);
    if (typeof glLoad === 'function') glLoad();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '取消入库'; }
    toast('取消失败：' + (e.message || ''), 3800);
  }
}

function kwItem(it) {
  const acts = [`<button class="mini-btn" data-kw="go" data-key="${esc(it.uid)}" title="跳到这一块：滚到眼前并用蓝框标出 10 秒">定位</button>`];
  if (it.needs_tr) {
    if (it.has_tr && it.needs_tr !== false) {
      acts.push(`<button class="mini-btn" data-kw="retr" data-key="${esc(it.uid)}" title="强制重译这一块（不吃缓存，改过术语后想刷新就用它）">重新翻译</button>`);
    } else {
      acts.push(`<button class="mini-btn primary" data-kw="tr" data-key="${esc(it.uid)}">翻译这条</button>`);
    }
  }
  acts.push(`<button class="mini-btn${it.starred ? ' starred' : ''}" data-kw="st" data-key="${esc(it.uid)}" title="${it.starred ? '点一下取消星标（进回收站，可找回）' : '加进星标清单，方便逐条核对、统一导出'}">${it.starred ? '★ 已星标' : '☆ 星标'}</button>`);
  /* 这个窗口不放「检查」；只留译文核实：有译文才给这颗钮，点一下变「已核实翻译」，整条变绿 */
  if (it.has_tr && it.needs_tr !== false) {
    acts.push(it.tv
      ? `<button class="mini-btn tv on" data-kw="tv" data-key="${esc(it.uid)}"
           title="这段译文已人工核实 —— 再点一下退回「未核实翻译」">✓ 已核实翻译</button>`
      : `<button class="mini-btn tv" data-kw="tv" data-key="${esc(it.uid)}"
           title="这段译文我核过了：点一下记成「已核实翻译」，整条变绿">未核实翻译</button>`);
  }
  const tags = [it.tv ? '<span class="sw-badge tvok">已核实翻译</span>'
                      : (it.has_tr ? '<span class="sw-badge kwnew">未核实翻译</span>' : '')];
  if (!it.needs_tr) tags.push('<span class="sw-badge zh">无需翻译</span>');
  else if (it.has_tr) tags.push('<span class="sw-badge ok">已译</span>');
  else tags.push('<span class="sw-badge todo">未译</span>');
  if ((it.hit || []).length) tags.push(`<span class="sw-badge kwhit">命中 ${esc(it.hit.join(' / '))}</span>`);
  if ((it.tr_hit || []).length) tags.push(`<span class="sw-badge kwhit trhit" title="这些词是在译文里命中的（原文里没有）">命中译文 ${esc(it.tr_hit.join(' / '))}</span>`);
  if (it.starred) tags.push('<span class="sw-badge goldstar">★ 已星标</span>');
  const trBody = it.trans
    ? `<p class="sw-txt">${kwHl(it.trans, KW.kws)}</p>`
    : (it.needs_tr ? '<p class="sw-none">还没译。看完这段原文再点「翻译这条」。</p>'
                   : '<p class="sw-none">这块本身是中文，不用翻译。</p>');
  const _bn = (it.fname || KW.name || '');
  const _bp = it.pages || KW.pages || 0;
  const src = `《${String(_bn).replace(/\.pdf$/i, '')}》· 第 ${it.page + 1} 页（共 ${_bp} 页）· 块 #${it.bid}`;
  return `
  <div class="sw-item${it.tv ? ' tv' : ''}${it.starred ? ' starred' : ''}${KW.sel.has(it.uid) ? ' sel' : ''}" data-key="${esc(it.uid)}">
    <div class="sw-head">
      <input type="checkbox" class="kw-chk" data-kw="sel" data-key="${esc(it.uid)}"${KW.sel.has(it.uid) ? ' checked' : ''}
             title="勾上＝只导出勾中的条目；一条都不勾＝导出全部">
      <b class="sw-page">P${it.page + 1}</b>
      <span class="sw-lb">${esc(it.label || 'text')}</span>
      ${tags.join('')}
      <span class="sw-spacer"></span>
      ${acts.join('')}
    </div>
    <div class="sw-cols">
      <div class="sw-col"><div class="sw-cap">② 识别原文</div><div class="sw-txt">${kwHl(it.text, KW.kws)}</div></div>
      <div class="sw-col"><div class="sw-cap">③ 翻译内容</div>${trBody}</div>
    </div>
    <div class="sw-bottom">
      <div class="sw-cell"><div class="sw-cap">④ 术语 / 专名</div>${kwTerms(it) || '<div class="sw-none">无</div>'}</div>
      <div class="sw-cell"><div class="sw-cap">⑤ 内容来源 · 页码</div><div class="sw-src">${esc(src)}</div></div>
    </div>
  </div>`;
}

/* ---------- 结果分页：50 条一页，可翻页 / 填页码跳转 ---------- */
const KW_PER = 50;
/* 「全部 / 未译」页签只是换看的角度：导出永远针对 KW.items（勾了就只导勾中的） */
function kwView() {
  const f = KW.filter || 'all';
  if (f === 'todo') return KW.items.filter(x => x.needs_tr && !x.has_tr);
  return KW.items;
}
function kwPageCount() { return Math.max(1, Math.ceil((KW.view || KW.items).length / KW_PER)); }
function kwClampPage() {
  const n = kwPageCount();
  KW.pg = Math.min(Math.max(1, parseInt(KW.pg, 10) || 1), n);
  return KW.pg;
}
function kwSliceHtml(start, end) {
  const view = KW.view || KW.items;
  const slice = view.slice(start, end);
  if (!(kwIsFolder() && (KW.groups || []).length)) return slice.map(it => kwItem(it)).join('');
  /* 多本书：按书分小段，跨页的那本组头标「（续）」 */
  const out = [];
  let last = null, block = null;
  slice.forEach(it => {
    if (it.file !== last) {
      const g = (KW.groups || []).find(x => String(x.id) === String(it.file)) || {};
      const cont = view.slice(0, start).some(x => x.file === it.file) ? '（续）' : '';
      block = document.createElement('div');
      block.className = 'fkw-fgroup';
      block.innerHTML = `<div class="fkw-fhead"><b>${esc(String(it.fname || g.name || '').replace(/\.pdf$/i, ''))}${cont}</b>`
        + `<span class="fkw-tag">${g.count || slice.filter(x => x.file === it.file).length} 条</span>`
        + `<span class="fkw-fn">共 ${g.pages || it.pages || 0} 页</span></div>`;
      out.push(block);
      last = it.file;
    }
    block.insertAdjacentHTML('beforeend', kwItem(it));
  });
  return out.map(b => b.outerHTML).join('');
}
function kwPaintPager(start, end, total) {
  const bar = kwEl('kwPager');
  if (!bar) return;
  bar.hidden = !total;
  if (!total) return;
  const pages = kwPageCount(), pg = kwClampPage();
  kwEl('kwPgTotal').textContent = pages;
  const no = kwEl('kwPgNo');
  if (no) { no.max = pages; if (document.activeElement !== no) no.value = pg; }
  kwEl('kwPgRange').textContent = `第 ${start + 1}–${end} 条 · 共 ${total} 条 · 每页 ${KW_PER} 条`;
  kwEl('kwPgFirst').disabled = pg <= 1;
  kwEl('kwPgPrev').disabled = pg <= 1;
  kwEl('kwPgNext').disabled = pg >= pages;
  kwEl('kwPgLast').disabled = pg >= pages;
}
function kwTurnPage(p) {
  KW.pg = p;
  kwRender();
  try { kwEl('kwList').scrollTop = 0; } catch (e) { }
}

function kwRender() {
  const list = kwEl('kwList');
  const keepTop = list ? list.scrollTop : 0;   /* 勾选/翻译重绘后不跳回顶部 */
  KW.view = kwView();
  const n = KW.view.length;                    /* 页签换的是「看到哪些」，翻页/编号都按这一份算 */
  const gate = kwEl('kwGate');
  const pg = kwClampPage();
  const start = (pg - 1) * KW_PER;
  const end = Math.min(n, start + KW_PER);
  if (!n) {
    const f = KW.filter || 'all';
    list.innerHTML = KW.items.length
      ? (f === 'todo' ? '<div class="sw-empty">没有未译的命中条目 —— 全都译过了</div>' : '')
      : (KW.raw
          ? '<div class="tg-loading">没有命中这组关键词（识别原文和已译内容都找过了）。换个说法、缩写或只留核心词再试一次。</div>'
          : '');
  } else {
    list.innerHTML = kwSliceHtml(start, end);
    try { list.scrollTop = keepTop; } catch (e) { }
    try { markTermsIn(list); } catch (e) { }   /* 命中术语的词加粗（和搜索词的黄底并存） */
  }
  kwPaintPager(start, end, n);
  kwPaintPick();
}

/* 勾选/取消勾选时只重算提示与按钮数字，不重建列表：
   免得滚动跳回顶部，也免得连续快速勾选时后几下点空 */
function kwPaintPick() {
  const n = KW.items.length;
  const gate = kwEl('kwGate');
  const pick = kwPick();                 /* 勾选了就只算勾中的那几条 */
  const np = pick.length;
  const seen = pick.filter(x => x.tv).length;
  const todo = pick.filter(x => x.needs_tr && !x.has_tr).length;
  kwEl('kwStat').textContent = n ? `${n} 条 · 已核实 ${KW.items.filter(x => x.tv).length}`
    + (KW.items.some(x => x.needs_tr && !x.has_tr) ? ` · 未译 ${KW.items.filter(x => x.needs_tr && !x.has_tr).length}` : '')
    : (KW.raw ? '0 条' : '—');
  KW.canExport = np > 0 && seen === np && todo === 0;
  /* 勾选栏：一条不勾＝导出全部（默认），勾了就只导勾中的 */
  const sbar = kwEl('kwSelBar');
  if (sbar) {
    sbar.hidden = !n;
    if (n) {
      kwEl('kwSelInfo').innerHTML = KW.sel.size
        ? `已勾 <b>${KW.sel.size}</b> 条 · 导出/进度只算这 ${KW.sel.size} 条（没勾的不会进 PDF）`
        : `共 <b>${n}</b> 条 · <b>一条都没勾＝导出全部</b>`;
      /* 勾了才出现的「翻译勾选的条目」 */
      const tb = kwEl('kwSelTr');
      if (tb) {
        const need = kwPick().filter(x => x.needs_tr && !x.has_tr).length;
        tb.hidden = !KW.sel.size;
        tb.disabled = !!KW.trBusy;
        tb.textContent = KW.trBusy ? '翻译中…'
          : (need ? `翻译勾选的条目（${need}）` : '翻译勾选的条目');
      }
      /* 勾了才出现的「核实勾选的译文」：只认真正勾中的，勾空绝不当「全部」 */
      const cb = kwEl('kwSelTv');
      if (cb) {
        const picked = KW.items.filter(x => KW.sel.has(x.uid));
        const yet = picked.filter(x => x.has_tr && x.needs_tr !== false && !x.tv).length;
        cb.hidden = !KW.sel.size;
        cb.disabled = !yet;
        cb.textContent = yet ? `核实勾选的译文（${yet}）` : '勾中的译文都核实了';
        cb.title = yet ? '把勾中的、已译还没核实的一条条标成「已核实翻译」（整条变绿）'
                       : '勾中的译文都已经是「已核实翻译」了';
      }
    }
  }
  /* 「全部 / 未译」页签（跟星标清单同一套） */
  if (kwEl('kwfAll')) kwEl('kwfAll').textContent = n;
  if (kwEl('kwfTodo')) kwEl('kwfTodo').textContent = KW.items.filter(x => x.needs_tr && !x.has_tr).length;
  if (kwEl('kwFilter')) {
    Array.prototype.forEach.call(kwEl('kwFilter').querySelectorAll('.swf'),
      b => b.classList.toggle('on', (b.dataset.f || 'all') === (KW.filter || 'all')));
  }
  let cls = 'starw-gate';
  if (!n) {
    gate.hidden = false;
    gate.textContent = kwIsFolder()
      ? '选好范围、填几个词再点「检索」：整个文件夹里任一命中都会列出来，能合成一个 PDF 导出。'
        : '输入关键词后点「检索」：命中的块会全部列在这里，逐条译完、核实译文后再导出。';
  } else if (KW.canExport) {
    gate.hidden = false;
    gate.textContent = KW.sel.size
      ? `勾中的 ${np} 条译文都核实过、都有译文了，可以导出（只排这 ${np} 条）。`
      : (kwIsFolder()
          ? `全部 ${n} 条译文都核实过、都有译文了，可以导出（一个 PDF 装下这个文件夹的结果）。`
          : `全部 ${n} 条译文都核实过、都有译文了，可以导出（版式与星标 PDF 一样：①原文截图 ②识别文字 ③翻译 ④术语 ⑤页码）。`);
  } else {
    cls += ' warn';
    gate.hidden = false;
    const head = KW.sel.size ? `勾中的 ${np} 条里` : '';
    gate.textContent = head + `还有 ${np - seen} 条译文没核实` + (todo ? `、${todo} 条没译文` : '')
      + (kwIsFolder() ? '。想先出稿，直接点「导出」，它会先问一次再整批自动翻译。'
                      : '。逐条翻译、核实译文；有相关术语，就编辑添加入库。');
  }
  gate.className = cls;
  const ex = kwEl('kwExport');
  ex.textContent = np ? `导出原文+识别文字+翻译+术语 PDF（${np}）` : '导出原文+识别文字+翻译+术语 PDF';
  ex.classList.toggle('off', !KW.canExport);
  ex.title = KW.canExport
    ? (kwIsFolder() ? '把这个文件夹检索到的全部内容导成一个 PDF：每行 ①原文截图 ②识别文字 ③翻译 ④术语'
                    : '导出与星标同款的 PDF：①原文截图 ②识别文字 ③翻译 ④术语（中文条目不出译文栏）')
    : '还有没核实译文 / 没译文的内容；要快就点「直接自动翻译导出」';
  kwEl('kwForce').classList.toggle('off', !n);
  kwEl('kwForce').textContent = KW.force && n ? '直接翻译中…' : '直接自动翻译导出（不准确）';
  kwEl('kwFoot').textContent = n
    ? (kwIsFolder()
        ? `文件 ${(KW.groups || []).filter(g => g.count).length} 个 · 关键词：${KW.kws.join(' / ')}`
        : `关键词：${KW.kws.join(' / ')}`)
    : '—';
}

/* 没识别完的文件：给一个「开始识别」，识别完自动接着检索（原「文件夹检索」里的那套） */
function kwShowUnparsed(list, fileCount) {
  const gate = kwEl('kwGate');
  if (!gate) return;
  gate.hidden = false;
  gate.innerHTML = `<div class="fkw-need">
    <div><b>这些文件还没识别，识别完才能检索</b>（共 ${fileCount} 个文件，其中 ${list.length} 个待识别）</div>
    <div class="fkw-need-list">${list.map(x => esc(x.name)).join('、')}</div>
    <button class="mini-btn primary" id="kwParse">开始识别这 ${list.length} 个</button>
  </div>`;
  kwEl('kwList').innerHTML = '';
  kwEl('kwStat').textContent = `待识别 ${list.length}`;
  kwEl('kwFoot').textContent = `文件 ${fileCount} 个 · 等识别完再检索`;
  const btn = kwEl('kwParse');
  if (!btn) return;
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = '已加入队列…';
    try {
      await api('/api/parse_batch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: list.map(x => x.id) })
      });
      toast('已开始识别，识别完会自动重新检索', 4000);
    } catch (e) { toast('加入识别队列失败：' + e.message, 5000); return; }
    kwPollParse(list.map(x => x.id));
  };
}
async function kwPollParse(ids) {
  const t0 = Date.now();
  while (Date.now() - t0 < 40 * 60 * 1000) {
    await new Promise(r => setTimeout(r, 3000));
    if (!kwEl('kwMask') || kwEl('kwMask').hidden) return;
    let done = 0;
    const running = [];
    for (const id of ids) {
      try {
        const s = await api('/api/status/' + id);
        const pct = (s.percent | 0);
        if (String(s.status) === 'done' || pct >= 100) done++;
        else running.push((s.stage || '排队'));
      } catch (e) { /* 单个失败不打断 */ }
    }
    const gate = kwEl('kwGate');
    if (gate && !gate.querySelector('#kwParse')) {
      gate.innerHTML = `<div class="fkw-need"><div><b>识别中 ${done} / ${ids.length}</b></div>
        <div class="fkw-need-list">${esc(running.slice(0, 3).join(' · ') || '正在处理…')}</div>
        <div class="fkw-need-tip">识别完成后会自动重新检索，不用管它。</div></div>`;
    }
    if (done >= ids.length) {
      toast('识别完成，正在重新检索…', 3000);
      await kwSearch();
      return;
    }
  }
  toast('识别用时较长，先去队列看看进度；识别完再点一次「检索」', 6000);
}

async function kwSearch() {
  const raw = kwEl('kwInput').value.trim();
  const sel = kwEl('kwScope');
  KW.scope = sel ? sel.value : '';
  KW.raw = raw;
  /* 分隔符跟后端一致：只认「，」「、」「。」「;」「/」和换行，空格算词内——
     不然「fuh chow」会被拆成 fuh + chow 两个词，高亮和命中就都散成半截了 */
  KW.kws = raw.split(/[，,、。;；|/\r\n]+/).map(s => s.trim()).filter(Boolean).slice(0, 20);
  if (!KW.kws.length) { KW.items = []; kwRender(); return toast('先输入关键词（多个用「，」「、」「。」分隔）', 2600); }
  const list = kwEl('kwList');
  if (kwIsFolder()) {
    const folder = kwFolderId();
    KW.folderName = kwFolderName(folder);
    KW.fileCount = 0;
    kwTitlePaint();
    list.innerHTML = '<div class="tg-loading">正在检索这个文件夹里的书…</div>';
    kwEl('kwStat').textContent = '检索中…';
    kwEl('kwFoot').textContent = `关键词：${KW.kws.join(' / ')}`;
    try {
      const r = await fetch('/api/kw/folder_search?folder=' + encodeURIComponent(folder)
        + '&kw=' + encodeURIComponent(raw));
      const d = await r.json();
      if (!r.ok) {
        if (d.unparsed) return kwShowUnparsed(d.unparsed, d.file_count || 0);
        throw new Error(d.error || '检索失败');
      }
      KW.fileCount = d.file_count || 0;
      KW.kws = d.kws || KW.kws;
      KW.groups = (d.files || []).filter(g => g.count);
      KW.items = [];
      (d.files || []).forEach(g => {
        (g.items || []).forEach(it => {
          it.file = g.id; it.fname = g.name; it.pages = g.pages;
          KW.items.push(it);
        });
        g.items = KW.items.filter(x => x.file === g.id);   /* 分组渲染直接用同一批对象 */
      });
      kwTagItems(KW.items, '', '', 0);
      KW.added = new Set(); KW.sel = new Set(); KW.edit = ''; KW.pg = 1;      /* 新一批结果从第 1 页看起 */
      kwTitlePaint();
      kwRender();
      toast(KW.items.length ? `命中 ${KW.items.length} 条（${KW.groups.length} 个文件）· 逐条核对、译完再导出` : '这组关键词在这个文件夹里没有命中', 3400);
    } catch (e) {
      KW.items = []; KW.groups = [];
      list.innerHTML = '<div class="tg-loading">检索失败：' + esc(e.message || '') + '</div>';
      kwEl('kwStat').textContent = '失败';
    }
    return;
  }
  KW.groups = []; KW.fileCount = 1; KW.folderName = '';
  kwTitlePaint();
  list.innerHTML = '<div class="tg-loading">正在全书检索…</div>';
  kwEl('kwStat').textContent = '检索中…';
  try {
    const d = await api('/api/kw/search/' + KW.file + '?kw=' + encodeURIComponent(raw));
    KW.items = kwTagItems(d.items || [], KW.file, KW.name, KW.pages);
    KW.added = new Set(); KW.sel = new Set(); KW.edit = ''; KW.pg = 1;    /* 重新检索=新一批结果，之前的「刚入库」记录作废 */
    kwRender();
    toast(KW.items.length ? `命中 ${KW.items.length} 条 · 逐条核对、译完再导出` : '这组关键词没有命中', 3200);
  } catch (e) {
    KW.items = [];
    list.innerHTML = '<div class="tg-loading">检索失败：' + esc(e.message || '') + '</div>';
    kwEl('kwStat').textContent = '失败';
  }
}

async function kwMarkTv(key) {
  const it = kwFindById(key);
  if (!it) return;
  const on = !it.tv;
  it.tv = on;
  kwRender();
  try {
    await api('/api/trverified/' + (it.file || KW.file), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: it.page, keys: [it.key], verified: on }) });
    toast(on ? '已核实这段译文（P' + (it.page + 1) + '）' : '已退回未核实翻译（P' + (it.page + 1) + '）', 2400);
  } catch (e) {
    it.tv = !on;
    kwRender();
    toast('保存失败：' + e.message, 3200);
  }
}

/* 勾选的一键核实译文：只认真正勾中的、已译还没核实的 */
async function kwTvSel() {
  const picked = KW.items.filter(x => KW.sel.has(x.uid));
  if (!picked.length) return toast('先在左边勾上要核实的条目，再点批量核实', 3000);
  const need = picked.filter(x => x.has_tr && x.needs_tr !== false && !x.tv);
  if (!need.length) { toast(`勾选的 ${picked.length} 条译文都已经核实过了`, 3000); return; }
  const byFile = {};
  need.forEach(x => { const f = x.file || KW.file; (byFile[f] = byFile[f] || []).push(x); });
  let done = 0;
  for (const f of Object.keys(byFile)) {
    const rows = byFile[f];
    try {
      await api('/api/trverified/' + f, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ page: rows[0].page, keys: rows.filter(x => x.file === rows[0].file || !x.file).map(x => x.key), verified: true }) });
    } catch (e) { toast('批量核实失败：' + e.message, 3600); break; }
    rows.forEach(x => { x.tv = true; });
    done += rows.length;
  }
  kwRender();
  toast(`已把勾选的 ${done} 条译文标成「已核实翻译」`, 4600);
}

/* 通用星标开关：列表窗里给「某本书的某一块」加/去星标（不依赖当前打开的是哪本） */
async function starAt(file, page, bid, on) {
  const d = await api('/api/star/' + encodeURIComponent(file), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ page: page, bid: String(bid), star: on })
  });
  if (file === state.current) {
    if (!state.stars) state.stars = new Set();
    const k = page + ':' + bid;
    if (on) state.stars.add(k); else state.stars.delete(k);
    paintStarUI();
    try { await loadStarKeys(); } catch (e) { }
  }
  toast(on ? `已加星标（共 ${d.total || 0} 条）` : '已取消星标 · 星标窗的回收站里能找回', 3200);
  return d;
}

async function kwTranslate(key, force, doneMsg) {
  const it = kwFindById(key);
  if (!it) return;
  const btn = kwEl('kwList').querySelector(`[data-kw="tr"][data-key="${String(key).replace(/"/g, '\\"')}"]`);
  if (btn) { btn.disabled = true; btn.textContent = '翻译中…'; }
  toast(doneMsg ? '正在按新译名重译 P' + (it.page + 1) + ' 这一块…' : '正在翻译 P' + (it.page + 1) + ' 这一块…', 4000);
  try {
    const d = await api('/api/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: it.file || KW.file, page: it.page, block: it.bid, force: !!force }) });
    it.trans = (d.zh || '').trim();
    it.has_tr = !!it.trans;
    it.needs_tr = true;
    /* 翻译归翻译：译完只多出「未核实翻译」这颗钮，核不核实自己点 */
    it.terms = (d.terms || []).filter(t => t.zh && t.en)
      .map(t => t.zh + '（' + t.en + '）' + (t.in_glossary ? ' · 已入库' : ''));
    it.names = (d.names || []).filter(nn => nn.en && nn.zh)
      .map(nn => nn.zh + '（' + nn.en + '）' + (nn.in_glossary ? ' · 已入库' : ''));
    kwRender();
    const el = kwEl('kwList').querySelector(`.sw-item[data-key="${String(key).replace(/"/g, '\\"')}"]`);
    if (el) { try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { el.scrollIntoView(); } }
    toast(it.has_tr ? (doneMsg || '译完了 · 就在这条下面核对译文与术语') : '返回空译文，再试一次或换个引擎', 3600);
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '翻译这条'; }
    if (/无需翻译|没有英文/.test(e.message)) { it.needs_tr = false; kwRender(); toast('这块没有英文，本来就不用翻译', 3000); }
    else toast('翻译失败：' + e.message, 4200);
  }
}

/* 勾选后一键把勾中的条目逐条翻完。翻译只是翻译：译完只多出「未核实翻译」这颗钮，
   核不核实自己点（翻译过≠已检查，两者完全独立） */
async function kwTranslateSel() {
  const list = kwPick().filter(x => x.needs_tr && !x.has_tr);
  if (!list.length) return toast('勾中的条目都译过了；想重译请单条点「翻译这条」', 3400);
  KW.trBusy = true; kwRender();
  let ok = 0, fail = 0;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    toast(`正在翻译勾中的条目 ${i + 1}/${list.length}（P${it.page + 1}）…`, 120000);
    try {
      const d = await api('/api/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: it.file || KW.file, page: it.page, block: it.bid }) });
      it.trans = (d.zh || '').trim();
      it.has_tr = !!it.trans;
      it.needs_tr = true;
      it.terms = (d.terms || []).filter(t => t.zh && t.en)
        .map(t => t.zh + '（' + t.en + '）' + (t.in_glossary ? ' · 已入库' : ''));
      it.names = (d.names || []).filter(nn => nn.en && nn.zh)
        .map(nn => nn.zh + '（' + nn.en + '）' + (nn.in_glossary ? ' · 已入库' : ''));
      ok++;
    } catch (e) {
      fail++;
      if (/无需翻译|没有英文/.test(e.message)) it.needs_tr = false;
    }
    kwRender();
  }
  KW.trBusy = false; kwRender();
  toast(`勾选的条目译完 ${ok} 条` + (fail ? ` · 失败 ${fail} 条` : '') + '（要算已完成，再点「核实勾选的译文」）', 5200);
}

/* 导出：先 fetch 拿，出错能显示后端的具体原因，成功再落盘（与星标 PDF 同一套排版） */
async function kwExport() {
  if (!KW.items.length) return toast('先检索出内容', 2400);
  if (!KW.canExport) {
    if (kwIsFolder()) return kwForce();      /* 文件夹范围：问一次 → 整批自动翻译 → 一个 PDF 导出 */
    const gate = kwEl('kwGate');
    if (gate) { gate.classList.add('flash'); setTimeout(() => gate.classList.remove('flash'), 900); }
    return toast('还有译文没核实（或还没译完）：请先逐条点「未核实翻译」核实，再导出。', 4800);
  }
  return kwDownload();
}

/* 导出统一走后台任务：翻译 / 裁图 / 排版三步都在服务端报进度，
   前端就是那条能一点点走、带百分比的进度条（不再是「刷一下就完」） */
async function kwExportRun(opt) {
  opt = opt || {};
  const plain = !!opt.plain, translate = !!opt.translate;
  const title = translate ? '自动翻译 + 排版 PDF'
    : (plain ? '排版「原文+识别文字」PDF' : '排版「原文+识别文字+翻译+术语」PDF');
  if (kwIsFolder()) {
    const keys = kwPick().map(x => [x.file, x.key]);
    return runJobExport('/api/kw/folder_export',
      { folder: kwFolderId(), kw: KW.kws.join('、'), keys, translate, plain }, title);
  }
  const keys = kwPick().map(x => x.key);
  return runJobExport('/api/kw/export_job',
    { file: KW.file, keys, kw: KW.kws.join('、'), translate, plain }, title);
}

async function kwDownload() {
  const n = kwPick().length;
  const res = await kwExportRun({});
  if (res && res.ok) toast(`已导出 ${n} 条：原文截图+识别文字+翻译+术语`, 4600);
}

/* 只要「原文截图 + 识别文本」：不看译文、不翻译，直接出 PDF */
async function kwExportPlain() {
  if (!KW.items.length) return toast('先检索出内容', 2400);
  const n = kwPick().length;
  const res = await kwExportRun({ plain: true });
  if (res && res.ok) toast(`已导出 ${n} 条原文与识别文本（不含译文）`, 4400);
}

/* 没检查就整批自动翻译再导出：必须先确认警告。
   翻译放到后台任务里做（有进度条），不再一条条在页面里点 */
async function kwForce() {
  if (!KW.items.length) return toast('先检索出内容', 2400);
  if (KW.force) return;
  const unseen = kwPick().filter(x => !x.tv).length;
  const untr = kwPick().filter(x => x.needs_tr && !x.has_tr).length;
  const eng = String((state.settings || {}).translate_engine || '');
  const online = ['baidu', 'deepl', 'google', 'openai'].includes(eng);
  const slow = '<br><b>会很慢</b>：一条条翻，条数一多就得等很久（几百条常常十几分钟）；等不及可以点进度条上的「取消导出」。';
  const quota = online
    ? '<br><b>会吃额度</b>：在线翻译翻一条扣一条，整批翻很可能把额度用光；额度不足后，这个工作台里就暂时翻不了、也导不出带译文的 PDF，直到额度恢复。'
    : '';
  const ok = await askConfirm({
    title: '没核实译文就自动翻译再导出？',
    text: `<div class="cf-lead">这 ${kwPick().length} 条里，${unseen} 条还没核实译文${untr ? `、${untr} 条还没译文` : ''}。`
      + '机器翻译很可能有错、术语也可能不准，只适合出草稿，正式引用别用它。</div>'
      + slow.replace(/^<br>/, '') + quota,
    ok: '直接翻译并导出'
  });
  if (!ok) return;
  KW.force = true;
  kwRender();
  const n = kwPick().length;
  const res = await kwExportRun({ translate: true });
  KW.force = false;
  kwRender();
  if (res && res.ok) {
    toast(`已导出 ${n} 条（自动翻译稿，记得回来核实译文再定稿）`, 5200);
    setTimeout(() => { try { kwSearch(); } catch (e) { } }, 900);   /* 把新译文刷回清单 */
  }
}

(function kwBind() {
  if (!kwEl('kwMask')) return;
  const b = kwEl('btnKwSearch');
  if (b) b.onclick = kwOpen;
  kwEl('btnCloseKw').onclick = kwClose;
  kwEl('kwDone').onclick = kwClose;
  kwEl('kwMask').onclick = e => {
    if (e.target.id === 'kwMask') toast('点右下「完成」或右上 ✕ 才关窗（点遮罩不关，免得进度丢了）', 2600);
  };
  kwEl('kwGo').onclick = kwSearch;
  kwEl('kwInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); kwSearch(); } };
  /* 换范围＝换检索对象：清空旧结果，等用户填词再点「检索」 */
  if (kwEl('kwScope')) kwEl('kwScope').onchange = () => {
    KW.scope = kwEl('kwScope').value;
    KW.items = []; KW.groups = []; KW.added = new Set(); KW.sel = new Set(); KW.edit = ''; KW.pg = 1;
    KW.folderName = kwIsFolder() ? kwFolderName(kwFolderId()) : '';
    kwTitlePaint();
    kwRender();
    toast(kwIsFolder() ? `范围：${KW.folderName}（整个文件夹）· 填词后点「检索」` : '范围：当前这本书 · 填词后点「检索」', 3000);
    try { kwEl('kwInput').focus(); } catch (e) { }
  };
  /* 结果分页：第一页 / 上一页 / 下一页 / 最后一页 / 填页码跳转 */
  if (kwEl('kwPgFirst')) kwEl('kwPgFirst').onclick = () => kwTurnPage(1);
  if (kwEl('kwPgPrev')) kwEl('kwPgPrev').onclick = () => kwTurnPage(kwClampPage() - 1);
  if (kwEl('kwPgNext')) kwEl('kwPgNext').onclick = () => kwTurnPage(kwClampPage() + 1);
  if (kwEl('kwPgLast')) kwEl('kwPgLast').onclick = () => kwTurnPage(kwPageCount());
  if (kwEl('kwPgNo')) {
    const jump = () => {
      const v = parseInt(kwEl('kwPgNo').value, 10);
      if (!v || v < 1 || v > kwPageCount()) {
        kwEl('kwPgNo').value = kwClampPage();
        return toast(`页码要在 1–${kwPageCount()} 之间`, 2600);
      }
      kwTurnPage(v);
    };
    kwEl('kwPgNo').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); jump(); } };
    kwEl('kwPgNo').onchange = jump;
  }
  kwEl('kwClear').onclick = () => {
    kwEl('kwInput').value = '';
    KW.raw = ''; KW.kws = []; KW.items = []; KW.sel = new Set(); KW.pg = 1;
    kwRender();
    try { kwEl('kwInput').focus(); } catch (e) { }
  };
  kwEl('kwExport').onclick = kwExport;
  if (kwEl('kwExportPlain')) kwEl('kwExportPlain').onclick = kwExportPlain;
  kwEl('kwForce').onclick = kwForce;
  /* 勾选导出：勾上就只导勾中的，一条不勾＝导出全部 */
  if (kwEl('kwSelAll')) kwEl('kwSelAll').onclick = () => {
    KW.items.forEach(x => KW.sel.add(x.uid));
    kwRender();
    toast(`已勾选全部 ${KW.items.length} 条：导出就只排这 ${KW.items.length} 条`, 3000);
  };
  if (kwEl('kwSelNone')) kwEl('kwSelNone').onclick = () => {
    KW.sel.clear();
    kwRender();
    toast('已清空勾选：现在导出＝全部条目', 2600);
  };
  if (kwEl('kwSelTr')) kwEl('kwSelTr').onclick = kwTranslateSel;
  if (kwEl('kwSelTv')) kwEl('kwSelTv').onclick = kwTvSel;
  /* 页签：全部 / 未译 / 未检查（跟星标清单同一套） */
  if (kwEl('kwFilter')) kwEl('kwFilter').onclick = e => {
    const b = e.target.closest('.swf');
    if (!b) return;
    const f = b.dataset.f;
    KW.filter = (f === 'todo') ? f : 'all';
    KW.edit = '';
    KW.pg = 1;
    kwRender();
  };
  if (kwEl('kwSelPage')) kwEl('kwSelPage').onclick = () => {
    const st = (kwClampPage() - 1) * KW_PER;
    const view = KW.view && KW.view.length ? KW.view : KW.items;
    const page = view.slice(st, st + KW_PER);
    page.forEach(x => KW.sel.add(x.uid));
    kwRender();
    toast(`已勾选本页 ${page.length} 条`, 2600);
  };
  /* 术语就地编辑：回车=保存，Esc=取消；编辑态没有按钮，全靠键盘 */
  kwEl('kwList').addEventListener('keydown', e => {
    const t = e.target;
    if (!t || !t.classList || !t.classList.contains('sw-tedit')) return;
    const box = t.closest('.sw-termwrap.editing');
    if (!box) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      kwSaveEdit(box.dataset.key, box);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      KW.edit = '';
      kwCardRefresh(box.dataset.key);
    }
  });
  kwEl('kwList').onclick = async e => {
    const btn = e.target.closest('[data-kw]');
    if (!btn) return;
    const act = btn.dataset.kw, key = btn.dataset.key;
    if (act === 'go') {
      const it = kwFindById(key);
      if (!it) return;
      kwClose();
      /* 文件夹范围里命中的可能是另一本书：先切过去，再跳到具体块 */
      if (it.file && it.file !== state.current) {
        toast(`正在切到《${String(it.fname || '').replace(/\.pdf$/i, '')}》P${it.page + 1} · 块 #${it.bid}…`, 2600);
        try { await selectFile(it.file, false); } catch (err) { return toast('切换文件失败：' + (err.message || ''), 4200); }
      }
      const okLoc = await locateBlockMain(it.page, it.bid, it.text);
      toast(okLoc
        ? `已定位到 P${it.page + 1} · 块 #${it.bid}（蓝框保留 10 秒）`
        : `已切到 P${it.page + 1}（左边原图已标蓝框）`, 3200);
      return;
    }
    if (act === 'tr') return kwTranslate(key);
    if (act === 'retr') return kwTranslate(key, true, '已重新翻译');
    if (act === 'st') {
      const it = kwFindById(key);
      if (!it) return;
      const on = !it.starred;
      btn.disabled = true;
      try {
        await starAt(it.file || KW.file, it.page, it.bid, on);
        it.starred = on;
      } catch (e) {
        toast('星标操作失败：' + (e.message || ''), 3600);
      }
      btn.disabled = false;
      kwRender();
      return;
    }
    if (act === 'sel') {
      if (btn.checked) KW.sel.add(key); else KW.sel.delete(key);
      const card = btn.closest('.sw-item'); if (card) card.classList.toggle('sel', !!btn.checked);
      kwPaintPick();
      return;
    }
    if (act === 'tv') return kwMarkTv(key);
    if (act === 'kgl') {
      /* 入库之后顺手把这一块按新译名重译，不然卡片上的译文还是旧名字，看着像没生效 */
      (async () => {
        const z = btn.dataset.zh, en = btn.dataset.en;
        const ok = await kwAddTerm(key, z, en, btn.dataset.id, btn);
        if (ok) await kwTranslate(key, true, '已入库：' + z + '（' + en + '）· 这一块已按新译名重译');
      })();
      return;
    }
    if (act === 'kglrm') return kwDelTerm(key, btn.dataset.zh, btn.dataset.en, btn.dataset.id, btn);
    if (act === 'kgledit') {
      const prev = KW.edit;
      KW.edit = btn.dataset.id;
      if (prev && prev !== KW.edit) {                       /* 上一处还在编辑态的话先收回去 */
        const pk = prev.split('~')[0];
        if (pk && pk !== key) kwCardRefresh(pk);
      }
      kwCardRefresh(key);
      kwFocusEdit();
      return;
    }
    if (act === 'kglback') { KW.edit = ''; kwCardRefresh(key); return; }
  };
})();

/* ==========================================================================
   导出进度条 + 文件夹多关键词检索（多文件一次检索、一次导出）
   ========================================================================== */

/* ---------------- 统一导出进度（所有下载都走 dlProgress） ---------------- */
let PG = { open: false, timer: 0, cancel: false, jid: '', abort: null };
function pgEl(id) { return document.getElementById(id); }
function pgCancelBtn(reset, text) {
  const b = pgEl('pgCancel');
  if (!b) return;
  b.hidden = false;
  b.disabled = false;
  b.textContent = text || '✕ 取消导出';
}
function progOpen(title, cancelText) {
  if (!pgEl('progMask')) return;
  PG.open = true;
  PG.cancel = false;
  PG.jid = '';
  PG.abort = null;
  PG.cancelText = cancelText || '✕ 取消导出';   /* 非「导出」的任务（比如同步术语）用各自的说法 */
  clearTimeout(PG.timer);
  pgCancelBtn(true, PG.cancelText);
  pgEl('pgTitle').textContent = title || '正在导出…';
  pgEl('pgText').textContent = '准备中…';
  pgEl('pgSub').textContent = '';
  if (pgEl('pgPct')) pgEl('pgPct').textContent = '0%';
  const f = pgEl('pgFill');
  if (f) { f.classList.add('indet'); f.style.width = ''; }
  pgEl('progMask').hidden = false;
}
function progSet(frac, text, sub) {
  if (!PG.open) return;
  const f = pgEl('pgFill');
  if (f) {
    if (frac == null || isNaN(frac)) { f.classList.add('indet'); f.style.width = ''; }
    else {
      f.classList.remove('indet');
      f.style.width = Math.max(0, Math.min(100, frac * 100)).toFixed(1) + '%';
    }
  }
  const pc = pgEl('pgPct');
  if (pc) pc.textContent = (frac == null || isNaN(frac)) ? '…' : Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%';
  if (text != null) pgEl('pgText').textContent = text;
  if (sub != null) pgEl('pgSub').textContent = sub;
}
function progClose(delay) {
  clearTimeout(PG.timer);
  PG.timer = setTimeout(() => {
    if (pgEl('progMask')) pgEl('progMask').hidden = true;
    PG.open = false;
  }, delay == null ? 900 : delay);
}
/* 点「取消导出」：先掐断下载，再叫后端任务停手（下一条做完就收工，半成品 PDF 会被删掉） */
async function progCancel() {
  if (!PG.open || PG.cancel) return;
  PG.cancel = true;
  const b = pgEl('pgCancel');
  if (b) { b.disabled = true; b.textContent = '正在停止…'; }
  progSet(null, '正在停止…', '这一条做完就停手');
  try { if (PG.abort) PG.abort.abort(); } catch (e) { }
  if (PG.jid) {
    try { await fetch('/api/job/' + PG.jid + '/cancel', { method: 'POST' }); } catch (e) { }
  }
}
if (pgEl('pgCancel')) pgEl('pgCancel').onclick = progCancel;
function cdFileName(r) {
  const cd = r.headers.get('content-disposition') || '';
  let m = cd.match(/filename\*=UTF-8''([^;]+)/i);
  if (m) { try { return decodeURIComponent(m[1]); } catch (e) { } }
  m = cd.match(/filename="?([^";]+)"?/i);
  if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; } }
  return '';
}
/* 一个 URL 搞定：请求 → 字节级进度 → 落盘。返回 {ok, name, size} 或 {ok:false, error} */
async function dlProgress(url, fallbackName, title) {
  progOpen(title || '正在导出…');
  progSet(null, '等待服务器生成…', '');
  const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  PG.abort = ctrl;
  let r;
  try { r = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined); }
  catch (e) {
    if (PG.cancel || (e && e.name === 'AbortError')) {
      progClose(0);
      toast('已取消导出', 3200);
      return { ok: false, cancelled: true };
    }
    progClose(0); toast('导出失败：' + e.message, 5000); return { ok: false, error: e.message };
  }
  if (!r.ok) {
    let msg = '导出失败（HTTP ' + r.status + '）';
    try { const j = await r.json(); msg = j.error || msg; } catch (e) { }
    progClose(0);
    toast(msg, 6500);
    return { ok: false, error: msg };
  }
  const total = parseInt(r.headers.get('content-length') || '0', 10) || 0;
  const name = cdFileName(r) || fallbackName || 'export';
  const reader = (r.body && r.body.getReader) ? r.body.getReader() : null;
  let blob;
  if (reader) {
    const chunks = [];
    let got = 0;
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      if (PG.cancel) { try { reader.cancel(); } catch (e) { } break; }
      if (step.value) { chunks.push(step.value); got += step.value.length; }
      if (total) {
        progSet(got / total, `下载中 ${Math.round(got / total * 100)}%`,
          `${fmtBytes(got)} / ${fmtBytes(total)} · ${name}`);
      } else {
        progSet(null, `已接收 ${fmtBytes(got)}`, name);
      }
    }
    blob = new Blob(chunks, { type: r.headers.get('content-type') || 'application/octet-stream' });
  } else {
    blob = await r.blob();
  }
  if (PG.cancel) {
    progClose(0);
    toast('已取消导出', 3200);
    return { ok: false, cancelled: true };
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 8000);
  progSet(1, '已保存到下载文件夹', `${name} · ${fmtBytes(blob.size)}`);
  progClose();
  return { ok: true, name, size: blob.size };
}
/* 后台任务型导出（翻译 → 生成 → 下载），全程同一个进度条 */
async function runJobExport(url, body, title) {
  progOpen(title || '正在导出…');
  progSet(null, '正在提交任务…', '');
  let j;
  try {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    j = await r.json();
    if (!r.ok) { progClose(0); toast(j.error || '提交任务失败', 6000); return { ok: false, error: j.error }; }
  } catch (e) { progClose(0); toast('提交任务失败：' + e.message, 6000); return { ok: false, error: e.message }; }
  const jid = j.job;
  PG.jid = jid;
  for (;;) {
    await new Promise(res => setTimeout(res, 700));
    let s = null;
    try { s = await (await fetch('/api/job/' + jid)).json(); } catch (e) { continue; }
    if (s.state === 'cancelled') {
      progClose(0);
      toast('已取消导出，没有生成文件', 4000);
      return { ok: false, cancelled: true };
    }
    if (s.state === 'error') {
      progClose(0);
      toast('导出失败：' + (s.error || '未知原因'), 8000);
      return { ok: false, error: s.error };
    }
    const frac = s.total ? (s.done / s.total) : null;
    progSet(frac, `${s.phase || '处理中'}`,
      s.total ? `${s.done} / ${s.total}${s.msg ? ' · ' + s.msg : ''}` : (s.msg || ''));
    if (s.state === 'done') break;
    if (PG.cancel) {
      /* 已经点了取消：等后端把当前这一条收尾、状态翻成 cancelled，再收掉进度框 */
      progSet(null, '正在停止…', '这一条做完就停手');
      let last = 'run';
      for (let i = 0; i < 15; i++) {
        await new Promise(res => setTimeout(res, 400));
        let t = null;
        try { t = await (await fetch('/api/job/' + jid)).json(); } catch (e) { continue; }
        last = t.state;
        if (t.state === 'cancelled' || t.state === 'error' || t.state === 'done') break;
      }
      progClose(0);
      toast(last === 'done' ? '这次已经排完了，来不及取消；文件没有下载'
        : '已取消导出，没有生成文件', 4200);
      return { ok: false, cancelled: true };
    }
  }
  PG.jid = '';
  progSet(1, '生成完成，开始下载…', '');
  return dlProgress('/api/job/' + jid + '/file', '', '正在下载…');
}

/* ---------------- 术语库增删改之后：把已经译过、命中这条术语的段落重译 ----------------
   两步问清楚：
   ① 要不要同步命中的旧译文（人工点译、全文翻译 / 自动翻译的段落都算）；
   ② 同步范围选「仅当前文档」还是「全部已解析文档」。 */
async function trSyncTerms(zh, en, opts) {
  const o = opts || {};
  const ens = trSplitEn(en);
  const oldEns = trSplitEn(o.oldEn);       /* 改写法 / 删术语：旧写法命中的段落也得算 */
  if (!ens.length && !oldEns.length) return null;
  const label = zh || ens[0] || oldEns[0] || '';
  const body = { zh: zh || '', en: ens };
  if (oldEns.length) body.old_en = oldEns;
  const mode = o.mode === 'del' ? 'del' : (o.mode === 'edit' ? 'edit' : 'add');
  const verb = mode === 'del' ? '删掉' : (mode === 'edit' ? '改了' : '加进');
  return trSyncFlow(body, {
    title: '术语' + (mode === 'del' ? '删掉了' : mode === 'edit' ? '改好了' : '加好了') + ' · 旧译文要跟着更新吗？',
    note: '「' + label + '」' + (mode === 'del' ? '已经从术语库删掉，' : '刚' + verb + '术语库，')
      + '已经译过、命中它的段落里还留着旧译名。选一个范围，按最新术语重新译这一批。',
    tip: '人工点译的、全文翻译 / 自动翻译的段落都算；旧译文会被替换，在线引擎会重新消耗额度。',
  });
}

/* 校对中心的「命中更新的」：不指定某一条术语，直接查哪些已译段落没跟上当前术语库 */
async function trSyncStale() {
  return trSyncFlow({ stale: 1, zh: '术语库更新' }, {
    title: '有旧译文没跟上术语库 · 要重译吗？',
    note: '术语库改过之后，有些已经译好的段落里还是旧译名。选一个范围，把这些段落找出来重译。',
    tip: '人工点译、全文翻译、自动翻译的段落都算；旧译文会被替换，在线引擎会重新消耗额度。',
  });
}

function trSplitEn(v) {
  return (Array.isArray(v) ? v : String(v || '').split(/[;,|，；、／/]+/))
    .map(s => String(s || '').trim()).filter(Boolean);
}

/* 一个弹窗问完：三颗按钮——仅此文档 / 全部文档 / 取消更新。
   以前是「先问要不要同步、再问范围」两问，多一层点击，还容易在第一问就退出去。 */
async function trSyncFlow(body, text) {
  const d = await trSyncDry(body);
  if (!d.fileTotal && !d.allTotal) {
    toast('没有需要重译的旧译文：已经是按最新术语译的了', 3600);
    return null;
  }
  const lines = [text.note || '', text.tip || ''].filter(Boolean);
  const choices = [
    { key: 'file',
      label: '仅此文档（' + d.fileTotal + ' 处）',
      cls: d.fileTotal ? 'primary' : '',
      disabled: !d.fileTotal,
      title: d.fileTotal ? '只重译当前这一本里命中这条术语的旧译文'
                        : '当前文档没有命中这条术语的旧译文' },
    { key: 'all',
      label: '全部文档（' + d.allTotal + ' 处 · ' + d.files + ' 个文件）',
      cls: d.fileTotal ? '' : (d.allTotal ? 'primary' : ''),
      disabled: !d.allTotal,
      title: d.allTotal ? '所有已解析文档里命中这条术语的旧译文一起重译'
                        : '没有别的已解析文档命中这条术语' },
    { key: 'none', label: '取消更新', cls: '', title: '只留术语库，旧译文先不动（以后重译才会用上新术语）' },
  ];
  const pick = await askChoose({ title: text.title, text: lines.join('<br>'), choices: choices });
  if (!pick || pick === 'none') { toast('这次没同步：旧译文保持原样，以后重译才会用上新术语', 4400); return null; }
  const payload = Object.assign({}, body);
  if (pick === 'file') { payload.file = state.current; payload.scope = 'file'; }
  else payload.scope = 'all';
  const total = pick === 'file' ? d.fileTotal : d.allTotal;
  try {
    await runTermSync(payload, body.zh || '术语库更新');
    toast('已按最新术语重译 ' + total + ' 处', 4200);
  } catch (e) {
    toast('同步失败：' + e.message, 6000);
  }
  return null;
}

/* 先探一下有多少处要改（当前文档 / 全部），只报数不动手 */
async function trSyncDry(body) {
  const post = (payload) => api('/api/glossary/sync', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ dry: 1 }, payload))
  });
  let pFile = null, pAll = null;
  try {
    if (state.current) pFile = await post(Object.assign({ file: state.current, scope: 'file' }, body));
  } catch (e) { }
  try { pAll = await post(Object.assign({ scope: 'all' }, body)); } catch (e) { }
  return {
    fileTotal: (pFile && pFile.total) | 0,
    allTotal: (pAll && pAll.total) | 0,
    files: ((pAll && pAll.files) || []).length
  };
}

/* 真跑一个术语同步任务，把进度画出来（当前文档 / 全部文档共用） */
async function runTermSync(payload, label) {
  let r = null;
  try {
    r = await api('/api/glossary/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    throw new Error(e.message || '同步没能启动');
  }
  if (!r || !r.job) return;
  progOpen('同步术语「' + (label || '') + '」', '✕ 取消');
  PG.jid = r.job;
  for (;;) {
    await new Promise(res => setTimeout(res, 700));
    let s = null;
    try { s = await (await fetch('/api/job/' + r.job)).json(); } catch (e) { continue; }
    if (s.state === 'error') {
      PG.jid = ''; progClose(0);
      throw new Error(s.error || '未知原因');
    }
    if (s.state === 'cancelled') {
      PG.jid = ''; progClose(0);
      toast('已停止同步：已经重译好的那几条保留', 4600);
      await trSyncRefresh();
      return;
    }
    if (s.state === 'done') {
      PG.jid = ''; progSet(1, '同步完成', s.msg || ''); progClose(1400);
      await trSyncRefresh();
      return;
    }
    progSet(s.total ? s.done / s.total : null, s.phase || '同步中',
      s.total ? `${s.done} / ${s.total}${s.msg ? ' · ' + s.msg : ''}` : (s.msg || ''));
    if (PG.cancel) progSet(null, '正在停止…', '这一条做完就停手');
  }
}

/* 同步完了把还开着的窗口刷新一遍，别让人看到旧译文 */
async function trSyncRefresh() {
  try { if ($('#kwMask') && !$('#kwMask').hidden) await kwSearch(); } catch (e) { }
  try { if ($('#starMask') && !$('#starMask').hidden) await starListLoad(); } catch (e) { }
  /* 三栏对照里已经画出来的译文是内存里的旧文本 —— 术语改了它不会自己变，
     所以整页缓存清掉，重新从后端取这一页（读的是刚写好的新缓存，不额外花钱） */
  try {
    if (TRI && TRI.tr) Object.keys(TRI.tr).forEach(function (k) { delete TRI.tr[k]; });
  } catch (e) { }
  try {
    if (state.current && state.result) await triFetchCached(state.page | 0);
  } catch (e) { }
  try { await loadTrDone(state.page); } catch (e) { }
  /* 译文小窗开着的话，这一块也重新取一次 */
  try {
    if ($('#trWin') && !$('#trWin').hidden && TRS.blockId && state.current) await trFetch(false);
  } catch (e) { }
  try {
    if ($('#toolsMask') && !$('#toolsMask').hidden && typeof glLoad === 'function') await glLoad();
  } catch (e) { }
}



/* ---------------- 悬停 1 秒才出的提示（言简意赅，替代浏览器默认 title） ---------------- */
const TIP = { timer: 0, cur: null, box: null, on: false };
function tipEl() {
  if (TIP.box) return TIP.box;
  const b = document.createElement('div');
  b.className = 'tipbox';
  b.hidden = true;
  document.body.appendChild(b);
  TIP.box = b;
  return b;
}
function tipShow(el) {
  const t = String(el.getAttribute('data-tip') || '').trim();
  if (!t) return;
  const b = tipEl();
  b.textContent = t;
  b.hidden = false;
  b.classList.add('on');
  const r = el.getBoundingClientRect();
  const bw = b.offsetWidth, bh = b.offsetHeight;
  let x = r.left + r.width / 2 - bw / 2;
  x = Math.max(8, Math.min((window.innerWidth || 1000) - bw - 8, x));
  let y = r.bottom + 8;
  if (y + bh > (window.innerHeight || 800) - 8) y = Math.max(8, r.top - bh - 8);
  b.style.left = Math.round(x) + 'px';
  b.style.top = Math.round(y) + 'px';
}
function tipHide() {
  if (TIP.timer) { clearTimeout(TIP.timer); TIP.timer = 0; }
  TIP.cur = null;
  if (TIP.box) { TIP.box.classList.remove('on'); TIP.box.hidden = true; }
}
document.addEventListener('mouseover', function (e) {
  const host = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (host === TIP.cur) return;
  tipHide();
  if (!host) return;
  TIP.cur = host;
  TIP.timer = setTimeout(function () { if (TIP.cur === host) tipShow(host); }, 1000);
}, true);
document.addEventListener('mouseout', function (e) {
  const host = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (host && host === TIP.cur) tipHide();
}, true);
document.addEventListener('mousedown', tipHide, true);
document.addEventListener('keydown', tipHide, true);
window.addEventListener('scroll', tipHide, true);
window.addEventListener('resize', tipHide, true);

/* 跨页修正模式的工具条按钮 */
(function () {
  function bind() {
    var pv = document.getElementById('btnXlPrev');
    var nx = document.getElementById('btnXlNext');
    var ex = document.getElementById('btnXlExit');
    if (pv) pv.onclick = function () { xlGoNext(-1); };
    if (nx) nx.onclick = function () { xlGoNext(1); };
    if (ex) ex.onclick = function () { xlSetMode(false); toast('已退出跨页修正：重新解析此页、合段回到原位', 3000); };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
  document.addEventListener('keydown', function (e) {
    if (!XL_PEND.active) return;
    if (e.key === 'Escape') { xlSetMode(false); toast('已退出跨页修正', 2200); }
  }, true);
})();