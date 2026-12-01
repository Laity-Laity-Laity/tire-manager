'use strict';

/* =========================================================
   FSAE TireLog v2
   数据：IndexedDB（tires / sessions / photos / meta）
   照片：原图 + 缩略图分开存；备份走 ZIP
   ========================================================= */

const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => new Date().toLocaleDateString('sv-SE');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id' + Date.now() + Math.random().toString(16).slice(2));

const STATUS = ['在库', '已开胎', '装车中', '待检', '报废'];
const POSITIONS = ['未装配', '左前', '右前', '左后', '右后'];
const EVENTS = ['耐久测试', '高速避障', '八字绕环', '直线加速', '效率测试', '练习', '台架测试', '其他'];
const DAMAGES = ['无', '平斑', '起泡', '割伤', '脱层', '老化', '其他'];
const MIN_TREAD = 1.6;
const REMIND_DAYS = 7;
const REMIND_SESSIONS = 10;

/* ---------------- 数据库 ---------------- */
let db;

function openDB() {
  return new Promise((res, rej) => {
    if (!window.indexedDB) return rej(new Error('当前浏览器不支持本地数据库'));
    const r = indexedDB.open('tirelog', 3);
    r.onupgradeneeded = e => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('tires')) d.createObjectStore('tires', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id' }).createIndex('tireId', 'tireId');
      if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'id' }).createIndex('tireId', 'tireId');
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('drafts')) d.createObjectStore('drafts', { keyPath: 'key' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error || new Error('数据库打开失败'));
    r.onblocked = () => rej(new Error('数据库被其它标签页占用，请关闭后重试'));
  });
}

const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const all = store => req(db.transaction(store).objectStore(store).getAll());
const keysOf = store => req(db.transaction(store).objectStore(store).getAllKeys());
const put = (store, v) => req(db.transaction(store, 'readwrite').objectStore(store).put(v));
const del = (store, k) => req(db.transaction(store, 'readwrite').objectStore(store).delete(k));
const byTire = (store, tireId) => new Promise((res, rej) => {
  const r = db.transaction(store).objectStore(store).index('tireId').getAll(tireId);
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});

/** 一个事务里完成 fn 内的所有写入；任何一个失败，整个事务回滚 */
function tx(stores, mode, fn) {
  return new Promise((res, rej) => {
    let t;
    try { t = db.transaction(stores, mode); } catch (e) { return rej(e); }
    let out;
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error || new Error('写入失败'));
    t.onabort = () => rej(t.error || new Error('事务已中止'));
    try { out = fn(t); } catch (e) { try { t.abort(); } catch (_) {} rej(e); }
  });
}

async function getMeta(key) {
  const r = await req(db.transaction('meta').objectStore('meta').get(key));
  return r ? r.value : undefined;
}
async function setMeta(key, value) {
  return req(db.transaction('meta', 'readwrite').objectStore('meta').put({ key, value }));
}

/* ---------------- 草稿 ---------------- */
// File/Blob → dataURL：老 iOS Safari 对 IndexedDB 存 File 对象有兼容问题，统一存字符串
function fileToDataURL(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(file);
  });
}
function dataURLToBlob(durl) {
  try {
    const [meta, b64] = durl.split(',');
    const mime = /:(.*?);/.exec(meta)?.[1] || 'image/jpeg';
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  } catch (e) { return null; }
}
async function getDraft(key) {
  const r = await req(db.transaction('drafts').objectStore('drafts').get(key));
  return r || null;
}
async function saveDraft(key, data, photos) {
  let ps = [];
  if (Array.isArray(photos) && photos.length) {
    for (const f of photos) {
      if (f instanceof Blob) { try { ps.push(await fileToDataURL(f)); } catch (e) {} }
      else if (typeof f === 'string' && f.indexOf('data:') === 0) ps.push(f);
    }
  }
  return req(db.transaction('drafts', 'readwrite').objectStore('drafts')
    .put({ key, data: data || {}, photos: ps, updatedAt: Date.now() }));
}
async function clearDraft(key) {
  return req(db.transaction('drafts', 'readwrite').objectStore('drafts').delete(key));
}
/** 启动时清理超过 7 天的草稿，避免占用空间 */
async function cleanupDrafts(maxAgeMs = 7 * 86400000) {
  const all = await req(db.transaction('drafts').objectStore('drafts').getAll());
  const now = Date.now();
  const stale = all.filter(d => d.updatedAt && now - d.updatedAt > maxAgeMs);
  if (!stale.length) return;
  await tx(['drafts'], 'readwrite', t => stale.forEach(d => t.objectStore('drafts').delete(d.key)));
}
function attachDraftHint(formSel, onClear) {
  const form = $(formSel);
  if (!form) return;
  const el = document.createElement('div');
  el.className = 'banner info';
  el.innerHTML = '<span class="grow">已恢复上次未保存的草稿</span><button class="mini" type="button">清除</button>';
  el.querySelector('button').onclick = onClear;
  form.insertBefore(el, form.firstChild);
}

/** 覆盖全部数据：原子操作，失败时旧数据保持原样 */
function bulkReplace({ tires, sessions, photos }, opts = {}) {
  const stores = ['tires', 'sessions', 'photos'];
  if (opts.clearMeta) stores.push('meta', 'drafts');
  return tx(stores, 'readwrite', t => {
    const st = t.objectStore('tires'), ss = t.objectStore('sessions'), sp = t.objectStore('photos');
    st.clear(); ss.clear(); sp.clear();
    tires.forEach(v => st.put(v));
    sessions.forEach(v => ss.put(v));
    photos.forEach(v => sp.put(v));
    if (opts.clearMeta) { t.objectStore('meta').clear(); t.objectStore('drafts').clear(); }
  });
}

/** 合并：跳过已存在的 id，只补新的；读主键 + 写入在同一事务，原子化 */
function bulkMerge({ tires, sessions, photos }) {
  return new Promise((res, rej) => {
    let out = { tires: 0, sessions: 0, photos: 0 };
    const t = db.transaction(['tires', 'sessions', 'photos'], 'readwrite');
    const st = t.objectStore('tires'), ss = t.objectStore('sessions'), sp = t.objectStore('photos');
    // getAllKeys request 保持事务活跃，结果回来后同步 put，整个过程不被其它写入打断
    Promise.all([req(st.getAllKeys()), req(ss.getAllKeys()), req(sp.getAllKeys())])
      .then(([tK, sK, pK]) => {
        const tSet = new Set(tK), sSet = new Set(sK), pSet = new Set(pK);
        const addT = tires.filter(x => x && !tSet.has(x.id));
        const addS = sessions.filter(x => x && !sSet.has(x.id));
        const addP = photos.filter(x => x && !pSet.has(x.id));
        addT.forEach(v => st.put(v));
        addS.forEach(v => ss.put(v));
        addP.forEach(v => sp.put(v));
        out = { tires: addT.length, sessions: addS.length, photos: addP.length };
      })
      .catch(e => { try { t.abort(); } catch (_) {} rej(e); });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error || new Error('合并失败'));
    t.onabort = () => rej(t.error || new Error('合并已中止'));
  });
}

/* ---------------- 状态 ---------------- */
const state = {
  tires: [], sessions: [], filter: '全部', q: '',
  view: 'list', currentTire: null, backupAt: 0, backupSessions: 0
};

async function reload() {
  [state.tires, state.sessions] = await Promise.all([all('tires'), all('sessions')]);
  const b = await getMeta('backup');
  state.backupAt = b ? b.at : 0;
  state.backupSessions = b ? b.sessions : 0;
}

/* ---------------- 计算 ---------------- */
const sessionsOf = id => state.sessions.filter(s => s.tireId === id)
  .sort((a, b) => ((b.date || '') + (b.createdAt || '')).localeCompare((a.date || '') + (a.createdAt || '')));

function statsOf(tire, ss) {
  const laps = ss.reduce((a, s) => a + (+s.laps || 0), 0);
  const km = ss.reduce((a, s) => a + (+s.km || 0), 0);
  const cycles = ss.reduce((a, s) => a + (+s.heatCycles || 0), 0);
  const withTread = ss.filter(s => s.tread !== '' && s.tread != null)
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const tread = withTread.length ? +withTread[withTread.length - 1].tread : null;
  const newTread = +tire.newTread || 4;
  const wear = tread == null ? 0 : Math.max(0, Math.min(100, (newTread - tread) / newTread * 100));
  const lastUsed = ss.length ? ss[0].date : null;
  return { count: ss.length, laps, km, cycles, tread, wear, lastUsed };
}

/** 以「新胎沟深 @ 0 热循环」为起点做最小二乘，比总磨损÷总循环更稳 */
function estimateLeft(tire, ss) {
  const pts = [[0, +tire.newTread || 4]];
  let cum = 0;
  [...ss].sort((a, b) => (a.date || '').localeCompare(b.date || '')).forEach(s => {
    cum += +s.heatCycles || 1;
    if (s.tread !== '' && s.tread != null) pts.push([cum, +s.tread]);
  });
  if (pts.length < 2) return null;
  const n = pts.length;
  const sx = pts.reduce((a, p) => a + p[0], 0);
  const sy = pts.reduce((a, p) => a + p[1], 0);
  const sxx = pts.reduce((a, p) => a + p[0] * p[0], 0);
  const sxy = pts.reduce((a, p) => a + p[0] * p[1], 0);
  const denom = n * sxx - sx * sx;
  if (!denom) return null;
  const slope = (n * sxy - sx * sy) / denom;
  if (slope > -0.001) return null;
  const cur = pts[pts.length - 1][1];
  if (cur <= MIN_TREAD) return 0;
  const leftCycles = (cur - MIN_TREAD) / (-slope);
  const perSession = cum / Math.max(1, ss.length);
  return Math.max(0, Math.min(99, Math.floor(leftCycles / Math.max(0.5, perSession))));
}

function warningsOf(tire, st, ss) {
  const out = [];
  const last = ss[0];
  if (tire.status === '报废') out.push({ l: 'red', t: '已报废，不可再装车使用' });
  if (last && last.damage && last.damage !== '无') out.push({ l: 'red', t: `最近一次记录有损坏：${last.damage}${last.damagePos ? '（' + last.damagePos + '）' : ''}` });
  if (st.tread != null) {
    if (st.tread <= MIN_TREAD) out.push({ l: 'red', t: `沟深 ${st.tread}mm 已到极限，建议停用` });
    else if (st.tread <= 2.2) out.push({ l: 'amber', t: `沟深 ${st.tread}mm 偏低，仅适合练习` });
  }
  if (st.wear >= 65) out.push({ l: 'amber', t: `磨损已达 ${Math.round(st.wear)}%，注意性能衰减` });
  if (st.cycles >= 40) out.push({ l: 'amber', t: `累计 ${st.cycles} 次热循环，胶料已明显老化` });
  if (tire.status === '待检') out.push({ l: 'amber', t: '状态为待检，确认后再使用' });
  return out.slice(0, 3);
}

/* ---------------- 工具 ---------------- */
let toastTimer, toastUndo = null, searchTimer = null;
function toast(msg, action) {
  const el = $('#toast');
  el.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = msg;
  el.appendChild(span);
  toastUndo = null;
  if (action && action.label && action.onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'undo';
    b.textContent = action.label;
    toastUndo = action.onClick;
    b.onclick = () => {
      const fn = toastUndo;
      toastUndo = null;
      clearTimeout(toastTimer);
      el.classList.remove('show');
      if (fn) fn();
    };
    el.appendChild(b);
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.remove('show'); toastUndo = null; }, action ? 5200 : 2000);
}
/* 自定义确认弹层：替代原生 confirm()，风格统一且 iOS 全屏 PWA 下不异常 */
let confirmResolver = null;
function askConfirm(msg) {
  return new Promise(resolve => {
    confirmResolver = resolve;
    $('#confirm-msg').textContent = msg;
    const ov = $('#confirm-overlay');
    ov.hidden = false;
    // 双 rAF 确保 transition 触发（iOS Safari 需两帧）
    requestAnimationFrame(() => requestAnimationFrame(() => ov.classList.add('show')));
  });
}
function closeConfirm(result) {
  const fn = confirmResolver;
  confirmResolver = null;
  const ov = $('#confirm-overlay');
  if (ov) {
    ov.classList.remove('show');
    setTimeout(() => { ov.hidden = true; }, 260);
  }
  if (fn) fn(result);
}
const barColor = w => w >= 65 ? 'var(--red)' : w >= 40 ? 'var(--orange)' : w >= 20 ? 'var(--accent)' : 'var(--green)';
function setTitle(t, sub) { $('#app-title').textContent = t; $('#app-sub').textContent = sub || ''; }
function dayDiff(d) {
  if (!d) return null;
  const t = new Date(d + 'T00:00:00');
  return Math.floor((new Date(today() + 'T00:00:00') - t) / 86400000);
}
function agoText(d) {
  const n = dayDiff(d);
  if (n == null) return '未使用';
  if (n <= 0) return '今天';
  if (n === 1) return '昨天';
  if (n < 10) return n + ' 天前';
  return d.slice(5);
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 6000);
}

/* ---------------- 图片 ---------------- */
function compressBlob(src, max = 1400, quality = 0.82) {
  return new Promise((res, rej) => {
    const img = new Image();
    const url = URL.createObjectURL(src);
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      c.toBlob(b => { URL.revokeObjectURL(url); b ? res(b) : rej(new Error('压缩失败')); }, 'image/jpeg', quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('图片读取失败')); };
    img.src = url;
  });
}

async function savePhoto(file, tireId, sessionId) {
  const blob = await compressBlob(file, 1400, 0.82);
  const thumb = await compressBlob(blob, 360, 0.72);
  await put('photos', { id: uid(), tireId, sessionId: sessionId || null, ts: Date.now(), blob, thumb });
}

async function ensureThumb(p) {
  if (p.thumb) return p;
  try {
    p.thumb = await compressBlob(p.blob, 360, 0.72);
    await put('photos', p);
  } catch (e) { /* 老照片没缩略图时退回原图 */ }
  return p;
}

let photoUrls = [];
function clearPhotoUrls() { photoUrls.forEach(u => URL.revokeObjectURL(u)); photoUrls = []; }
function photoURL(blob) { const u = URL.createObjectURL(blob); photoUrls.push(u); return u; }

/* ---------------- 列表 ---------------- */
function needsBackup() {
  if (!state.sessions.length) return false;
  if (!state.backupAt) return true;
  const days = (Date.now() - state.backupAt) / 86400000;
  return days >= REMIND_DAYS || state.sessions.length - state.backupSessions >= REMIND_SESSIONS;
}

function renderBanner() {
  const slot = $('#banner-slot');
  if (!needsBackup()) { slot.innerHTML = ''; return; }
  const never = !state.backupAt;
  slot.innerHTML = `<div class="banner">
    <span class="grow">${never ? '还没有备份过，数据只存在这台手机里' : '距离上次备份已有一段时间'}</span>
    <button class="mini" id="banner-export">立即备份</button>
  </div>`;
  $('#banner-export').onclick = exportZip;
}

function renderList() {
  const chips = $('#chips');
  chips.innerHTML = ['全部', ...STATUS].map(f =>
    `<button class="chip ${state.filter === f ? 'on' : ''}" data-f="${f}">${f}</button>`).join('');
  chips.querySelectorAll('.chip').forEach(c => c.onclick = () => { state.filter = c.dataset.f; renderList(); });

  const q = state.q.trim().toLowerCase();
  const list = state.tires
    .filter(t => state.filter === '全部' || t.status === state.filter)
    .filter(t => !q || [t.id, t.batch, t.model].filter(Boolean).some(v => String(v).toLowerCase().includes(q)))
    .sort((a, b) => STATUS.indexOf(a.status) - STATUS.indexOf(b.status) || a.id.localeCompare(b.id));

  const inStock = state.tires.filter(t => t.status === '在库').length;
  const inspect = state.tires.filter(t => t.status === '待检').length;
  setTitle('轮胎档案', `${state.tires.length} 条 · 在库 ${inStock} · 待检 ${inspect}`);
  renderBanner();

  $('#empty-list').hidden = list.length > 0;
  $('#tire-list').innerHTML = list.map(t => {
    const ss = sessionsOf(t.id);
    const st = statsOf(t, ss);
    const w = Math.round(st.wear);
    return `<div class="swipe" data-id="${esc(t.id)}">
      <div class="swipe-actions"><button type="button" data-sdel="${esc(t.id)}">删除</button></div>
      <button class="tire-card" data-open="${esc(t.id)}">
        <div class="tc-top">
          <span class="tc-id">${esc(t.id)}</span>
          <span class="badge st-${esc(t.status)}">${esc(t.status)}</span>
        </div>
        <div class="tc-meta">${esc([t.batch ? '批次 ' + t.batch : '', t.model, t.position !== '未装配' ? t.position : ''].filter(Boolean).join(' · ') || '未填写型号')}</div>
        <div class="tc-bar"><i style="width:${Math.max(2, w)}%;background:${barColor(w)}"></i></div>
        <div class="tc-foot">
          <span>热循环 <b>${st.cycles}</b></span>
          <span>沟深 <b>${st.tread == null ? '—' : st.tread}</b> mm</span>
          <span>最近 <b>${esc(agoText(st.lastUsed))}</b></span>
        </div>
      </button>
    </div>`;
  }).join('');
  $('#tire-list').querySelectorAll('[data-sdel]').forEach(b => b.onclick = () => deleteTire(b.dataset.sdel));
  bindSwipe();
}

/* ---------------- 滑动删除 ---------------- */
let openSwipeEl = null, suppressTap = false;
function bindSwipe() {
  $$('#tire-list .swipe').forEach(w => {
    const card = w.querySelector('.tire-card');
    if (!card) return;
    let sx = 0, sy = 0, dx = 0, mode = null, moved = false, opened = false;
    const W = 92;
    const close = () => {
      opened = false;
      card.style.transform = '';
      if (openSwipeEl === w) openSwipeEl = null;
    };
    w._closeSwipe = close;
    w.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) return;
      sx = e.touches[0].clientX; sy = e.touches[0].clientY;
      dx = 0; mode = null; moved = false;
    }, { passive: true });
    w.addEventListener('touchmove', e => {
      const t = e.touches[0];
      const mx = t.clientX - sx, my = t.clientY - sy;
      if (!mode) {
        if (Math.abs(mx) < 7 && Math.abs(my) < 7) return;
        mode = Math.abs(mx) > Math.abs(my) * 1.3 ? 'x' : 'y';
        if (mode === 'x') {
          if (openSwipeEl && openSwipeEl !== w) openSwipeEl._closeSwipe();
          w.classList.add('dragging');
        }
      }
      if (mode !== 'x') return;
      if (e.cancelable) e.preventDefault();
      moved = true;
      const base = opened ? -W : 0;
      dx = Math.max(-W - 16, Math.min(0, mx + base));
      card.style.transform = `translateX(${dx}px)`;
    }, { passive: false });
    const end = () => {
      if (mode === 'x') {
        w.classList.remove('dragging');
        const shouldOpen = dx < -W * 0.4;
        opened = shouldOpen;
        card.style.transform = shouldOpen ? `translateX(${-W}px)` : '';
        openSwipeEl = shouldOpen ? w : (openSwipeEl === w ? null : openSwipeEl);
        if (moved) {
          suppressTap = true;
          setTimeout(() => { suppressTap = false; }, 280);
        }
      }
      mode = null;
    };
    w.addEventListener('touchend', end, { passive: true });
    w.addEventListener('touchcancel', end, { passive: true });
    card.addEventListener('click', e => {
      if (suppressTap) { e.preventDefault(); e.stopPropagation(); return; }
      if (opened) { e.preventDefault(); close(); return; }
      openDetail(card.dataset.open);
    }, true);
  });
}
window.addEventListener('scroll', () => { if (openSwipeEl) openSwipeEl._closeSwipe(); }, { passive: true });

async function deleteTire(id) {
  const tire = state.tires.find(t => t.id === id);
  if (!tire) return;
  const ss = sessionsOf(id);
  const ps = await byTire('photos', id);
  try {
    await tx(['tires', 'sessions', 'photos'], 'readwrite', tr => {
      tr.objectStore('tires').delete(id);
      ss.forEach(s => tr.objectStore('sessions').delete(s.id));
      ps.forEach(p => tr.objectStore('photos').delete(p.id));
    });
  } catch (e) {
    toast('删除失败：' + (e.message || '未知错误'));
    return;
  }
  await reload();
  renderList();
  toast('已删除 ' + id, {
    label: '撤销',
    onClick: async () => {
      try {
        await tx(['tires', 'sessions', 'photos'], 'readwrite', tr => {
          tr.objectStore('tires').put(tire);
          ss.forEach(s => tr.objectStore('sessions').put(s));
          ps.forEach(p => tr.objectStore('photos').put(p));
        });
        await reload();
        renderList();
        toast('已恢复 ' + id);
      } catch (e) {
        toast('恢复失败：' + (e.message || '未知错误'));
      }
    }
  });
}

/* ---------------- 详情 ---------------- */
async function openDetail(id) {
  const tire = state.tires.find(t => t.id === id);
  if (!tire) { toast('档案不存在'); return; }
  state.view = 'detail';
  state.currentTire = id;
  $('#view-list').hidden = true;
  $('#view-data').hidden = true;
  $('#view-detail').hidden = false;
  $('#btn-back').hidden = false;
  $('#fab').hidden = true;

  const ss = sessionsOf(id);
  const st = statsOf(tire, ss);
  const est = estimateLeft(tire, ss);
  const warns = warningsOf(tire, st, ss);
  clearPhotoUrls();
  let photos = await byTire('photos', id);
  photos = await Promise.all(photos.map(ensureThumb));
  photos.sort((a, b) => b.ts - a.ts);

  setTitle(tire.id, `${tire.model || '未填写型号'} · 批次 ${tire.batch || '—'}`);

  const strip = photos.length
    ? `<div class="photo-strip">${photos.map(p => `<img src="${photoURL(p.thumb || p.blob)}" data-pid="${esc(p.id)}" alt="">`).join('')}</div>`
    : `<p style="color:#5f6a79;font-size:13px">还没有照片，点「添加照片」记录胎面状态</p>`;

  const dayGroups = {};
  ss.forEach(s => { (dayGroups[s.date || '未填日期'] = dayGroups[s.date || '未填日期'] || []).push(s); });
  const timeline = Object.keys(dayGroups).length
    ? Object.entries(dayGroups).map(([date, arr]) => {
        const laps = arr.reduce((a, s) => a + (+s.laps || 0), 0);
        const cyc = arr.reduce((a, s) => a + (+s.heatCycles || 0), 0);
        return `<div class="day-head"><b>${esc(date)}</b><span>${arr.length} 次 · ${laps} 圈 · 热循环 ${cyc}</span></div>
        <div class="timeline">${arr.map(s => {
          const ps = photos.filter(p => p.sessionId === s.id);
          return `<div class="tl ${s.damage && s.damage !== '无' ? 'tl-dmg' : ''}">
            <div class="tl-head"><b>${esc(s.event)}</b><time>${esc(s.date)}</time></div>
            <div class="tl-meta">${[
              s.laps ? s.laps + ' 圈' : '', s.km ? s.km + ' km' : '',
              '热循环 ' + (s.heatCycles || 1),
              s.tread !== '' && s.tread != null ? '沟深 ' + s.tread + 'mm' : '',
              s.pCold ? '冷压 ' + s.pCold + 'psi' : '', s.pHot ? '热压 ' + s.pHot + 'psi' : ''
            ].filter(Boolean).join(' · ')}</div>
            ${s.damage && s.damage !== '无' ? `<span class="badge dmg" style="display:inline-block;margin-top:6px">${esc(s.damage)}${s.damagePos ? ' · ' + esc(s.damagePos) : ''}</span>` : ''}
            ${s.note ? `<div class="tl-note expandable">${esc(s.note)}</div>` : ''}
            ${ps.length ? `<div class="thumbs">${ps.map(p => `<img src="${photoURL(p.thumb || p.blob)}" data-pid="${esc(p.id)}" alt="">`).join('')}</div>` : ''}
            <div class="tl-ops">
              <button data-edit="${esc(s.id)}">编辑</button>
              <button class="del" data-del="${esc(s.id)}">删除</button>
            </div>
          </div>`;
        }).join('')}</div>`;
      }).join('')
    : `<p style="color:#5f6a79;font-size:13px">暂无使用记录</p>`;

  const posLog = (tire.positionLog || []).slice().reverse();
  const posHTML = posLog.length ? `
    <h2 class="sec">换位记录 <em>${posLog.length}</em></h2>
    <div class="log-list">${posLog.map(p => `<div class="log-item"><span><b>${esc(p.from || '—')}</b> → <b>${esc(p.to)}</b></span><span>${esc(p.at)}</span></div>`).join('')}</div>` : '';

  $('#view-detail').innerHTML = `
    <div class="hero">
      <div class="hero-top">
        <div>
          <div class="hero-id">${esc(tire.id)}</div>
          <div class="hero-meta">${esc([tire.model, tire.batch ? '批次 ' + tire.batch : '', tire.rim ? '轮辋 ' + tire.rim : '', '开胎 ' + (tire.openedAt || '未开胎')].filter(Boolean).join(' · '))}</div>
        </div>
        <span class="badge st-${esc(tire.status)}">${esc(tire.status)}</span>
      </div>
      <div class="wear">
        <div class="wear-head"><span>磨损程度</span><b>${st.tread == null ? '暂无测量' : Math.round(st.wear) + '%'}</b></div>
        <div class="wear-bar"><i style="width:${Math.max(2, Math.round(st.wear))}%;background:${barColor(st.wear)}"></i></div>
      </div>
      <div class="status-row">${STATUS.map(s => `<button class="st-chip ${tire.status === s ? 'on' : ''}" data-st="${s}">${s}</button>`).join('')}</div>
    </div>
    <div class="stat-grid">
      <div class="stat"><b>${st.count}</b><span>使用次数</span></div>
      <div class="stat"><b>${st.laps}</b><span>累计圈数</span></div>
      <div class="stat"><b>${st.cycles}</b><span>热循环</span></div>
      <div class="stat"><b>${st.tread == null ? '—' : st.tread}</b><span>当前沟深</span></div>
    </div>
    ${est != null ? `<p class="hint">按热循环磨损趋势估算：约还能跑 <b style="color:#fff">${est}</b> 次${est === 0 ? '，建议更换' : ''}</p>` : ''}
    ${warns.length ? `<div class="warn-box">${warns.map(w => `<div class="warn warn-${w.l}">● ${esc(w.t)}</div>`).join('')}</div>` : ''}
    <div class="actions">
      <button class="btn primary" id="a-add">＋ 记录一次使用</button>
      <button class="btn" id="a-photo">添加照片</button>
      <button class="btn" id="a-edit">编辑档案</button>
    </div>
    ${tire.note ? `<p class="hint expandable" style="background:var(--card);border-color:var(--line);color:#c2cbd9">${esc(tire.note)}</p>` : ''}
    <h2 class="sec">照片 <em>${photos.length}</em></h2>
    ${strip}
    <h2 class="sec">使用记录 <em>${st.count}</em></h2>
    ${timeline}
    ${posHTML}
    <div style="height:12px"></div>
  `;

  $('#a-add').onclick = () => openSessionSheet(tire.id, st.tread);
  setupExpand($('#view-detail'));
  $('#a-photo').onclick = () => pickPhotos(tire.id, null);
  $('#a-edit').onclick = () => openTireSheet(tire);
  $$('#view-detail .st-chip').forEach(b => b.onclick = () => changeStatus(tire, b.dataset.st));
  $$('#view-detail [data-pid]').forEach(img => img.onclick = () => {
    const p = photos.find(x => x.id === img.dataset.pid);
    if (p) openViewer(p, img.src, () => openDetail(tire.id));
  });
  $$('#view-detail [data-edit]').forEach(b => b.onclick = () => {
    const s = state.sessions.find(x => x.id === b.dataset.edit);
    if (s) openSessionSheet(tire.id, st.tread, s);
  });
  $$('#view-detail [data-del]').forEach(b => b.onclick = () => deleteSession(tire.id, b.dataset.del));
}

async function changeStatus(tire, status) {
  if (tire.status === status) return;
  if (status === '报废' && !(await askConfirm(`把 ${tire.id} 标记为报废？`))) return;
  const prev = tire.status;
  tire.status = status;
  try {
    await put('tires', tire);
  } catch (e) {
    tire.status = prev;
    toast('保存失败：' + (e.message || '未知错误'));
    return;
  }
  // put 已成功落盘；reload 失败不影响数据，仅刷新当前视图，不再误报保存失败
  try { await reload(); } catch (e) { /* 忽略，内存已是最新 */ }
  openDetail(tire.id);
  toast('状态已改为 ' + status);
}

async function deleteSession(tireId, sid) {
  const s = state.sessions.find(x => x.id === sid);
  if (!s) return;
  const ps = (await byTire('photos', tireId)).filter(p => p.sessionId === sid);
  try {
    await tx(['sessions', 'photos'], 'readwrite', t => {
      t.objectStore('sessions').delete(sid);
      ps.forEach(p => t.objectStore('photos').delete(p.id));
    });
  } catch (e) {
    toast('删除失败：' + (e.message || '未知错误'));
    return;
  }
  await reload();
  openDetail(tireId);
  toast('记录已删除', {
    label: '撤销',
    onClick: async () => {
      try {
        await tx(['sessions', 'photos'], 'readwrite', t => {
          t.objectStore('sessions').put(s);
          ps.forEach(p => t.objectStore('photos').put(p));
        });
        await reload();
        openDetail(tireId);
        toast('已恢复');
      } catch (e) {
        toast('恢复失败：' + (e.message || '未知错误'));
      }
    }
  });
}

/* ---------------- 文本展开 ---------------- */
function setupExpand(scope) {
  if (!scope) return;
  scope.querySelectorAll('.expandable').forEach(el => {
    if (el.dataset.exp) return;
    el.dataset.exp = '1';
    if (el.scrollHeight <= el.clientHeight + 6) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'expand-btn';
    b.textContent = '展开全文';
    b.onclick = () => {
      const open = el.classList.toggle('open');
      b.textContent = open ? '收起' : '展开全文';
    };
    el.after(b);
  });
}

/* ---------------- 下拉刷新 ---------------- */
function setupPull() {
  const view = $('#view-list');
  const ptr = $('#ptr');
  if (!view || !ptr) return;
  const label = ptr.querySelector('span');
  let sy = 0, dist = 0, pulling = false, active = false;
  view.addEventListener('touchstart', e => {
    if (state.view !== 'list' || e.touches.length !== 1) return;
    if ((window.scrollY || document.documentElement.scrollTop || 0) > 0) return;
    sy = e.touches[0].clientY; dist = 0; pulling = true; active = false;
    view.style.transition = 'none';
  }, { passive: true });
  view.addEventListener('touchmove', e => {
    if (!pulling) return;
    const dy = e.touches[0].clientY - sy;
    if (!active) {
      if (dy < 8) return;
      active = true;
      ptr.classList.add('show');
    }
    if (e.cancelable) e.preventDefault();
    dist = Math.min(112, dy * 0.52);
    view.style.transform = 'translateY(' + dist + 'px)';
    ptr.style.setProperty('--rot', (dist * 3.6) + 'deg');
    label.textContent = dist > 64 ? '松开刷新' : '下拉刷新';
    ptr.classList.toggle('ready', dist > 64);
  }, { passive: false });
  const finish = async () => {
    if (!pulling) return;
    pulling = false;
    if (!active) return;
    active = false;
    view.style.transition = 'transform .38s cubic-bezier(.22,1.02,.36,1)';
    if (dist > 64) {
      ptr.classList.add('loading');
      label.textContent = '正在刷新';
      view.style.transform = 'translateY(62px)';
      try { await reload(); renderList(); } catch (e) {}
      await new Promise(r => setTimeout(r, 380));
      toast('已刷新');
    }
    view.style.transform = '';
    ptr.classList.remove('show', 'ready', 'loading');
    label.textContent = '下拉刷新';
    setTimeout(() => { view.style.transition = ''; }, 420);
  };
  view.addEventListener('touchend', finish, { passive: true });
  view.addEventListener('touchcancel', finish, { passive: true });
}

/* ---------------- 侧滑返回 ---------------- */
function setupEdgeBack() {
  const detail = $('#view-detail');
  const list = $('#view-list');
  if (!detail || !list) return;
  let sx = null, sy = 0, dx = 0, dragging = false, decided = false;
  const reset = () => {
    detail.style.cssText = '';
    list.style.cssText = '';
    list.hidden = state.view !== 'list';
    sx = null; dragging = false; decided = false;
  };
  detail.addEventListener('touchstart', e => {
    if (state.view !== 'detail' || e.touches.length !== 1) return;
    const x = e.touches[0].clientX;
    if (x > 30) return;
    sx = x; sy = e.touches[0].clientY; dx = 0; dragging = false; decided = false;
  }, { passive: true });
  detail.addEventListener('touchmove', e => {
    if (sx == null) return;
    const t = e.touches[0];
    const mx = t.clientX - sx, my = t.clientY - sy;
    if (!decided) {
      if (Math.abs(mx) < 6 && Math.abs(my) < 6) return;
      decided = true;
      dragging = mx > 0 && Math.abs(mx) > Math.abs(my) * 1.2;
      if (dragging) {
        list.hidden = false;
        list.style.cssText = 'position:fixed;inset:0;z-index:0;transition:none;transform:translateX(-16%) scale(.96)';
        detail.style.cssText = 'position:fixed;inset:0;z-index:6;background:var(--bg);transition:none';
      }
    }
    if (!dragging) return;
    if (e.cancelable) e.preventDefault();
    dx = Math.max(0, Math.min(window.innerWidth, mx));
    const p = dx / Math.max(1, window.innerWidth);
    detail.style.transform = 'translateX(' + dx + 'px)';
    detail.style.opacity = String(1 - p * 0.2);
    list.style.transform = 'translateX(' + (-16 * (1 - p)) + '%) scale(' + (0.96 + 0.04 * p) + ')';
  }, { passive: false });
  const end = () => {
    if (sx == null || !dragging) { sx = null; return; }
    const w = window.innerWidth;
    detail.style.transition = 'transform .34s cubic-bezier(.22,1.02,.36,1),opacity .34s';
    list.style.transition = 'transform .34s cubic-bezier(.22,1.02,.36,1)';
    if (dx > w * 0.3) {
      detail.style.transform = 'translateX(100%)';
      detail.style.opacity = '0';
      list.style.transform = 'translateX(0) scale(1)';
      setTimeout(() => { reset(); goList(); }, 330);
    } else {
      detail.style.transform = '';
      detail.style.opacity = '';
      list.style.transform = 'translateX(-16%) scale(.96)';
      setTimeout(reset, 330);
    }
    sx = null; dragging = false;
  };
  detail.addEventListener('touchend', end, { passive: true });
  detail.addEventListener('touchcancel', end, { passive: true });
}

/* ---------------- 弹层 ---------------- */
let draftFlush = null;
function openSheet(html) {
  draftFlush = null;
  const ov = $('#overlay');
  $('#sheet').innerHTML = html;
  ov.classList.remove('closing');
  ov.hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => ov.classList.add('open')));
}
function closeSheet() {
  if (draftFlush) { try { draftFlush(); } catch (e) {} draftFlush = null; }
  const ov = $('#overlay');
  ov.classList.remove('open');
  ov.classList.add('closing');
  setTimeout(() => { ov.hidden = true; ov.classList.remove('closing'); $('#sheet').innerHTML = ''; }, 440);
}

/* ---------------- 轮胎表单 ---------------- */
async function openTireSheet(tire) {
  const isNew = !tire;
  const t = tire || {
    id: '', batch: '', model: '', newTread: 4, status: '在库',
    position: '未装配', openedAt: today(), rim: '', note: ''
  };
  openSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-head"><h2>${isNew ? '新建轮胎档案' : '编辑 ' + esc(t.id)}</h2><button id="s-x">✕</button></div>
    <form class="form" id="tire-form">
      <div class="row">
        <label>胎号 *<input id="f-id" value="${esc(t.id)}" placeholder="F001" autocapitalize="characters" autocomplete="off" ${isNew ? '' : 'readonly style="opacity:.55"'}></label>
        <label>批次<input id="f-batch" value="${esc(t.batch || '')}" placeholder="B1" autocomplete="off"></label>
      </div>
      <label>型号<input id="f-model" value="${esc(t.model || '')}" placeholder="Hoosier 20.5×7.0-13 R25B" autocomplete="off"></label>
      <div class="row">
        <label>状态<select id="f-status">${STATUS.map(s => `<option ${t.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
        <label>装配位置<select id="f-pos">${POSITIONS.map(p => `<option ${t.position === p ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
      </div>
      <div class="row">
        <label>开胎日期<input id="f-open" type="date" value="${esc(t.openedAt || '')}"></label>
        <label>新胎沟深 mm<input id="f-new" type="number" inputmode="decimal" step="0.1" min="1" max="12" value="${esc(t.newTread || 4)}"></label>
      </div>
      <label>轮辋<input id="f-rim" value="${esc(t.rim || '')}" placeholder="7J-13" autocomplete="off"></label>
      <label>备注<textarea id="f-note" rows="2" placeholder="用途、来源、异常情况">${esc(t.note || '')}</textarea></label>
      <div class="form-actions">
        <button type="button" class="btn" id="s-cancel">取消</button>
        <button type="submit" class="btn primary">保存</button>
      </div>
      ${isNew ? '<button type="button" class="link-btn" id="f-batch-add">批量新建一批轮胎 →</button>'
              : '<button type="button" class="danger-link" id="f-del">删除这条档案及其所有记录</button>'}
    </form>
  `);
  $('#s-x').onclick = closeSheet;
  $('#s-cancel').onclick = closeSheet;

  const draftKeyT = isNew ? 'tire:new' : null;
  let tireTimer = null;
  if (draftKeyT) {
    const snap = () => ({
      id: $('#f-id').value, batch: $('#f-batch').value, model: $('#f-model').value,
      status: $('#f-status').value, pos: $('#f-pos').value, open: $('#f-open').value,
      newTread: $('#f-new').value, rim: $('#f-rim').value, note: $('#f-note').value
    });
    const d = await getDraft(draftKeyT);
    if (d && d.data) {
      const v = d.data;
      const set = (sel, val) => { const el = $(sel); if (el && val !== undefined && val !== null) el.value = val; };
      set('#f-id', v.id); set('#f-batch', v.batch); set('#f-model', v.model);
      set('#f-status', v.status); set('#f-pos', v.pos); set('#f-open', v.open);
      set('#f-new', v.newTread); set('#f-rim', v.rim); set('#f-note', v.note);
      attachDraftHint('#tire-form', async () => {
        clearTimeout(tireTimer); draftFlush = null;
        await clearDraft(draftKeyT); closeSheet(); toast('草稿已清除');
      });
    }
    const schedule = () => {
      clearTimeout(tireTimer);
      tireTimer = setTimeout(() => saveDraft(draftKeyT, snap()).catch(() => {}), 500);
    };
    $('#tire-form').addEventListener('input', schedule);
    $('#tire-form').addEventListener('change', schedule);
    draftFlush = () => { clearTimeout(tireTimer); saveDraft(draftKeyT, snap()).catch(() => {}); };
  }

  if (isNew) $('#f-batch-add').onclick = () => openBatchSheet();
  if (!isNew) {
    $('#f-del').onclick = async () => {
      if (!(await askConfirm(`删除 ${t.id} 及其全部记录和照片？`))) return;
      const ps = await byTire('photos', t.id);
      const ss = sessionsOf(t.id);
      try {
        await tx(['tires', 'sessions', 'photos'], 'readwrite', tr => {
          tr.objectStore('tires').delete(t.id);
          ss.forEach(s => tr.objectStore('sessions').delete(s.id));
          ps.forEach(p => tr.objectStore('photos').delete(p.id));
        });
      } catch (e) {
        toast('删除失败：' + (e.message || '未知错误'));
        return;
      }
      await reload(); closeSheet(); goList();
      toast('已删除 ' + t.id, {
        label: '撤销',
        onClick: async () => {
          try {
            await tx(['tires', 'sessions', 'photos'], 'readwrite', tr => {
              tr.objectStore('tires').put(t);
              ss.forEach(s => tr.objectStore('sessions').put(s));
              ps.forEach(p => tr.objectStore('photos').put(p));
            });
            await reload(); renderList();
            toast('已恢复 ' + t.id);
          } catch (e) {
            toast('恢复失败：' + (e.message || '未知错误'));
          }
        }
      });
    };
  }
  $('#tire-form').onsubmit = async e => {
    e.preventDefault();
    const id = $('#f-id').value.trim().toUpperCase();
    if (!id) { toast('胎号不能为空'); return; }
    if (isNew && state.tires.some(x => x.id === id)) { toast('该胎号已存在'); return; }
    const newTread = +$('#f-new').value;
    if (!(newTread >= 1 && newTread <= 12)) { toast('新胎沟深应在 1–12mm 之间'); return; }
    const position = $('#f-pos').value;
    const data = {
      id,
      batch: $('#f-batch').value.trim(),
      model: $('#f-model').value.trim(),
      status: $('#f-status').value,
      position,
      openedAt: $('#f-open').value,
      newTread,
      rim: $('#f-rim').value.trim(),
      note: $('#f-note').value.trim(),
      createdAt: tire ? tire.createdAt : new Date().toISOString(),
      positionLog: tire ? (tire.positionLog || []).slice() : []
    };
    if (tire && tire.position !== position) data.positionLog.push({ from: tire.position, to: position, at: today() });
    try {
      await put('tires', data);
      if (draftKeyT) { clearTimeout(tireTimer); draftFlush = null; await clearDraft(draftKeyT); }
      await reload();
      closeSheet();
      toast(isNew ? '档案已建立' : '已保存');
      openDetail(id);
    } catch (err) {
      toast('保存失败：' + (err.message || '未知错误'));
    }
  };
}

/* ---------------- 批量建卡 ---------------- */
function openBatchSheet() {
  openSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-head"><h2>批量新建轮胎</h2><button id="b-x">✕</button></div>
    <form class="form" id="batch-form">
      <div class="row">
        <label>前缀<input id="b-prefix" value="F" maxlength="4" autocapitalize="characters" autocomplete="off"></label>
        <label>起始序号<input id="b-start" type="number" inputmode="numeric" min="1" value="1"></label>
      </div>
      <div class="row">
        <label>数量<input id="b-count" type="number" inputmode="numeric" min="1" max="50" value="10"></label>
        <label>编号位数<input id="b-pad" type="number" inputmode="numeric" min="1" max="5" value="3"></label>
      </div>
      <div class="row">
        <label>批次<input id="b-batch" placeholder="B1" autocomplete="off"></label>
        <label>新胎沟深 mm<input id="b-new" type="number" inputmode="decimal" step="0.1" value="4"></label>
      </div>
      <label>型号<input id="b-model" placeholder="Hoosier 20.5×7.0-13 R25B" autocomplete="off"></label>
      <label>状态<select id="b-status">${STATUS.map(s => `<option>${s}</option>`).join('')}</select></label>
      <div class="form-actions">
        <button type="button" class="btn" id="b-cancel">取消</button>
        <button type="submit" class="btn primary">生成</button>
      </div>
    </form>
  `);
  $('#b-x').onclick = closeSheet;
  $('#b-cancel').onclick = closeSheet;
  $('#batch-form').onsubmit = async e => {
    e.preventDefault();
    const prefix = $('#b-prefix').value.trim().toUpperCase();
    const start = +$('#b-start').value;
    const count = +$('#b-count').value;
    const pad = +$('#b-pad').value;
    if (!prefix) { toast('前缀不能为空'); return; }
    if (!(count >= 1 && count <= 50)) { toast('数量应在 1–50 之间'); return; }
    const base = {
      batch: $('#b-batch').value.trim(),
      model: $('#b-model').value.trim(),
      status: $('#b-status').value,
      position: '未装配',
      openedAt: '',
      rim: '', note: '', positionLog: [],
      newTread: +$('#b-new').value || 4,
      createdAt: new Date().toISOString()
    };
    const made = [];
    for (let i = 0; i < count; i++) {
      const id = prefix + String(start + i).padStart(pad, '0');
      if (state.tires.some(t => t.id === id) || made.some(t => t.id === id)) continue;
      made.push({ ...base, id });
    }
    if (!made.length) { toast('这些编号都已存在'); return; }
    await tx(['tires'], 'readwrite', t => made.forEach(v => t.objectStore('tires').put(v)));
    await reload(); closeSheet(); goList();
    toast(`新建 ${made.length} 套${made.length < count ? '，跳过重复 ' + (count - made.length) + ' 套' : ''}`);
  };
}

/* ---------------- 使用记录表单 ---------------- */
let pendingPhotos = [];
let pendingUrls = [];

async function openSessionSheet(tireId, lastTread, edit) {
  const tire = state.tires.find(t => t.id === tireId);
  pendingPhotos = [];
  pendingUrls.forEach(u => URL.revokeObjectURL(u));
  pendingUrls = [];
  const s = edit || null;
  openSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-head"><h2>${s ? '编辑记录' : '记录使用'} · ${esc(tireId)}</h2><button id="s-x">✕</button></div>
    <form class="form" id="sess-form">
      <div class="row">
        <label>日期<input id="s-date" type="date" value="${esc(s ? s.date : today())}"></label>
        <label>项目<select id="s-event">${EVENTS.map(e => `<option ${s && s.event === e ? 'selected' : ''}>${e}</option>`).join('')}</select></label>
      </div>
      <div class="row">
        <label>圈数<input id="s-laps" type="number" inputmode="numeric" min="0" max="300" step="1" value="${s && s.laps !== '' ? esc(s.laps) : ''}" placeholder="0"></label>
        <label>里程 km<input id="s-km" type="number" inputmode="decimal" min="0" max="500" step="0.1" value="${s && s.km !== '' ? esc(s.km) : ''}" placeholder="0"></label>
        <label>热循环<input id="s-hc" type="number" inputmode="numeric" min="1" max="20" step="1" value="${s ? esc(s.heatCycles || 1) : 1}"></label>
      </div>
      <div class="row">
        <label>冷胎压 psi<input id="s-pc" type="number" inputmode="decimal" min="0" max="60" step="0.5" value="${s && s.pCold !== '' ? esc(s.pCold) : ''}" placeholder="24"></label>
        <label>热胎压 psi<input id="s-ph" type="number" inputmode="decimal" min="0" max="60" step="0.5" value="${s && s.pHot !== '' ? esc(s.pHot) : ''}" placeholder="27"></label>
      </div>
      <div class="row">
        <label>本次后沟深 mm<input id="s-tread" type="number" inputmode="decimal" step="0.1" min="0.5" max="12" value="${s ? esc(s.tread) : (lastTread != null ? lastTread : (tire.newTread || 4))}"></label>
        <label>损坏<select id="s-damage">${DAMAGES.map(d => `<option ${s && s.damage === d ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
      </div>
      <label>损坏位置<input id="s-dpos" value="${s ? esc(s.damagePos || '') : ''}" placeholder="如：右前胎肩、胎面中央" autocomplete="off"></label>
      <label>备注<textarea id="s-note" rows="2" placeholder="胎温、圈速、路面、异常">${s ? esc(s.note || '') : ''}</textarea></label>
      <div>
        <p style="font-size:12.5px;color:var(--muted);margin-bottom:8px">照片（拍下胎面，损坏处更要多拍）</p>
        <div class="photo-pick" id="pick-list"><button type="button" class="pick" id="pick-add">＋</button></div>
        <input type="file" id="pick-input" accept="image/*" multiple hidden>
      </div>
      <div class="form-actions">
        <button type="button" class="btn" id="s-cancel">取消</button>
        ${s ? '' : '<button type="button" class="btn" id="s-save-next">保存并继续</button>'}
        <button type="submit" class="btn primary">${s ? '保存修改' : '保存'}</button>
      </div>
    </form>
  `);
  $('#s-x').onclick = closeSheet;
  $('#s-cancel').onclick = closeSheet;

  const draftKey = s ? `session:edit:${s.id}` : `session:new:${tireId}`;
  let draftTimer = null;
  const snapDraft = () => ({
    date: $('#s-date').value, event: $('#s-event').value,
    laps: $('#s-laps').value, km: $('#s-km').value, hc: $('#s-hc').value,
    pc: $('#s-pc').value, ph: $('#s-ph').value, tread: $('#s-tread').value,
    damage: $('#s-damage').value, dpos: $('#s-dpos').value, note: $('#s-note').value
  });
  const scheduleDraft = () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => saveDraft(draftKey, snapDraft(), pendingPhotos).catch(() => {}), 500);
  };
  draftFlush = () => { clearTimeout(draftTimer); saveDraft(draftKey, snapDraft(), pendingPhotos).catch(() => {}); };
  const draft = await getDraft(draftKey);
  if (draft) {
    const v = draft.data || {};
    const set = (sel, val) => { const el = $(sel); if (el && val !== undefined && val !== null) el.value = val; };
    set('#s-date', v.date); set('#s-event', v.event); set('#s-laps', v.laps);
    set('#s-km', v.km); set('#s-hc', v.hc); set('#s-pc', v.pc); set('#s-ph', v.ph);
    set('#s-tread', v.tread); set('#s-damage', v.damage); set('#s-dpos', v.dpos); set('#s-note', v.note);
    if (Array.isArray(draft.photos) && draft.photos.length) {
      pendingPhotos = draft.photos.map(d => typeof d === 'string' ? dataURLToBlob(d) : d).filter(Boolean);
    }
    attachDraftHint('#sess-form', async () => {
      clearTimeout(draftTimer); draftFlush = null;
      await clearDraft(draftKey); closeSheet(); toast('草稿已清除');
    });
  }
  $('#sess-form').addEventListener('input', scheduleDraft);
  $('#sess-form').addEventListener('change', scheduleDraft);

  $('#pick-add').onclick = () => $('#pick-input').click();
  $('#pick-input').onchange = e => {
    Array.from(e.target.files).forEach(f => pendingPhotos.push(f));
    renderPickList();
    scheduleDraft();
    e.target.value = '';
  };
  renderPickList();

  const collect = () => {
    const num = id => { const v = $(id).value; return v === '' ? '' : Number(v); };
    const check = (id, min, max, label) => {
      const v = num(id);
      if (v !== '' && (!isFinite(v) || v < min || v > max)) { toast(`${label}应在 ${min}–${max} 之间`); return false; }
      return true;
    };
    if (!check('#s-laps', 0, 300, '圈数')) return null;
    if (!check('#s-km', 0, 500, '里程')) return null;
    if (!check('#s-hc', 1, 20, '热循环')) return null;
    if (!check('#s-pc', 0, 60, '冷胎压')) return null;
    if (!check('#s-ph', 0, 60, '热胎压')) return null;
    if (!check('#s-tread', 0.5, 12, '沟深')) return null;
    return {
      id: s ? s.id : uid(),
      tireId,
      date: $('#s-date').value || today(),
      event: $('#s-event').value,
      laps: num('#s-laps'), km: num('#s-km'),
      heatCycles: num('#s-hc') || 1,
      pCold: num('#s-pc'), pHot: num('#s-ph'),
      tread: num('#s-tread'),
      damage: $('#s-damage').value,
      damagePos: $('#s-dpos').value.trim(),
      note: $('#s-note').value.trim(),
      createdAt: s ? s.createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  };

  async function save(keepGoing) {
    const data = collect();
    if (!data) return;
    // 先把所有照片压缩到内存：任一失败就中止，不写任何东西，避免半成品
    const photoRecs = [];
    for (let i = 0; i < pendingPhotos.length; i++) {
      try {
        const blob = await compressBlob(pendingPhotos[i], 1400, 0.82);
        const thumb = await compressBlob(blob, 360, 0.72);
        photoRecs.push({ id: uid(), tireId, sessionId: data.id, ts: Date.now(), blob, thumb });
      } catch (err) {
        toast(`第 ${i + 1} 张照片无法处理，已中止保存`);
        return;
      }
    }
    try {
      // session + 照片 + 轮胎状态在同一事务写入，要么全成要么全回滚
      const stores = ['sessions', 'photos'];
      if (tire && !tire.openedAt) stores.push('tires');
      await tx(stores, 'readwrite', tr => {
        tr.objectStore('sessions').put(data);
        photoRecs.forEach(p => tr.objectStore('photos').put(p));
        if (tire && !tire.openedAt) {
          tire.openedAt = data.date;
          if (tire.status === '在库') tire.status = '已开胎';
          tr.objectStore('tires').put(tire);
        }
      });
      clearTimeout(draftTimer); draftFlush = null; await clearDraft(draftKey);
      await reload();
      if (keepGoing) {
        closeSheet();
        setTimeout(() => {
          if (state.view === 'detail') openDetail(tireId);
          openSessionSheet(tireId, data.tread);
          toast('已保存，继续记录');
        }, 260);
      } else {
        closeSheet();
        toast(s ? '已保存' : '已记录');
        openDetail(tireId);
      }
    } catch (e) {
      toast('保存失败：' + (e.message || '未知错误'));
    }
  }

  $('#sess-form').onsubmit = e => { e.preventDefault(); save(false); };
  if (!s) $('#s-save-next').onclick = () => save(true);

  async function renderPickList() {
    const box = $('#pick-list');
    if (!box) return;
    box.querySelectorAll('img').forEach(n => n.remove());
    pendingUrls.forEach(u => URL.revokeObjectURL(u));
    pendingUrls = [];
    if (s) {
      const existing = await byTire('photos', tireId);
      existing.filter(p => p.sessionId === s.id).forEach(p => {
        const u = URL.createObjectURL(p.thumb || p.blob);
        pendingUrls.push(u);
        const img = document.createElement('img');
        img.src = u;
        img.onclick = async () => {
          if (!(await askConfirm('删除这张照片？'))) return;
          await del('photos', p.id);
          if (state.view === 'detail') openDetail(tireId);
          openSessionSheet(tireId, lastTread, s);
        };
        box.appendChild(img);
      });
    }
    pendingPhotos.forEach((f, i) => {
      const u = URL.createObjectURL(f);
      pendingUrls.push(u);
      const img = document.createElement('img');
      img.src = u;
      img.className = 'del-badge';
      img.onclick = () => { pendingPhotos.splice(i, 1); renderPickList(); scheduleDraft(); };
      box.appendChild(img);
    });
  }
}

/* ---------------- 单张照片 ---------------- */
function pickPhotos(tireId, sessionId) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.onchange = async () => {
    const files = Array.from(input.files);
    if (!files.length) return;
    toast('正在保存 ' + files.length + ' 张…');
    let ok = 0; const failed = [];
    for (const f of files) {
      try { await savePhoto(f, tireId, sessionId); ok++; }
      catch (e) { console.warn(e); failed.push(f.name || '(未命名)'); }
    }
    if (ok === files.length) toast('照片已保存');
    else toast(`保存 ${ok}/${files.length} 张，失败：${failed.join('、')}`);
    if (state.view === 'detail') openDetail(tireId); else renderList();
  };
  input.click();
}

let viewerPhoto = null, viewerAfter = null;
function openViewer(photo, url, after) {
  viewerPhoto = photo; viewerAfter = after;
  $('#viewer-img').src = url;
  $('#viewer-del').hidden = !photo;
  $('#viewer').hidden = false;
}
function closeViewer() {
  $('#viewer').hidden = true;
  $('#viewer-img').src = '';
  viewerPhoto = null; viewerAfter = null;
}

/* ---------------- 视图切换 ---------------- */
function setActiveTab(name) {
  const tabs = { list: $('#tab-list'), data: $('#tab-data') };
  Object.keys(tabs).forEach(k => {
    const el = tabs[k], on = k === name;
    el.classList.toggle('on', on);
    if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  });
  requestAnimationFrame(moveTabMarker);
}
function moveTabMarker() {
  const m = $('#tab-marker');
  const active = document.querySelector('.tabbar .tab.on');
  if (!m || !active) return;
  m.style.top = active.offsetTop + 'px';
  m.style.height = active.offsetHeight + 'px';
  m.style.width = active.offsetWidth + 'px';
  m.style.transform = 'translateX(' + active.offsetLeft + 'px)';
  m.style.opacity = '1';
}
function goList() {
  state.view = 'list';
  $('#view-detail').hidden = true;
  $('#view-data').hidden = true;
  $('#view-list').hidden = false;
  $('#btn-back').hidden = true;
  $('#fab').hidden = false;
  clearPhotoUrls();
  renderList();
  setActiveTab('list');
}
function goData() {
  state.view = 'data';
  $('#view-detail').hidden = true;
  $('#view-list').hidden = true;
  $('#view-data').hidden = false;
  $('#btn-back').hidden = true;
  $('#fab').hidden = true;
  clearPhotoUrls();
  setTitle('数据与备份', '全部存在本机');
  renderData();
  setActiveTab('data');
}

async function renderData() {
  const photos = await all('photos');
  let usage = '—', persisted = false, ratio = 0, quotaMB = 0;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      const u = est.usage || 0, q = est.quota || 0;
      usage = u > 1048576 ? (u / 1048576).toFixed(1) + ' MB' : Math.round(u / 1024) + ' KB';
      if (q > 0) { ratio = u / q; quotaMB = q / 1048576; }
    }
    if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted();
  } catch (e) {}

  $('#data-stat').innerHTML = `
    <div><b>${state.tires.length}</b><span>轮胎档案</span></div>
    <div><b>${state.sessions.length}</b><span>使用记录</span></div>
    <div><b>${photos.length}</b><span>照片</span></div>
    <div><b>${usage}</b><span>占用空间</span></div>
  `;
  const warn = ratio >= 0.8;
  $('#tip-storage').className = 'tip' + (warn ? ' warn' : (persisted ? ' good' : ''));
  const storageText = warn
    ? `空间紧张：已用约 ${Math.round(ratio * 100)}%（共 ${quotaMB.toFixed(0)} MB），照片占了大部分。建议先导出备份，再删除旧照片或较早记录，否则可能存不进新数据。`
    : (persisted
      ? '系统已同意长期保留，但仍会在「清除网站数据」或删除 App 时被清掉。'
      : '系统只做了尽力保留，长期不打开或空间紧张时可能被回收，请定期导出备份。');
  $('#tip-storage').innerHTML = `<b>存储状态</b><br>${storageText}`;

  const last = state.backupAt ? new Date(state.backupAt) : null;
  $('#tip-backup').innerHTML = `<b>上次备份</b><br>${last
    ? last.toLocaleString('zh-CN', { hour12: false }) + (state.sessions.length - state.backupSessions > 0 ? `，之后新增 ${state.sessions.length - state.backupSessions} 条记录` : '，已是最新')
    : '还没有备份过。建议现在导出一份，存到「文件」App 或 iCloud Drive。'}`;
  renderBannerInto('#data-banner');
}

function renderBannerInto(sel) {
  const slot = $(sel);
  if (!needsBackup()) { slot.innerHTML = ''; return; }
  slot.innerHTML = `<div class="banner info">
    <span class="grow">${state.backupAt ? '有新增记录，建议备份一次' : '还没有备份过，建议现在导出'}</span>
    <button class="mini" id="banner-export2">导出</button>
  </div>`;
  $('#banner-export2').onclick = exportZip;
}

/* ---------------- 备份：ZIP / CSV ---------------- */
async function exportZip() {
  try {
    if (!window.JSZip) throw new Error('打包组件未加载');
    const [tires, sessions, photos] = await Promise.all([all('tires'), all('sessions'), all('photos')]);
    const totalBytes = photos.reduce((sum, p) => sum + (p.blob && p.blob.size ? p.blob.size : 0), 0);
    // 照片很多或很大时，全量读入内存打包可能让 iOS Safari 崩溃，先预警
    if (photos.length > 200 || totalBytes > 100 * 1048576) {
      const mb = (totalBytes / 1048576).toFixed(0);
      if (!(await askConfirm(`共 ${photos.length} 张照片、约 ${mb} MB，打包时会全部读入内存，旧设备可能闪退。建议分批导出，仍要继续吗？`))) return;
    }
    toast('正在打包…');
    const zip = new JSZip();
    const meta = [];
    photos.forEach(p => {
      const name = `photos/${p.id}.jpg`;
      zip.file(name, p.blob);
      meta.push({ id: p.id, tireId: p.tireId, sessionId: p.sessionId || null, ts: p.ts, file: name });
    });
    zip.file('data.json', JSON.stringify({
      app: 'tirelog', version: 2, exportedAt: new Date().toISOString(),
      tires, sessions, photos: meta
    }));
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    download(blob, `tirelog-${today()}.zip`);
    await setMeta('backup', { at: Date.now(), tires: tires.length, sessions: sessions.length });
    await reload();
    if (state.view === 'list') renderBanner();
    if (state.view === 'data') renderData();
    toast(`已导出 ${(blob.size / 1048576).toFixed(1)} MB，请存到「文件」App`);
  } catch (e) {
    toast('导出失败：' + (e.message || '未知错误'));
  }
}

function exportCSV() {
  const rows = [['胎号', '批次', '型号', '状态', '日期', '项目', '圈数', '里程km', '热循环', '冷胎压psi', '热胎压psi', '沟深mm', '损坏', '损坏位置', '备注']];
  const tireMap = new Map(state.tires.map(t => [t.id, t]));
  state.sessions
    .slice()
    .sort((a, b) => (a.tireId || '').localeCompare(b.tireId || '') || (a.date || '').localeCompare(b.date || ''))
    .forEach(s => {
      const t = tireMap.get(s.tireId) || {};
      rows.push([s.tireId, t.batch || '', t.model || '', t.status || '', s.date || '', s.event || '',
        s.laps, s.km, s.heatCycles, s.pCold, s.pHot, s.tread, s.damage || '', s.damagePos || '', s.note || '']);
    });
  const csv = '\ufeff' + rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `tirelog-${today()}.csv`);
  toast('CSV 已导出');
}

/** 校验导入数据：剥离缺少主键或类型错误的记录，避免脏数据入库 */
function sanitizeImport(payload) {
  const okTire = t => t && typeof t === 'object' && typeof t.id === 'string' && t.id.trim();
  const okSess = s => s && typeof s === 'object' && typeof s.id === 'string' && s.id
    && typeof s.tireId === 'string' && s.tireId;
  const okPhoto = p => p && typeof p === 'object' && typeof p.id === 'string' && p.id && p.blob instanceof Blob;
  const tires = (payload.tires || []).filter(okTire);
  const sessions = (payload.sessions || []).filter(okSess);
  const photos = (payload.photos || []).filter(okPhoto);
  const dropped = (payload.tires?.length || 0) - tires.length
    + (payload.sessions?.length || 0) - sessions.length
    + (payload.photos?.length || 0) - photos.length;
  return { tires, sessions, photos, dropped };
}

/* ---------------- 恢复 ---------------- */
async function importFile(file, mode) {
  try {
    toast('正在读取备份…');
    let payload;
    if (/\.json$/i.test(file.name)) {
      const data = JSON.parse(await file.text());
      if (data.app !== 'tirelog' || !Array.isArray(data.tires)) throw new Error('不是本应用的备份文件');
      const photos = [];
      for (const p of (data.photos || [])) {
        if (!p.data) continue;
        photos.push({ id: p.id || uid(), tireId: p.tireId, sessionId: p.sessionId || null, ts: p.ts || Date.now(), blob: await (await fetch(p.data)).blob(), thumb: null });
      }
      payload = { tires: data.tires, sessions: data.sessions || [], photos };
    } else {
      const zip = await JSZip.loadAsync(file);
      const entry = zip.file('data.json');
      if (!entry) throw new Error('压缩包里没有 data.json');
      const data = JSON.parse(await entry.async('string'));
      if (data.app !== 'tirelog' || !Array.isArray(data.tires)) throw new Error('不是本应用的备份文件');
      const photos = [];
      for (const p of (data.photos || [])) {
        const f = p.file && zip.file(p.file);
        if (!f) continue;
        photos.push({ id: p.id || uid(), tireId: p.tireId, sessionId: p.sessionId || null, ts: p.ts || Date.now(), blob: await f.async('blob'), thumb: null });
      }
      payload = { tires: data.tires, sessions: data.sessions || [], photos };
    }

    const san = sanitizeImport(payload);
    // 校验 session 的 tireId 必须对应真实存在的轮胎：替换模式仅看导入的，合并模式还要算上现有的
    const importedTireIds = new Set(san.tires.map(x => x.id));
    const validTireIds = mode === 'replace'
      ? importedTireIds
      : new Set([...importedTireIds, ...state.tires.map(x => x.id)]);
    const beforeS = san.sessions.length;
    san.sessions = san.sessions.filter(s => validTireIds.has(s.tireId));
    san.dropped += beforeS - san.sessions.length;

    if (!san.tires.length && !san.sessions.length && !san.photos.length) {
      throw new Error('备份里没有有效记录');
    }
    payload = { tires: san.tires, sessions: san.sessions, photos: san.photos };
    if (san.dropped) toast(`已跳过 ${san.dropped} 条无效记录`);

    if (mode === 'replace') {
      if (!(await askConfirm(`覆盖本机现有 ${state.tires.length} 套档案、${state.sessions.length} 条记录？原数据会被替换。`))) return;
      await bulkReplace(payload, { clearMeta: true });
      if (window.TireSync) TireSync.reconcileAll().catch(() => {}); // 覆盖后让云端对齐本地
      toast('已覆盖恢复');
    } else {
      const r = await bulkMerge(payload);
      toast(`已合并：新增 ${r.tires} 套 / ${r.sessions} 条 / ${r.photos} 张照片`);
    }
    await reload();
    goList();
  } catch (e) {
    toast('恢复失败：' + (e.message || '未知错误'));
  }
}

/* ---------------- 扫码 ---------------- */
let scanner = null, scanActive = false, fileScanner = null, scanProcessing = false;

function normalizeCode(raw) {
  let s = String(raw).trim();
  try { const u = new URL(s); s = u.pathname.split('/').filter(Boolean).pop() || s; } catch (e) {}
  return s.toUpperCase().replace(/\s+/g, '');
}

async function startScan() {
  scanProcessing = false;
  $('#scan-overlay').hidden = false;
  $('#scan-hint').textContent = '把胎侧的二维码放进取景框';
  if (!window.Html5Qrcode) { $('#scan-hint').textContent = '扫码组件未加载，可直接手输胎号'; return; }
  try {
    scanner = new Html5Qrcode('qr-reader', { verbose: false });
    scanActive = true;
    await scanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: (w, h) => { const m = Math.min(w, h); const s = Math.round(m * 0.72); return { width: s, height: s }; } },
      text => onScanned(text),
      () => {}
    );
  } catch (e) {
    scanActive = false;
    $('#scan-hint').textContent = '相机没启动成功：点下面「从相册选」，或直接手输胎号';
  }
}

async function stopScan() {
  try { if (scanner && scanActive) await scanner.stop(); } catch (e) {}
  try { if (scanner) scanner.clear(); } catch (e) {}
  scanner = null; scanActive = false;
  $('#scan-overlay').hidden = true;
}

async function onScanned(text) {
  if (scanProcessing) return;
  const id = normalizeCode(text);
  if (!id) return;
  scanProcessing = true; // 阻止相机停稳前的重复解码再次触发
  stopScan();
  if (state.tires.some(t => t.id === id)) openDetail(id);
  else if (await askConfirm(`没有找到「${id}」的档案，现在建档？`)) openTireSheet({ id });
}

/* ---------------- 服务更新 ---------------- */
function setupSW() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  const showBar = worker => {
    const bar = $('#sw-bar');
    bar.hidden = false;
    $('#sw-reload').onclick = () => { bar.hidden = true; worker.postMessage({ type: 'SKIP_WAITING' }); };
  };
  navigator.serviceWorker.register('sw.js').then(reg => {
    if (reg.waiting && navigator.serviceWorker.controller) showBar(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (!w) return;
      w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) showBar(w);
      });
    });
    setInterval(() => reg.update().catch(() => {}), 3600000);
  }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !window.__reloading) { window.__reloading = true; location.reload(); }
  });
}

/* ---------------- iOS 键盘 ---------------- */
function setupViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const apply = () => document.documentElement.style.setProperty('--vvh', vv.height + 'px');
  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);
  apply();
  document.addEventListener('focusin', e => {
    if (!e.target.matches('input, select, textarea')) return;
    setTimeout(() => { try { e.target.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) {} }, 260);
  });
}

/* ---------------- 事件 ---------------- */
function bind() {
  $('#btn-back').onclick = goList;
  $('#fab').onclick = () => openTireSheet(null);
  $('#q').oninput = e => {
    state.q = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderList, 70);
  };
  $('#tab-list').onclick = () => goList();
  $('#tab-data').onclick = () => goData();
  $('#tab-scan').onclick = startScan;
  window.addEventListener('resize', moveTabMarker);
  window.addEventListener('load', moveTabMarker);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => moveTabMarker());
  $('#scan-close').onclick = stopScan;
  $('#scan-go').onclick = async () => {
    const v = normalizeCode($('#scan-input').value);
    if (!v) return;
    $('#scan-input').value = '';
    const exists = state.tires.some(t => t.id === v);
    stopScan();
    if (exists) openDetail(v);
    else if (await askConfirm(`没有找到「${v}」的档案，现在建档？`)) openTireSheet({ id: v });
  };
  $('#scan-album').onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.onchange = async () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      try {
        if (!fileScanner) fileScanner = new Html5Qrcode('qr-reader-file', { verbose: false });
        const text = await fileScanner.scanFile(f, false);
        onScanned(text);
      } catch (e) {
        toast('这张图没识别出二维码，试试手动输入');
      }
    };
    inp.click();
  };
  $('#viewer-close').onclick = closeViewer;
  $('#viewer-del').onclick = async () => {
    if (!viewerPhoto) return;
    if (!(await askConfirm('删除这张照片？'))) return;
    const photo = viewerPhoto, after = viewerAfter;
    closeViewer();
    try {
      await del('photos', photo.id);
      if (after) after();
      toast('照片已删除', {
        label: '撤销',
        onClick: async () => {
          try {
            await put('photos', photo);
            if (after) after();
            toast('已恢复');
          } catch (e) {
            toast('恢复失败：' + (e.message || '未知错误'));
          }
        }
      });
    } catch (e) {
      toast('删除失败：' + (e.message || '未知错误'));
    }
  };
  $('#btn-export').onclick = exportZip;
  $('#btn-csv').onclick = exportCSV;
  $('#btn-import').onclick = () => $('#import-file').click();
  $('#import-file').onchange = e => {
    const f = e.target.files[0];
    const mode = $('#restore-mode').value;
    e.target.value = '';
    if (f) importFile(f, mode);
  };
  $('#btn-clear').onclick = async () => {
    if (!(await askConfirm('清空本机全部档案、记录和照片？建议先导出备份。'))) return;
    await bulkReplace({ tires: [], sessions: [], photos: [] }, { clearMeta: true });
    await reload(); goList(); toast('已清空');
  };
  $('#overlay').onclick = e => { if (e.target === $('#overlay')) closeSheet(); };
  $('#confirm-cancel').onclick = () => closeConfirm(false);
  $('#confirm-ok').onclick = () => closeConfirm(true);
  $('#confirm-overlay').onclick = e => { if (e.target.id === 'confirm-overlay') closeConfirm(false); };
  bindAuth();
}

/* ---------------- 启动 ---------------- */
let _splashHidden = false;
/** 首帧渲染完成后淡出启动动画；保证最短展示时间，避免闪一下 */
function hideSplash() {
  if (_splashHidden) return;
  _splashHidden = true;
  const el = document.getElementById('splash');
  if (!el) return;
  const minMs = 560;
  const start = window.__splashStart || Date.now();
  const wait = Math.max(0, minMs - (Date.now() - start));
  const fade = () => {
    el.classList.add('hide');
    setTimeout(() => { try { el.remove(); } catch (e) {} }, 380);
  };
  // 双 rAF 确保列表首帧已绘制（iOS Safari 需两帧）
  if (wait <= 16) requestAnimationFrame(() => requestAnimationFrame(fade));
  else setTimeout(() => requestAnimationFrame(fade), wait);
}
function showBootError(e) {
  hideSplash();
  $('#boot-error').hidden = false;
  $('#boot-msg').textContent = e && e.message ? e.message : String(e || '');
}

/* ---------------- 深浅色 ---------------- */
let themeAnimTimer = null;
function initTheme() {
  const btn = $('#theme-btn');
  const meta = $('#theme-color');
  const status = $('#status-style');
  const apply = (t, persist) => {
    const root = document.documentElement;
    if (persist) {
      root.classList.add('theme-anim');
      clearTimeout(themeAnimTimer);
      themeAnimTimer = setTimeout(() => root.classList.remove('theme-anim'), 460);
    }
    root.dataset.theme = t;
    if (meta) meta.setAttribute('content', t === 'light' ? '#F4F1EA' : '#0B0B0C');
    if (status) status.setAttribute('content', t === 'light' ? 'default' : 'black-translucent');
    if (persist) { try { localStorage.setItem('tirelog-theme', t); } catch (e) {} }
  };
  apply(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark', false);
  if (btn) btn.addEventListener('click', () => {
    apply(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light', true);
  });
}

/* ---------------- 云端登录（Supabase） ---------------- */
let authMode = 'login';
function showAuth() {
  const v = document.getElementById('auth-view'); if (v) v.hidden = false;
  const lo = document.getElementById('btn-logout'); if (lo) lo.hidden = true;
}
function hideAuth() {
  const v = document.getElementById('auth-view'); if (v) v.hidden = true;
  const lo = document.getElementById('btn-logout'); if (lo) lo.hidden = false;
}
function setAuthMsg(m, isError) {
  const el = document.getElementById('auth-msg');
  if (el) { el.textContent = m || ''; el.style.color = isError ? '#e06363' : '#7fb069'; }
}
function bindAuth() {
  document.querySelectorAll('.auth-tab').forEach(b => {
    b.onclick = () => {
      authMode = b.dataset.mode;
      document.querySelectorAll('.auth-tab').forEach(x => x.classList.toggle('on', x === b));
      const sb = document.getElementById('auth-submit');
      if (sb) sb.textContent = authMode === 'login' ? '登录' : '注册';
      setAuthMsg('');
    };
  });
  const sb = document.getElementById('auth-submit'); if (sb) sb.onclick = authSubmit;
  const pw = document.getElementById('auth-password');
  if (pw) pw.addEventListener('keydown', e => { if (e.key === 'Enter') authSubmit(); });
  const lo = document.getElementById('btn-logout');
  if (lo) lo.onclick = async () => { if (window.TireSync) await TireSync.signOut(); showAuth(); };
}
async function authSubmit() {
  if (!window.TireSync || !TireSync.isConfigured()) { setAuthMsg('云端未配置：请先在 config.js 填入 Supabase 信息', true); return; }
  const email = (document.getElementById('auth-email').value || '').trim();
  const password = document.getElementById('auth-password').value || '';
  if (!email || !password) { setAuthMsg('请填写邮箱和密码', true); return; }
  if (password.length < 6) { setAuthMsg('密码至少 6 位', true); return; }
  setAuthMsg(authMode === 'login' ? '登录中…' : '注册中…', false);
  try {
    if (authMode === 'signup') {
      await TireSync.signUp(email, password);
      try { await TireSync.signIn(email, password); await afterLogin(); }
      catch (e) { setAuthMsg('注册成功，请先到邮箱点击验证链接，再回来登录', true); }
    } else {
      await TireSync.signIn(email, password);
      await afterLogin();
    }
  } catch (e) {
    let m = e && e.message ? e.message : '操作失败';
    if (/Email not confirmed/i.test(m)) m = '请先到邮箱点击验证链接';
    else if (/Invalid login credentials/i.test(m)) m = '邮箱或密码错误';
    else if (/already registered/i.test(m)) m = '该邮箱已注册，请直接登录';
    setAuthMsg(m, true);
  }
}
async function afterLogin() {
  hideAuth();
  if (window.TireSync) { try { await TireSync.start(); } catch (e) { console.warn('[sync] start error', e); } }
  await reload();
  goList();
  hideSplash();
}
async function enterAppOrAuth() {
  if (window.TireSync && TireSync.isConfigured()) {
    TireSync.onAuthChange(async s => { if (s) { await afterLogin(); } else { showAuth(); } });
    let sess = null;
    try { sess = await TireSync.getSession(); } catch (e) {}
    if (sess) { await afterLogin(); return; }
  }
  showAuth();
  hideSplash();
}

(async function init() {
  initTheme();
  try {
    bind();
    setupPull();
    setupEdgeBack();
    setupViewport();
    db = await openDB();
    if (window.TireSync) { TireSync.init(db); TireSync.onChange(() => { reload().catch(() => {}); }); }
    await reload();                     // 先从本地渲染（离线秒开）
    cleanupDrafts().catch(() => {});
    await enterAppOrAuth();             // 已登录→启动同步+主界面；未登录→登录页
    setupSW();
    try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
  } catch (e) {
    console.error(e);
    showBootError(e);
  }
})();
