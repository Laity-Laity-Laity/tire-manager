/* =========================================================
   TireLog 云端同步层 (Supabase)
   - 本地 IndexedDB 继续作为离线缓存（首屏秒开、离线可用）
   - Supabase 作为云端真相源：持久化 + 多设备/多人共享 + 实时同步
   - 冲突策略：last-write-wins（按 updatedAt ISO 字符串比较）
   - 离线：写入入队，恢复网络自动补推
   依赖：supabase.min.js（全局 supabase）、config.js（window.SUPABASE_CONFIG）
   app.js 在打开 IndexedDB 后调用 TireSync.init(db)
   ========================================================= */
(function () {
  'use strict';

  // 云端表名 → 本地 store 名
  var TABLE_TO_STORE = { tire: 'tires', session: 'sessions', photo: 'photos' };
  var STORE_TO_TABLE = { tires: 'tire', sessions: 'session', photos: 'photo' };
  var STORES = ['tires', 'sessions', 'photos'];
  var QUEUE_KEY = 'syncQueue';

  var db = null;       // IndexedDB 实例（init 时传入）
  var sb = null;       // supabase client
  var channel = null;  // realtime 订阅
  var started = false;
  var uiListeners = [];
  var flushing = false;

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

  /* ---------------- IndexedDB 小工具（独立于 app.js） ---------------- */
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
  // 取记录的更新时间（ISO 字符串），缺失则用创建时间或当前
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

  /* ---------------- 离线队列 ---------------- */
  async function getQueue() {
    var q = await idbGetMeta(QUEUE_KEY);
    return Array.isArray(q) ? q : [];
  }
  async function saveQueue(q) { await idbSetMeta(QUEUE_KEY, q); }

  // app.js 本地写入后调用：推云端，失败则入队
  async function scheduleUpsert(store, obj) {
    if (!obj || !obj.id) return;
    if (!clientReady()) return; // 未配置云端就纯本地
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
          remaining.push(item); // 失败保留，下次重试
        }
      }
      await saveQueue(remaining);
    } finally { flushing = false; }
  }

  /* ---------------- 全量合并（启动时） ---------------- */
  // 云端为空 + 本地有数据 → 迁移上云；否则按 updatedAt 双向合并
  async function fullSync() {
    if (!clientReady()) return { migrated: 0, merged: 0 };
    var result = { migrated: 0, merged: 0 };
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

      // 1) 远程 → 本地：远程更新则覆盖本地
      var localById = {};
      local.forEach(function (o) { if (o) localById[o.id] = o; });
      var changed = false;
      Object.keys(remoteById).forEach(function (id) {
        var rObj = remoteById[id];
        var lObj = localById[id];
        if (!lObj || recUpdatedAt(rObj) > recUpdatedAt(lObj)) {
          idbPut(store, rObj).catch(function () {});
          changed = true;
          result.merged++;
        }
      });

      // 2) 本地 → 远程：本地有但远程无，或本地更新 → 推云端
      for (var li = 0; li < local.length; li++) {
        var lo = local[li];
        if (!lo || !lo.id) continue;
        var ro = remoteById[lo.id];
        if (!ro || recUpdatedAt(lo) > recUpdatedAt(ro)) {
          try {
            var u = await sb.from(table).upsert(toRow(store, lo), { onConflict: 'id' });
            if (u.error) throw u.error;
            result.migrated++;
          } catch (e) { enqueue({ op: 'upsert', store: store, id: lo.id, obj: lo }); }
        }
      }
    }
    if (result.merged > 0) notifyUI();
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
    if (ev === 'DELETE' || (ev === 'DELETE' && oldId)) {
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

  /* ---------------- 写入拦截（自动同步） ---------------- */
  // 拦截 IndexedDB 对 tires/sessions/photos 的 put/delete，事务完成后自动推云端（离线入队）。
  // 未配置云端或未登录时 schedule* 直接 return，不影响纯本地使用。
  function installHook(idb) {
    if (!idb || idb.__tirelogHooked) return;
    idb.__tirelogHooked = true;
    var origTransaction = idb.transaction.bind(idb);
    idb.transaction = function (storeNames, mode) {
      var t = origTransaction(storeNames, mode);
      var origOS = t.objectStore.bind(t);
      var pending = [];
      t.objectStore = function (name) {
        var os = origOS(name);
        if (STORES.indexOf(name) < 0 || os.__hooked) return os;
        os.__hooked = true;
        var origPut = os.put.bind(os);
        var origDel = os.delete.bind(os);
        os.put = function (val) { try { pending.push({ store: name, op: 'put', obj: val }); } catch (e) {} return origPut(val); };
        os.delete = function (key) { try { pending.push({ store: name, op: 'del', key: key }); } catch (e) {} return origDel(key); };
        return os;
      };
      t.addEventListener('complete', function () {
        pending.forEach(function (p) {
          if (p.op === 'put') scheduleUpsert(p.store, p.obj);
          else scheduleRemove(p.store, p.key);
        });
      });
      return t;
    };
  }

  // 让云端与本地完全对齐（导入覆盖后调用）：upsert 本地全部 + 删除云端多余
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
        if (!localIds[remote[k].id]) { try { await sb.from(table).delete().eq('id', remote[k].id); } catch (e) {} }
      }
    }
    notifyUI();
  }

  /* ---------------- 生命周期 ---------------- */
  function init(indexedDB) {
    db = indexedDB;
    installHook(indexedDB);
    // 网络恢复时刷队列
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', function () { flushQueue(); });
    }
  }
  async function start() {
    if (started || !clientReady()) return;
    var sess = await getSession();
    if (!sess) return;
    started = true;
    try { await fullSync(); } catch (e) { console.warn('[sync] fullSync error', e); }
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

  // 统计云端记录数（迁移判断用）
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
    cloudCounts: cloudCounts, flushQueue: flushQueue, reconcileAll: reconcileAll
  };
})();
