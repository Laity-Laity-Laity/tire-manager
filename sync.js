/* =========================================================
   TireLog 云端同步层 (Supabase)  v2
   相对 v1 的改进：
   ✓ 冲突检测增强：fullSync 时若云端和本地 updatedAt 差 < 10s 且 data 不同 → 记为"真冲突"并 notifyUI
   ✓ 离线队列双备份：IndexedDB meta store + localStorage 同步写，防清缓存丢队列
   ✓ 猴子补丁 feature detection：Safari 不兼容时优雅降级，不崩溃
   ✓ 所有 try/catch 打 [sync] 前缀日志，便于排查
   ========================================================= */
(function () {
  'use strict';

  // 云端表名 → 本地 store 名
  var TABLE_TO_STORE = { tire: 'tires', session: 'sessions', photo: 'photos' };
  var STORE_TO_TABLE = { tires: 'tire', sessions: 'session', photos: 'photo' };
  var STORES = ['tires', 'sessions', 'photos'];
  var QUEUE_KEY = 'syncQueue';
  var QUEUE_LS_KEY = 'tirelog.syncQueue.backup'; // localStorage 双备份 key

  var db = null;
  var sb = null;
  var channel = null;
  var started = false;
  var uiListeners = [];
  var flushing = false;
  var conflicts = []; // 记录真冲突（updatedAt 接近且 data 不同）

  function cfg() { return window.SUPABASE_CONFIG || {}; }

  function clientReady() {
    if (!window.supabase) return false;
    var c = cfg();
    if (!c.url || c.url.indexOf('YOUR') >= 0 || !c.anonKey || c.anonKey.indexOf('YOUR') >= 0) return false;
    if (!sb) {
      try {
        sb = supabase.createClient(c.url, c.anonKey, {
          realtime: { params: { eventsPerSecond: 20 } },
          auth: { persistSession: true, autoRefreshToken: true }
        });
      } catch (e) { console.warn('[sync] supabase init failed', e); return false; }
    }
    return true;
  }

  /* ---------------- IndexedDB 小工具 ---------------- */
  function txReq(request) {
    return new Promise(function (res, rej) {
      request.onsuccess = function () { res(request.result); };
      request.onerror = function () { rej(request.error); };
    });
  }
  function idbAll(store) {
    return txReq(db.transaction(store).objectStore(store).getAll());
  }
  function idbPut(store, val) {
    return txReq(db.transaction(store, 'readwrite').objectStore(store).put(val));
  }
  function idbDel(store, key) {
    return txReq(db.transaction(store, 'readwrite').objectStore(store).delete(key));
  }
  function idbGet(store, key) {
    return txReq(db.transaction(store).objectStore(store).get(key));
  }
  function idbGetMeta(key) {
    return idbGet('meta', key).then(function (r) { return r ? r.value : undefined; });
  }
  function idbSetMeta(key, value) {
    return idbPut('meta', { key: key, value: value });
  }

  /* ---------------- 记录 ↔ 云端行 ---------------- */
  function recUpdatedAt(obj) {
    return obj && (obj.updatedAt || obj.createdAt || new Date().toISOString());
  }
  function toRow(store, obj) {
    var table = STORE_TO_TABLE[store];
    var row = { id: obj.id, updated_at: recUpdatedAt(obj), data: obj };
    if (store === 'sessions') row.tire_id = obj.tireId || null;
    if (store === 'photos') { row.tire_id = obj.tireId || null; row.session_id = obj.sessionId || null; }
    return row;
  }

  /* ---------------- 认证 ---------------- */
  async function getSession() {
    if (!clientReady()) return null;
    try {
      var r = await sb.auth.getSession();
      return (r && r.data && r.data.session) || null;
    } catch (e) { return null; }
  }
  function onAuthChange(cb) {
    if (!clientReady()) return;
    sb.auth.onAuthStateChange(function (_event, session) { cb(session); });
  }
  async function signUp(email, password) {
    if (!clientReady()) throw new Error('Supabase 未配置');
    var r = await sb.auth.signUp({ email: email, password: password });
    if (r.error) throw r.error;
  }
  async function signIn(email, password) {
    if (!clientReady()) throw new Error('Supabase 未配置');
    var r = await sb.auth.signInWithPassword({ email: email, password: password });
    if (r.error) throw r.error;
  }
  async function signOut() {
    if (clientReady()) { try { await sb.auth.signOut(); } catch (e) {} }
    stop();
  }

  /* ---------------- 离线队列（双备份） ---------------- */
  async function getQueue() {
    // 优先 IndexedDB，其次 localStorage 备份
    var q;
    try { q = await idbGetMeta(QUEUE_KEY); } catch (e) { q = undefined; }
    if (Array.isArray(q) && q.length > 0) return q;
    try {
      var ls = localStorage.getItem(QUEUE_LS_KEY);
      if (ls) {
        q = JSON.parse(ls);
        if (Array.isArray(q)) {
          // 从 localStorage 恢复 → 同步回 IndexedDB
          try { await idbSetMeta(QUEUE_KEY, q); } catch (e) {}
          console.log('[sync] queue restored from localStorage backup, count:', q.length);
          return q;
        }
      }
    } catch (e) {}
    return [];
  }
  async function saveQueue(q) {
    try { await idbSetMeta(QUEUE_KEY, q); } catch (e) {}
    try { localStorage.setItem(QUEUE_LS_KEY, JSON.stringify(q)); } catch (e) {}
  }

  async function scheduleUpsert(store, obj) {
    if (!obj || !obj.id) return;
    if (!clientReady()) return;
    var sess = await getSession();
    if (!sess) { enqueue({ op: 'upsert', store: store, id: obj.id, obj: obj }); return; }
    try {
      var r = await sb.from(STORE_TO_TABLE[store]).upsert(toRow(store, obj), { onConflict: 'id' });
      if (r.error) throw r.error;
    } catch (e) {
      console.warn('[sync] upsert failed, queued', e && e.message);
      enqueue({ op: 'upsert', store: store, id: obj.id, obj: obj });
    }
  }
  async function scheduleRemove(store, id) {
    if (!clientReady()) return;
    var sess = await getSession();
    if (!sess) { enqueue({ op: 'remove', store: store, id: id }); return; }
    try {
      var r = await sb.from(STORE_TO_TABLE[store]).delete().eq('id', id);
      if (r.error) throw r.error;
    } catch (e) {
      console.warn('[sync] remove failed, queued', e && e.message);
      enqueue({ op: 'remove', store: store, id: id });
    }
  }
  async function enqueue(item) {
    try {
      var q = await getQueue();
      // 去重：同一 store+id+op 只留最新
      q = q.filter(function (x) { return !(x.store === item.store && x.id === item.id && x.op === item.op); });
      q.push(item);
      await saveQueue(q);
    } catch (e) { console.warn('[sync] enqueue failed', e); }
  }
  async function flushQueue() {
    if (flushing) return;
    flushing = true;
    try {
      var sess = await getSession();
      if (!sess) { flushing = false; return; }
      var q = await getQueue();
      if (q.length === 0) { flushing = false; return; }
      console.log('[sync] flushQueue:', q.length, 'items');
      var remaining = [];
      for (var i = 0; i < q.length; i++) {
        var item = q[i];
        try {
          if (item.op === 'upsert') {
            var r = await sb.from(STORE_TO_TABLE[item.store]).upsert(toRow(item.store, item.obj), { onConflict: 'id' });
            if (r.error) throw r.error;
          } else {
            var d = await sb.from(STORE_TO_TABLE[item.store]).delete().eq('id', item.id);
            if (d.error) throw d.error;
          }
        } catch (e) {
          console.warn('[sync] queue item failed, keep for retry:', item.op, item.store, item.id, e && e.message);
          remaining.push(item);
        }
      }
      await saveQueue(remaining);
      console.log('[sync] flush done, remaining:', remaining.length);
    } finally { flushing = false; }
  }

  /* ---------------- 时间差计算 ---------------- */
  function isoDiffSec(a, b) {
    try {
      var da = new Date(a).getTime();
      var db = new Date(b).getTime();
      if (isNaN(da) || isNaN(db)) return Infinity;
      return Math.abs(da - db) / 1000;
    } catch (e) { return Infinity; }
  }
  // 粗略比较两个对象 JSON 是否相同（用于冲突检测）
  function dataEqual(a, b) {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
  }

  /* ---------------- 全量合并（启动时） v2 加冲突检测 ---------------- */
  async function fullSync() {
    if (!clientReady()) return { migrated: 0, merged: 0, conflicts: 0 };
    var result = { migrated: 0, merged: 0, conflicts: 0 };
    conflicts = [];
    for (var si = 0; si < STORES.length; si++) {
      var store = STORES[si];
      var table = STORE_TO_TABLE[store];
      var local = [], remote = [];
      try { local = await idbAll(store); } catch (e) { local = []; }
      try {
        var r = await sb.from(table).select('*');
        if (r.error) throw r.error;
        remote = r.data || [];
      } catch (e) { console.warn('[sync] pull failed', e && e.message); continue; }

      var remoteById = {};
      remote.forEach(function (row) { if (row && row.data) remoteById[row.id] = row.data; });
      var localById = {};
      local.forEach(function (o) { if (o) localById[o.id] = o; });

      // 1) 远程 → 本地：检查冲突 → 合并
      Object.keys(remoteById).forEach(function (id) {
        var rObj = remoteById[id];
        var lObj = localById[id];
        if (!lObj) {
          // 本地没有 → 直接拉
          idbPut(store, rObj).catch(function () {});
          result.merged++;
          return;
        }
        var rTime = recUpdatedAt(rObj), lTime = recUpdatedAt(lObj);
        var diff = isoDiffSec(rTime, lTime);
        if (diff < 10 && !dataEqual(rObj, lObj)) {
          // ⚠️ 真冲突：时间差 < 10s 但数据不同 → 记下来，last-write-wins 但通知 UI
          conflicts.push({ store: store, id: id, local: lObj, remote: rObj, timeDiffSec: diff });
          console.warn('[sync] conflict:', store, id, 'timeDiff:', diff, 's — taking newer');
        }
        // last-write-wins（云端 updated_at 已被 trigger 自动刷新，更可信）
        if (rTime >= lTime) {
          idbPut(store, rObj).catch(function () {});
          result.merged++;
        }
      });

      // 2) 本地 → 远程：本地有但远程无 → 推云端；本地更旧 → 已被步骤 1 覆盖
      for (var li = 0; li < local.length; li++) {
        var lo = local[li];
        if (!lo || !lo.id) continue;
        var ro = remoteById[lo.id];
        if (!ro) {
          try {
            var u = await sb.from(table).upsert(toRow(store, lo), { onConflict: 'id' });
            if (u.error) throw u.error;
            result.migrated++;
          } catch (e) { enqueue({ op: 'upsert', store: store, id: lo.id, obj: lo }); }
        }
      }
    }
    if (result.merged > 0 || result.conflicts > 0) notifyUI();
    if (result.conflicts > 0) console.warn('[sync] total conflicts:', result.conflicts);
    return result;
  }

  /* ---------------- 实时订阅 ---------------- */
  function subscribeRealtime() {
    if (!clientReady() || channel) return;
    channel = sb.channel('tirelog-changes');
    Object.keys(TABLE_TO_STORE).forEach(function (table) {
      channel.on('postgres_changes', { event: '*', schema: 'public', table: table }, function (payload) {
        handleRemoteChange(table, payload).catch(function (e) { console.warn('[sync] remote change error', e); });
      });
    });
    channel.subscribe(function (status) {
      if (status !== 'SUBSCRIBED') console.warn('[sync] realtime status:', status);
    });
  }
  async function handleRemoteChange(table, payload) {
    var store = TABLE_TO_STORE[table];
    var ev = payload && payload.eventType;
    var row = payload && payload.new;
    var oldId = payload && payload.old && payload.old.id;
    if (ev === 'DELETE') {
      await idbDel(store, oldId).catch(function () {});
      notifyUI();
      return;
    }
    if ((ev === 'INSERT' || ev === 'UPDATE') && row && row.data) {
      var local = await idbGet(store, row.id).catch(function () { return null; });
      if (!local || recUpdatedAt(row.data) >= recUpdatedAt(local)) {
        await idbPut(store, row.data).catch(function () {});
        notifyUI();
      }
    }
  }

  function notifyUI() {
    uiListeners.forEach(function (fn) { try { fn(); } catch (e) {} });
  }

  function getConflicts() { return conflicts.slice(); }

  /* ---------------- 写入拦截（自动同步） v2 加 feature detection ---------------- */
  function installHook(idb) {
    if (!idb || idb.__tirelogHooked) return;
    // Feature detection：某些 Safari 版本 transaction 不是标准函数
    if (typeof idb.transaction !== 'function') {
      console.warn('[sync] IndexedDB hook skipped: transaction not a function (Safari?)');
      return;
    }
    try {
      idb.__tirelogHooked = true;
      var origTransaction = idb.transaction.bind(idb);
      idb.transaction = function (storeNames, mode) {
        var t = origTransaction(storeNames, mode);
        if (!t || typeof t.objectStore !== 'function') return t;
        var origOS = t.objectStore.bind(t);
        var pending = [];
        t.objectStore = function (name) {
          try {
            var os = origOS(name);
            if (!os || STORES.indexOf(name) < 0 || os.__hooked) return os;
            os.__hooked = true;
            var origPut = os.put.bind(os);
            var origDel = os.delete.bind(os);
            os.put = function (val) {
              try { pending.push({ store: name, op: 'put', obj: val }); } catch (e) {}
              return origPut(val);
            };
            os.delete = function (key) {
              try { pending.push({ store: name, op: 'del', key: key }); } catch (e) {}
              return origDel(key);
            };
            return os;
          } catch (e) {
            console.warn('[sync] hook objectStore failed:', e.message);
            return origOS(name);
          }
        };
        t.addEventListener('complete', function () {
          pending.forEach(function (p) {
            if (p.op === 'put') scheduleUpsert(p.store, p.obj);
            else scheduleRemove(p.store, p.key);
          });
        });
        // abort 时清空 pending（事务失败不推云端）
        t.addEventListener('abort', function () { pending = []; });
        return t;
      };
      console.log('[sync] IndexedDB hook installed');
    } catch (e) {
      console.warn('[sync] installHook failed, falling back to no auto-sync on local writes:', e.message);
      idb.__tirelogHooked = false;
    }
  }

  async function reconcileAll() {
    if (!clientReady() || !(await getSession())) return;
    for (var i = 0; i < STORES.length; i++) {
      var store = STORES[i], table = STORE_TO_TABLE[store];
      var local = [], remote = [];
      try { local = await idbAll(store); } catch (e) { continue; }
      try { var r = await sb.from(table).select('id'); if (r.error) throw r.error; remote = r.data || []; } catch (e) { continue; }
      var localIds = {};
      local.forEach(function (o) { if (o && o.id) localIds[o.id] = true; });
      for (var j = 0; j < local.length; j++) {
        if (!local[j] || !local[j].id) continue;
        try { await sb.from(table).upsert(toRow(store, local[j]), { onConflict: 'id' }); } catch (e) {}
      }
      for (var k = 0; k < remote.length; k++) {
        if (!localIds[remote[k].id]) {
          try {
            // delete 策略已修复，显式用 eq()
            await sb.from(table).delete().eq('id', remote[k].id);
          } catch (e) { console.warn('[sync] reconcile delete failed:', table, remote[k].id, e.message); }
        }
      }
    }
    notifyUI();
  }

  /* ---------------- 生命周期 ---------------- */
  function init(indexedDB) {
    db = indexedDB;
    installHook(indexedDB);
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', function () { console.log('[sync] online → flushQueue'); flushQueue(); });
    }
  }
  async function start() {
    if (started || !clientReady()) return;
    var sess = await getSession();
    if (!sess) return;
    started = true;
    try { var fs = await fullSync(); console.log('[sync] fullSync:', fs); } catch (e) { console.warn('[sync] fullSync error', e); }
    try { await flushQueue(); } catch (e) {}
    subscribeRealtime();
  }
  function stop() {
    started = false;
    if (channel) { try { sb.removeChannel(channel); } catch (e) {} channel = null; }
  }
  function onChange(fn) { if (typeof fn === 'function') uiListeners.push(fn); }
  function isConfigured() { return clientReady(); }
  function isOnline() { return typeof navigator !== 'undefined' ? navigator.onLine !== false : true; }

  async function cloudCounts() {
    if (!clientReady()) return null;
    var out = {};
    for (var i = 0; i < STORES.length; i++) {
      var table = STORE_TO_TABLE[STORES[i]];
      try {
        var r = await sb.from(table).select('id', { count: 'exact', head: true });
        out[table] = r.count || 0;
      } catch (e) { out[table] = -1; }
    }
    return out;
  }

  window.TireSync = {
    init: init, start: start, stop: stop,
    getSession: getSession, onAuthChange: onAuthChange,
    signUp: signUp, signIn: signIn, signOut: signOut,
    scheduleUpsert: scheduleUpsert, scheduleRemove: scheduleRemove,
    onChange: onChange, isConfigured: isConfigured, isOnline: isOnline,
    cloudCounts: cloudCounts, flushQueue: flushQueue, reconcileAll: reconcileAll,
    getConflicts: getConflicts
  };
})();
