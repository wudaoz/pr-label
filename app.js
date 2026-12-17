/* The labelling page: the glue between the page, the copy of the labels kept in this browser, and the server.
   HTML text comes from views.js, the rules from core.js, reading and writing from storage.js.

   How labels travel:
     every edit        -> memory, then (within half a second) this browser's localStorage, one item per block of PRs
     leaving a PR      -> the changed blocks are written to the server
     an edit left alone-> written to the server after FLUSH_DELAY_MS
     next login        -> the server copy and the browser copy are merged PR by PR, the later edit wins */
(function () {
  "use strict";
  var core = window.LabelCore;
  var views = window.LabelViews;
  var storage = window.LabelStorage;
  var cfg = window.LABEL_CONFIG || {};
  var appEl = document.getElementById("app");
  if (!core || !views || !storage || !appEl) {
    return;
  }

  var SHARD = cfg.shardSize > 0 ? Math.floor(cfg.shardSize) : 50;
  var ROUND = cfg.round || "round1";
  var IDLE_CAP_MS = 60000; // a pause longer than this counts as this much working time
  var FLUSH_DELAY_MS = cfg.flushDelayMs > 0 ? cfg.flushDelayMs : cfg.mode === "local" ? 3000 : 90000;
  var RETRY_MS = cfg.retryDelayMs > 0 ? [cfg.retryDelayMs] : [15000, 30000, 60000, 120000, 300000];
  var LOCAL_SAVE_MS = 400;
  var DOC_CACHE = 6;
  var SESSION_KEY = "label.session";
  var TEXT_FIELDS = { what_wrong: true, trigger_condition: true, note: true };

  var S = null; // everything about the logged-in session; null on the login screen
  var entering = false; // a login is on its way

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function byId(id) {
    return document.getElementById(id);
  }

  // the nearest element at or above `node`, inside the app, that carries the attribute
  function withAttr(node, name) {
    while (node && node !== appEl) {
      if (node.nodeType === 1 && node.hasAttribute(name)) {
        return node;
      }
      node = node.parentNode;
    }
    return null;
  }

  /* ---------- what this browser keeps ---------- */

  function localStore() {
    try {
      return window.localStorage;
    } catch (e) {
      return null;
    }
  }

  function sessionStore() {
    try {
      return window.sessionStorage;
    } catch (e) {
      return null;
    }
  }

  function getItem(store, key) {
    try {
      return store.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function setItem(store, key, value) {
    try {
      store.setItem(key, value);
      return true;
    } catch (e) {
      return false;
    }
  }

  function removeItem(store, key) {
    try {
      store.removeItem(key);
    } catch (e) {
      /* nothing to remove */
    }
  }

  function getJson(store, key) {
    var text = getItem(store, key);
    if (!text) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function readSession() {
    return getJson(sessionStore(), SESSION_KEY) || getJson(localStore(), SESSION_KEY);
  }

  function writeSession(annotator, token, remember) {
    var text = JSON.stringify({ annotator: annotator, token: token });
    setItem(sessionStore(), SESSION_KEY, text);
    if (remember) {
      setItem(localStore(), SESSION_KEY, text);
    } else {
      removeItem(localStore(), SESSION_KEY);
    }
  }

  function clearSession() {
    removeItem(sessionStore(), SESSION_KEY);
    removeItem(localStore(), SESSION_KEY);
  }

  function partKey(me, part) {
    return me.prefix + "part." + part;
  }

  function partsCount(me) {
    return Math.ceil(me.index.items.length / SHARD);
  }

  function partOfKey(me, key) {
    return core.partOf(me.pos[key], SHARD);
  }

  // only entries that are objects and belong to a PR of this site
  function cleanLabels(me, labels) {
    var out = {};
    for (var k in labels || {}) {
      if (has(labels, k) && has(me.pos, k) && labels[k] && typeof labels[k] === "object") {
        out[k] = labels[k];
      }
    }
    return out;
  }

  function labelsOfPart(me, part) {
    var out = {};
    var from = part * SHARD;
    var to = Math.min(from + SHARD, me.index.items.length);
    for (var i = from; i < to; i++) {
      var k = me.index.items[i].key;
      if (me.labels[k]) {
        out[k] = me.labels[k];
      }
    }
    return out;
  }

  function loadLocal(me) {
    var out = {};
    var store = localStore();
    for (var p = 0; p < partsCount(me); p++) {
      var v = getJson(store, partKey(me, p));
      if (v && v.labels && typeof v.labels === "object") {
        out = core.mergeLabels(out, cleanLabels(me, v.labels));
      }
    }
    return out;
  }

  function scheduleLocalSave(me, part) {
    me.localPending[part] = true;
    if (me.localTimer) {
      return;
    }
    me.localTimer = setTimeout(function () {
      me.localTimer = null;
      saveLocalNow(me);
    }, LOCAL_SAVE_MS);
  }

  function saveLocalNow(me) {
    if (me.localTimer) {
      clearTimeout(me.localTimer);
      me.localTimer = null;
    }
    var store = localStore();
    var ok = true;
    var parts = Object.keys(me.localPending);
    me.localPending = {};
    parts.forEach(function (p) {
      var part = +p;
      // another tab of this browser may have written this block since we read it
      var stored = getJson(store, partKey(me, part));
      if (stored && stored.labels && typeof stored.labels === "object") {
        adopt(me, cleanLabels(me, stored.labels), true);
      }
      ok = setItem(store, partKey(me, part), JSON.stringify({ labels: labelsOfPart(me, part) })) && ok;
    });
    if (parts.length && me.localOk !== ok) {
      me.localOk = ok;
      if (S === me && me.el) {
        renderSync();
      }
    }
  }

  /* ---------- merging with the server copy ---------- */

  function stampOf(label) {
    return String((label && label.updated_at) || "");
  }

  // Takes over entries that are newer than ours. fromThisBrowser: they come from another tab, not from the server,
  // so they still have to be sent.
  function adopt(me, labels, fromThisBrowser) {
    var taken = [];
    for (var k in labels) {
      if (!has(labels, k)) {
        continue;
      }
      var theirs = labels[k];
      var ours = me.labels[k];
      if (theirs === ours) {
        continue;
      }
      if (!ours || stampOf(theirs) > stampOf(ours)) {
        me.labels[k] = theirs;
        taken.push(k);
        if (fromThisBrowser) {
          me.dirty[partOfKey(me, k)] = true;
        } else {
          me.localPending[partOfKey(me, k)] = true;
        }
      }
    }
    if (taken.length && S === me && me.el) {
      taken.forEach(refreshRow);
      renderProgress();
      if (taken.indexOf(me.current) >= 0) {
        renderForm();
      }
      if (!fromThisBrowser && !me.localTimer) {
        scheduleLocalSave(me, partOfKey(me, taken[0]));
      }
    }
    return taken;
  }

  // Brings memory and the server copy together and notes which blocks still have to be sent.
  function reconcile(me, remote) {
    me.shas = remote.shas || {};
    var theirs = cleanLabels(me, remote.labels || {});
    var taken = [];
    var k;
    for (k in theirs) {
      if (!has(theirs, k)) {
        continue;
      }
      var ours = me.labels[k];
      if (!ours || stampOf(theirs[k]) > stampOf(ours)) {
        me.labels[k] = theirs[k];
        me.localPending[partOfKey(me, k)] = true;
        taken.push(k);
      } else if (stampOf(theirs[k]) === stampOf(ours) && (theirs[k].seconds || 0) > (ours.seconds || 0)) {
        ours.seconds = theirs[k].seconds; // same answer on both sides: keep the longer working time
      }
    }
    for (k in me.labels) {
      if (!has(me.labels, k)) {
        continue;
      }
      var mine = me.labels[k];
      var there = theirs[k];
      if (there ? stampOf(mine) > stampOf(there) : !!mine.updated_at) {
        me.dirty[partOfKey(me, k)] = true;
      }
    }
    me.needRemote = false;
    return taken;
  }

  /* ---------- sending to the server ---------- */

  function anyDirty(me) {
    for (var p in me.dirty) {
      if (has(me.dirty, p)) {
        return true;
      }
    }
    return false;
  }

  function markDirty(me, part) {
    me.dirty[part] = true;
    me.rev[part] = (me.rev[part] || 0) + 1;
    if (S === me && (me.sync.state === "idle" || me.sync.state === "saved")) {
      setSync({ state: "pending" });
    }
    scheduleFlush(me, FLUSH_DELAY_MS);
  }

  // keeps the earlier of an already planned attempt and this one
  function scheduleFlush(me, ms) {
    var due = Date.now() + ms;
    if (me.flushTimer && me.flushDue <= due) {
      return;
    }
    if (me.flushTimer) {
      clearTimeout(me.flushTimer);
    }
    me.flushDue = due;
    me.flushTimer = setTimeout(function () {
      me.flushTimer = null;
      if (S === me) {
        flush();
      }
    }, ms);
  }

  function isRateLimit(e) {
    return !!e && (e.status === 429 || (e.status === 403 && /rate limit/i.test(String(e.message || ""))));
  }

  function clockText() {
    var d = new Date();
    function two(n) {
      return (n < 10 ? "0" : "") + n;
    }
    return two(d.getHours()) + ":" + two(d.getMinutes()) + ":" + two(d.getSeconds());
  }

  // Sends every changed block. Always resolves; a failure shows in the sync line and is tried again later.
  function flush() {
    var me = S;
    if (!me) {
      return Promise.resolve();
    }
    if (me.flushing) {
      me.flushAgain = true;
      return me.flushing;
    }
    if (me.flushTimer) {
      clearTimeout(me.flushTimer);
      me.flushTimer = null;
    }
    if (!anyDirty(me) && !me.needRemote) {
      return Promise.resolve();
    }
    me.flushing = runFlush(me).then(function () {
      me.flushing = null;
      var again = me.flushAgain;
      me.flushAgain = false;
      if (again && S === me && me.sync.state !== "error" && me.sync.state !== "offline") {
        return flush();
      }
      return undefined;
    });
    return me.flushing;
  }

  async function runFlush(me) {
    if (S === me) {
      setSync({ state: "saving" });
    }
    try {
      if (me.needRemote) {
        await me.store.checkAccess();
        var taken = reconcile(me, await me.store.loadAnnotator(me.annotator));
        saveLocalNow(me);
        if (taken.length && S === me) {
          renderSide();
          renderProgress();
          if (taken.indexOf(me.current) >= 0) {
            renderForm();
          }
        }
      }
      var parts = Object.keys(me.dirty).map(Number).sort(function (a, b) {
        return a - b;
      });
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        var rev = me.rev[part] || 0;
        var saved = await me.store.saveShard(me.annotator, part, labelsOfPart(me, part), me.shas[part] || null);
        me.shas[part] = saved.sha;
        adopt(me, cleanLabels(me, saved.labels), false);
        if ((me.rev[part] || 0) === rev) {
          delete me.dirty[part];
        }
      }
      me.retry = 0;
      if (S === me) {
        if (anyDirty(me)) {
          setSync({ state: "pending" });
          scheduleFlush(me, FLUSH_DELAY_MS);
        } else {
          setSync({ state: "saved", time: clockText() });
        }
      }
    } catch (e) {
      if (S === me) {
        syncFailed(me, e);
      }
    }
  }

  function syncFailed(me, e) {
    var status = e && e.status;
    var retry = true;
    var view;
    if (status === 401) {
      view = { state: "error", message: "访问码失效了，请退出后重新登录" };
      retry = false;
    } else if (isRateLimit(e)) {
      view = { state: "error", message: "保存得太频繁，被暂时限制了，稍后会自动重试" };
    } else if (status === 403 || status === 404) {
      view = { state: "error", message: "这个访问码不能往存放结果的地方写" };
      retry = false;
    } else if (status) {
      view = { state: "error", message: "服务器返回 " + status + "，稍后会自动重试" };
    } else if (e && e.network) {
      view = { state: "offline" };
    } else {
      view = { state: "error", message: "程序出错（" + ((e && e.message) || e) + "），稍后会自动重试" };
    }
    setSync(view);
    if (retry) {
      scheduleFlush(me, RETRY_MS[Math.min(me.retry, RETRY_MS.length - 1)]);
      me.retry++;
    }
  }

  function retrySync() {
    if (!S) {
      return;
    }
    S.retry = 0;
    flush();
  }

  /* ---------- working time ---------- */

  function tick(force) {
    var now = Date.now();
    var gap = now - S.clock;
    if (gap <= 0 || (!force && gap < 1000)) {
      return;
    }
    S.visitMs += Math.min(gap, IDLE_CAP_MS);
    S.clock = now;
  }

  function onActivity() {
    if (S && S.current) {
      tick(false);
    }
  }

  // adds the time of this visit to the label of the PR on screen
  function commitTime() {
    var me = S;
    if (!me || !me.current) {
      return;
    }
    tick(true);
    var sec = Math.round(me.visitMs / 1000);
    if (sec <= 0) {
      return;
    }
    me.visitMs -= sec * 1000;
    var key = me.current;
    if (!me.labels[key]) {
      if (sec < 5) {
        return; // a glance at a PR nobody has touched is not recorded
      }
      me.labels[key] = blankLabel();
    }
    me.labels[key].seconds = (me.labels[key].seconds || 0) + sec;
    scheduleLocalSave(me, partOfKey(me, key));
    if (me.visitEdited) {
      me.visitEdited = false;
      markDirty(me, partOfKey(me, key)); // so the time goes out together with the answer
    }
  }

  /* ---------- labels ---------- */

  function blankLabel() {
    return { verdict: "", what_wrong: "", trigger_condition: "", unsure: false, note: "", seconds: 0, updated_at: "" };
  }

  // a time stamp that is later than the previous one even if the clock stood still
  function nextStamp(prev) {
    var now = new Date().toISOString();
    if (prev && prev >= now) {
      var t = Date.parse(prev);
      if (!isNaN(t)) {
        now = new Date(t + 1).toISOString();
      }
    }
    return now;
  }

  function setField(field, value) {
    var me = S;
    var key = me.current;
    if (!key) {
      return;
    }
    var old = me.labels[key];
    var before = old ? old[field] : null;
    if (field === "unsure" ? !!before === value : String(before == null ? "" : before) === value) {
      return; // nothing changed (for example the "change" event that follows typing)
    }
    var label = old || (me.labels[key] = blankLabel());
    var statusBefore = core.labelStatus(label);
    var unsureBefore = !!label.unsure;
    label[field] = value;
    label.updated_at = nextStamp(label.updated_at);
    me.visitEdited = true;
    var part = partOfKey(me, key);
    markDirty(me, part);
    scheduleLocalSave(me, part);
    if (core.labelStatus(label) !== statusBefore || !!label.unsure !== unsureBefore) {
      refreshRow(key);
      renderProgress();
    }
    setNote(views.missingText(label));
  }

  function setVerdict(v) {
    if (core.VERDICTS.indexOf(v) < 0 || !S.current) {
      return;
    }
    setField("verdict", v);
    var buttons = S.el.form.querySelectorAll('[data-action="verdict"]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].className = buttons[i].getAttribute("data-v") === v ? "on" : "";
    }
    var box = byId("defect-only");
    if (box) {
      box.className = "defect-only" + (v === "DEFECT" ? "" : " hidden");
    }
    if (v === "DEFECT") {
      var first = S.el.form.querySelector('[data-field="what_wrong"]');
      if (first && first.focus && !first.value) {
        first.focus();
      }
    }
  }

  /* ---------- drawing ---------- */

  function setNote(text) {
    var el = byId("missing");
    if (el) {
      el.textContent = text;
    }
  }

  function setSync(sync) {
    S.sync = sync;
    renderSync();
  }

  function renderSync() {
    var v = views.syncView(S.sync);
    S.el.sync.className = v.cls;
    S.el.sync.innerHTML = v.html + (S.localOk ? "" : "（这个浏览器不让网页在本地暂存）");
  }

  function rowData(key) {
    var it = S.item[key];
    var label = S.labels[key];
    return {
      key: key,
      n: it.n,
      repo: it.repo,
      pr: it.pr,
      status: core.labelStatus(label),
      unsure: !!(label && label.unsure),
      current: key === S.current
    };
  }

  function renderSide() {
    var rows = S.keys.map(rowData).filter(function (r) {
      if (S.filter === "todo") {
        return r.status !== "done";
      }
      return S.filter === "unsure" ? r.unsure : true;
    });
    S.listKeys = rows.map(function (r) {
      return r.key;
    });
    S.el.side.innerHTML = views.sideHtml(rows, S.filter);
    S.rowEls = {};
    var els = S.el.side.querySelectorAll(".row");
    for (var i = 0; i < els.length; i++) {
      S.rowEls[els[i].getAttribute("data-key")] = els[i];
    }
    showCurrentRow();
  }

  function refreshRow(key) {
    var el = S.rowEls[key];
    if (el) {
      el.className = views.rowClass(rowData(key));
    }
  }

  function showCurrentRow() {
    var el = S.rowEls[S.current];
    if (el && el.scrollIntoView) {
      el.scrollIntoView({ block: "nearest" });
    }
  }

  function countTodo() {
    var n = 0;
    S.keys.forEach(function (k) {
      if (core.labelStatus(S.labels[k]) !== "done") {
        n++;
      }
    });
    return n;
  }

  function renderProgress() {
    var unsure = 0;
    S.keys.forEach(function (k) {
      if (S.labels[k] && S.labels[k].unsure) {
        unsure++;
      }
    });
    S.el.progress.innerHTML = views.progressHtml(S.keys.length - countTodo(), S.keys.length, unsure);
  }

  function renderForm() {
    S.el.form.innerHTML = views.formHtml(S.labels[S.current]);
  }

  /* ---------- the PR on screen ---------- */

  function getDoc(me, key) {
    if (me.docCache[key]) {
      return me.docCache[key];
    }
    var p = fetch("data/prs/" + encodeURIComponent(key) + ".json").then(function (res) {
      if (!res.ok) {
        throw new Error("HTTP " + res.status);
      }
      return res.json();
    }).then(function (doc) {
      if (!doc || doc.key !== key) {
        throw new Error("unexpected file");
      }
      return doc;
    });
    me.docCache[key] = p;
    me.docOrder.push(key);
    while (me.docOrder.length > DOC_CACHE) {
      delete me.docCache[me.docOrder.shift()];
    }
    p.catch(function () {
      if (me.docCache[key] === p) {
        delete me.docCache[key];
        me.docOrder = me.docOrder.filter(function (k) {
          return k !== key;
        });
      }
    });
    return p;
  }

  function showDoc(key) {
    var me = S;
    me.files = [];
    me.limits = {};
    me.el.pr.innerHTML = views.loadingHtml(me.item[key].n);
    getDoc(me, key).then(function (doc) {
      if (S !== me || me.current !== key) {
        return;
      }
      me.files = core.parseDiff(doc.diff);
      me.el.pr.innerHTML = views.prHtml(doc, views.planFiles(me.files));
      me.el.pr.scrollTop = 0;
      var next = neighbour(1);
      if (next) {
        getDoc(me, next); // fetched ahead so that "next" feels immediate
      }
    }, function () {
      if (S === me && me.current === key) {
        me.el.pr.innerHTML = views.loadFailedHtml();
      }
    });
  }

  function setHash(key) {
    var h = "#n=" + S.item[key].n;
    if (String(window.location.hash || "") !== h) {
      window.location.hash = h;
    }
  }

  function keyFromHash() {
    var m = /^#n=(\d+)$/.exec(String(window.location.hash || ""));
    var key = m ? S.byN[+m[1]] : null;
    return key && S.keySet[key] ? key : null;
  }

  function openPr(key) {
    var me = S;
    if (!me || !key || !me.keySet[key] || key === me.current) {
      return;
    }
    if (me.current) {
      commitTime();
      saveLocalNow(me);
      if (anyDirty(me)) {
        flush();
      }
    }
    var old = me.current;
    me.current = key;
    me.visitMs = 0;
    me.visitEdited = false;
    me.clock = Date.now();
    setItem(localStore(), me.prefix + "last", key);
    setHash(key);
    if (old) {
      refreshRow(old);
    }
    refreshRow(key);
    showCurrentRow();
    renderForm();
    document.title = me.item[key].n + " · " + views.shortRepo(me.item[key].repo) + " #" + me.item[key].pr;
    showDoc(key);
  }

  function neighbour(dir) {
    var list = S.listKeys.indexOf(S.current) >= 0 ? S.listKeys : S.keys;
    var i = list.indexOf(S.current) + dir;
    return i >= 0 && i < list.length ? list[i] : null;
  }

  function step(dir) {
    var next = neighbour(dir);
    if (next) {
      openPr(next);
      return;
    }
    commitTime();
    saveLocalNow(S);
    flush();
    var todo = countTodo();
    setNote((dir > 0 ? "已经是列表里的最后一条。" : "已经是列表里的第一条。") + (todo ? "还有 " + todo + " 条没有标完。" : "全部标完了。"));
  }

  function nextTodo() {
    var at = S.keys.indexOf(S.current);
    for (var i = 1; i <= S.keys.length; i++) {
      var k = S.keys[(at + i) % S.keys.length];
      if (k !== S.current && core.labelStatus(S.labels[k]) !== "done") {
        openPr(k);
        return;
      }
    }
    setNote(core.labelStatus(S.labels[S.current]) === "done" ? "全部标完了。" : "只剩当前这一条没有标完。");
  }

  function startKey(me) {
    var k = keyFromHash();
    if (k) {
      return k;
    }
    k = getItem(localStore(), me.prefix + "last");
    if (k && me.keySet[k]) {
      return k;
    }
    for (var i = 0; i < me.keys.length; i++) {
      if (core.labelStatus(me.labels[me.keys[i]]) !== "done") {
        return me.keys[i];
      }
    }
    return me.keys[0];
  }

  function jump(id) {
    var sec = byId(id);
    var pane = S.el.pr;
    if (!sec) {
      return;
    }
    if (sec.getBoundingClientRect && pane.scrollHeight > pane.clientHeight + 1) {
      var head = pane.querySelector(".pr-head");
      pane.scrollTop += sec.getBoundingClientRect().top - pane.getBoundingClientRect().top - (head ? head.offsetHeight : 0) - 4;
    } else if (sec.scrollIntoView) {
      sec.scrollIntoView();
    }
  }

  function fileBox(index) {
    var boxes = S.el.pr.querySelectorAll("details.file");
    for (var i = 0; i < boxes.length; i++) {
      if (boxes[i].getAttribute("data-file") === String(index)) {
        return boxes[i];
      }
    }
    return null;
  }

  function fillFile(box, limit) {
    var index = +box.getAttribute("data-file");
    var file = S.files[index];
    var body = box.querySelector(".file-body");
    if (!file || !body) {
      return;
    }
    S.limits[index] = limit;
    body.innerHTML = views.fileBodyHtml(file, index, limit);
    body.setAttribute("data-done", "1");
  }

  function moreLines(index) {
    var box = fileBox(index);
    var file = S.files[index];
    if (box && file) {
      var now = has(S.limits, index) ? S.limits[index] : views.FILE_ROW_LIMIT;
      fillFile(box, views.nextRowLimit(file, now));
    }
  }

  /* ---------- login and logout ---------- */

  function showLogin(message, annotator) {
    S = null;
    document.title = "PR 标注";
    appEl.innerHTML = views.loginHtml(cfg, message, annotator);
    var first = appEl.querySelector(annotator ? 'input[name="token"]' : 'input[name="annotator"]');
    if (first && first.focus) {
      first.focus();
    }
  }

  function loginError(e) {
    var status = e && e.status;
    if (status === 401) {
      return "访问码不对。";
    }
    if (isRateLimit(e)) {
      return "访问得太频繁，被暂时限制了。过几分钟再试。";
    }
    if (status === 403 || status === 404) {
      return cfg.mode === "local" ? "代号和访问码对不上。" : "这个访问码读不了存放结果的仓库，请核对。";
    }
    if (status) {
      return "登录失败（服务器返回 " + status + "）。";
    }
    if (e && e.badCode) {
      return views.BAD_CODE_TEXT;
    }
    return e && e.network ? views.noAnswerText(cfg) : "程序出错：" + ((e && e.message) || e);
  }

  // the id as the organiser spelled it, or an error text
  function canonicalId(id) {
    if (!core.ANNOTATOR_RE.test(id)) {
      return { error: "代号只能用字母、数字、下划线和短横线，最多 24 个字符。" };
    }
    var list = Array.isArray(cfg.annotators) ? cfg.annotators : [];
    if (!list.length) {
      return { id: id };
    }
    for (var i = 0; i < list.length; i++) {
      if (String(list[i]).toLowerCase() === id.toLowerCase()) {
        return { id: String(list[i]) };
      }
    }
    return { error: "没有这个代号，请核对发给你的代号。" };
  }

  async function fetchStatic(path, optional) {
    var res = await fetch(path, { cache: "no-cache" });
    if (optional && res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error("HTTP " + res.status);
    }
    try {
      return await res.json();
    } catch (e) {
      if (optional) {
        return null;
      }
      throw e;
    }
  }

  async function enter(annotator, token, remember, resumed) {
    appEl.innerHTML = views.bootHtml("正在登录…");
    var index;
    var assignment;
    try {
      index = await fetchStatic("data/index.json", false);
      assignment = await fetchStatic("data/assignment.json", true);
    } catch (e) {
      showLogin("PR 列表没有加载出来，请刷新页面重试。", annotator);
      return;
    }
    if (!index || !Array.isArray(index.items)) {
      showLogin("PR 列表的格式不对。", annotator);
      return;
    }
    var store = storage.makeStore(storage.configFor(cfg, annotator), token);
    var remote = null;
    try {
      await store.checkAccess();
      remote = await store.loadAnnotator(annotator);
    } catch (e) {
      var refused = !!e && (e.status === 401 || ((e.status === 403 || e.status === 404) && !isRateLimit(e)));
      if (refused) {
        clearSession();
      }
      if (refused || !resumed) {
        showLogin(loginError(e), annotator);
        return;
      }
      // a session from before, and the server cannot be reached right now: go on with the copy kept in this browser
    }
    if (!resumed) {
      writeSession(annotator, token, remember);
    }
    start(annotator, store, index, assignment, remote);
  }

  function start(annotator, store, index, assignment, remote) {
    var me = {
      annotator: annotator,
      store: store,
      index: index,
      item: {},
      pos: {},
      byN: {},
      keys: [],
      keySet: {},
      labels: {},
      shas: {},
      dirty: {},
      rev: {},
      needRemote: !remote,
      filter: "all",
      listKeys: [],
      rowEls: {},
      current: null,
      files: [],
      limits: {},
      docCache: {},
      docOrder: [],
      visitMs: 0,
      visitEdited: false,
      clock: Date.now(),
      sync: { state: "idle" },
      flushing: null,
      flushAgain: false,
      flushTimer: null,
      flushDue: 0,
      retry: 0,
      localTimer: null,
      localPending: {},
      localOk: true,
      prefix: ["label.v1", cfg.owner || "", cfg.repo || "", ROUND, annotator].join("|") + "|",
      el: null
    };
    index.items.forEach(function (it, i) {
      me.item[it.key] = it;
      me.pos[it.key] = i;
      me.byN[it.n] = it.key;
    });
    me.keys = core.assignedKeys(index, assignment, annotator);
    me.keys.forEach(function (k) {
      me.keySet[k] = true;
    });
    me.labels = loadLocal(me);
    if (remote) {
      reconcile(me, remote);
    }
    S = me;
    saveLocalNow(me);

    appEl.innerHTML = views.shellHtml(annotator, core.trialIds(cfg).indexOf(annotator) >= 0);
    me.el = {
      progress: byId("progress"),
      sync: byId("sync"),
      layout: byId("layout"),
      side: byId("side"),
      pr: byId("pr"),
      form: byId("form")
    };
    renderSide();
    renderProgress();
    setSync(me.needRemote ? { state: "offline" } : anyDirty(me) ? { state: "pending" } : { state: "idle" });
    if (!me.keys.length) {
      me.el.pr.innerHTML = views.noItemsHtml();
      return;
    }
    openPr(startKey(me));
    if (me.needRemote || anyDirty(me)) {
      flush();
    }
  }

  function logout() {
    var me = S;
    if (!me) {
      return;
    }
    commitTime();
    saveLocalNow(me);
    var leave = function () {
      if (S === me) {
        clearSession();
        showLogin("", "");
      }
    };
    if (!anyDirty(me)) {
      leave();
      return;
    }
    // what cannot be sent now stays in this browser and goes out at the next login
    var wait = new Promise(function (resolve) {
      setTimeout(resolve, 4000);
    });
    Promise.race([flush(), wait]).then(leave, leave);
  }

  // a personal link of the form  ...#a=<id>&c=<access code>  logs in directly
  function takeLoginLink() {
    var m = /^#a=([A-Za-z0-9_-]{1,24})&c=([^&#\s]+)$/.exec(String(window.location.hash || ""));
    if (!m) {
      return null;
    }
    var code = m[2];
    try {
      code = decodeURIComponent(m[2]);
    } catch (e) {
      /* keep it as written */
    }
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch (e) {
      window.location.hash = "";
    }
    return { annotator: m[1], token: code };
  }

  function tryEnter(annotator, token, remember, resumed) {
    var who = canonicalId(String(annotator || "").trim());
    if (who.error) {
      showLogin(who.error, "");
      return;
    }
    if (!token) {
      showLogin("请输入访问码。", who.id);
      return;
    }
    entering = true;
    enter(who.id, token, remember, resumed)
      .catch(function (e) {
        showLogin("出错了：" + ((e && e.message) || e), who.id);
      })
      .then(function () {
        entering = false;
      });
  }

  /* ---------- events ---------- */

  function onClick(e) {
    var t = withAttr(e.target, "data-action");
    if (!t || !S) {
      return;
    }
    switch (t.getAttribute("data-action")) {
      case "open":
        openPr(t.getAttribute("data-key"));
        break;
      case "filter":
        S.filter = t.getAttribute("data-f");
        renderSide();
        break;
      case "verdict":
        setVerdict(t.getAttribute("data-v"));
        break;
      case "prev":
        step(-1);
        break;
      case "next":
        step(1);
        break;
      case "next-todo":
        nextTodo();
        break;
      case "jump":
        jump(t.getAttribute("data-target"));
        break;
      case "more-lines":
        moreLines(+t.getAttribute("data-file"));
        break;
      case "reload-doc":
        if (S.current) {
          showDoc(S.current);
        }
        break;
      case "toggle-side":
        S.el.layout.className = S.el.layout.className === "layout" ? "layout no-side" : "layout";
        break;
      case "retry-sync":
        retrySync();
        break;
      case "logout":
        logout();
        break;
      default:
        break;
    }
  }

  function onInput(e) {
    var t = e.target;
    var field = S && t && t.getAttribute ? t.getAttribute("data-field") : null;
    if (!field || !S.current) {
      return;
    }
    if (field === "unsure") {
      setField("unsure", !!t.checked);
    } else if (TEXT_FIELDS[field]) {
      setField(field, String(t.value == null ? "" : t.value));
    }
  }

  function onSubmit(e) {
    var form = withAttr(e.target, "data-form");
    if (!form) {
      return;
    }
    e.preventDefault();
    if (form.getAttribute("data-form") !== "login" || S) {
      return;
    }
    var id = form.querySelector('[name="annotator"]');
    var token = form.querySelector('[name="token"]');
    var remember = form.querySelector('[name="remember"]');
    tryEnter(id ? id.value : "", String(token ? token.value : "").trim(), !!(remember && remember.checked), false);
  }

  // a file that starts closed gets its rows when it is first opened
  function onToggle(e) {
    var box = e.target;
    if (!S || !box || box.nodeType !== 1 || !box.hasAttribute("data-file") || !box.open) {
      return;
    }
    var body = box.querySelector(".file-body");
    if (body && !body.getAttribute("data-done")) {
      fillFile(box, views.FILE_ROW_LIMIT);
    }
  }

  function onKeyDown(e) {
    if (S && S.current && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      step(1);
    }
  }

  function onHashChange() {
    // A personal link pasted into a page that is already open does not load the page again; only the part
    // after "#" changes. The code is taken out of the address at once in every case.
    var link = takeLoginLink();
    if (link) {
      if (S) {
        if (S.current) {
          setHash(S.current);
        }
        if (link.annotator.toLowerCase() !== S.annotator.toLowerCase()) {
          setNote("现在登录的是 " + S.annotator + "。要换成别的代号，请先点右上角的“退出”。");
        }
      } else if (!entering) {
        tryEnter(link.annotator, link.token, true, false);
      }
      return;
    }
    if (!S) {
      return;
    }
    var k = keyFromHash();
    if (k && k !== S.current) {
      openPr(k);
    }
  }

  // closing or leaving the page
  function onLeave(e) {
    var me = S;
    if (!me) {
      return;
    }
    var unsent = anyDirty(me);
    commitTime();
    saveLocalNow(me);
    if (anyDirty(me)) {
      flush();
    }
    if (unsent && e && e.type === "beforeunload") {
      e.preventDefault();
      e.returnValue = "";
    }
  }

  function onVisibility() {
    if (!S) {
      return;
    }
    if (document.visibilityState === "hidden") {
      onLeave(null);
    } else {
      S.clock = Date.now(); // the time away is not working time
    }
  }

  // another tab of this browser saved a block of the same annotator
  function onStorage(e) {
    var me = S;
    if (!me || !e || !e.key || !e.newValue || String(e.key).indexOf(me.prefix + "part.") !== 0) {
      return;
    }
    var v = null;
    try {
      v = JSON.parse(e.newValue);
    } catch (x) {
      return;
    }
    if (v && v.labels && typeof v.labels === "object") {
      if (adopt(me, cleanLabels(me, v.labels), true).length) {
        scheduleFlush(me, FLUSH_DELAY_MS);
      }
    }
  }

  appEl.addEventListener("click", onClick);
  appEl.addEventListener("input", onInput);
  appEl.addEventListener("change", onInput);
  appEl.addEventListener("submit", onSubmit);
  appEl.addEventListener("toggle", onToggle, true);
  document.addEventListener("keydown", onKeyDown);
  ["mousemove", "mousedown", "keydown", "wheel", "touchstart"].forEach(function (name) {
    document.addEventListener(name, onActivity, true);
  });
  document.addEventListener("scroll", onActivity, true);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("hashchange", onHashChange);
  window.addEventListener("beforeunload", onLeave);
  window.addEventListener("pagehide", onLeave);
  window.addEventListener("storage", onStorage);
  window.addEventListener("online", function () {
    if (S && (S.sync.state === "offline" || S.sync.state === "error")) {
      retrySync();
    }
  });

  var link = takeLoginLink();
  var saved = link ? null : readSession();
  if (link) {
    tryEnter(link.annotator, link.token, true, false);
  } else if (saved && saved.annotator && saved.token) {
    tryEnter(String(saved.annotator), String(saved.token), false, true);
  } else {
    showLogin("", "");
  }
})();
