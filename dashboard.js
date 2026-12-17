/* The statistics page for whoever organises the labelling: progress per annotator, agreement, and exports.
   It only reads. It needs an access code that may read everybody's results. */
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

  var SESSION_KEY = "label.admin";
  var REFRESH_MS = cfg.refreshMs > 0 ? cfg.refreshMs : 60000;
  var D = null; // everything about the logged-in session; null on the login screen

  function byId(id) {
    return document.getElementById(id);
  }

  function withAttr(node, name) {
    while (node && node !== appEl) {
      if (node.nodeType === 1 && node.hasAttribute(name)) {
        return node;
      }
      node = node.parentNode;
    }
    return null;
  }

  function sessionGet() {
    try {
      return window.sessionStorage.getItem(SESSION_KEY);
    } catch (e) {
      return null;
    }
  }

  function sessionSet(value) {
    try {
      if (value) {
        window.sessionStorage.setItem(SESSION_KEY, value);
      } else {
        window.sessionStorage.removeItem(SESSION_KEY);
      }
    } catch (e) {
      /* the code then has to be typed again after a reload */
    }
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

  // one store, or one per annotator when every annotator has a results repository of their own
  function makeStores(token) {
    var confs = [cfg];
    if (storage.usesOwnRepos(cfg)) {
      confs = (Array.isArray(cfg.annotators) ? cfg.annotators : []).map(function (id) {
        return storage.configFor(cfg, String(id));
      });
    }
    return confs.map(function (c) {
      var store = storage.makeStore(c, token);
      store.repoName = c.owner + "/" + c.repo;
      return store;
    });
  }

  function isRateLimit(e) {
    return !!e && (e.status === 429 || (e.status === 403 && /rate limit/i.test(String(e.message || ""))));
  }

  function errorText(e) {
    var status = e && e.status;
    if (status === 401) {
      return "访问码不对。";
    }
    if (isRateLimit(e)) {
      return "访问得太频繁，被暂时限制了。过几分钟再试。";
    }
    if (status === 403 || status === 404) {
      if (cfg.mode === "local") {
        return "这个访问码只能用来标注，看不了全部结果。请用管理访问码。";
      }
      return "这个访问码读不了存放结果的仓库" + (e.repoName ? " " + e.repoName : "") + "，请核对仓库有没有建、访问码有没有选上它。";
    }
    if (status) {
      return "服务器返回 " + status + "。";
    }
    if (e && e.badCode) {
      return views.BAD_CODE_TEXT;
    }
    return e && e.network ? views.noAnswerText(cfg) : "程序出错：" + ((e && e.message) || e);
  }

  async function loadResults(d, checkFirst) {
    var results = {};
    var cache = {};
    var publicRepos = [];
    for (var i = 0; i < d.stores.length; i++) {
      var r;
      try {
        if (checkFirst) {
          var info = await d.stores[i].repoInfo();
          if (info.private === false) {
            publicRepos.push(String(info.full_name || d.stores[i].repoName));
          }
        }
        r = await d.stores[i].loadAll(d.cache);
      } catch (e) {
        if (e && typeof e === "object" && d.stores.length > 1) {
          e.repoName = d.stores[i].repoName; // with one repository per annotator, say which one
        }
        throw e;
      }
      var k;
      for (k in r.results) {
        if (Object.prototype.hasOwnProperty.call(r.results, k)) {
          results[k] = r.results[k];
        }
      }
      for (k in r.cache) {
        if (Object.prototype.hasOwnProperty.call(r.cache, k)) {
          cache[k] = r.cache[k];
        }
      }
    }
    if (checkFirst) {
      d.publicRepos = publicRepos;
    }
    // labels saved under an id that is only for trying the site out are not part of the study
    var split = core.dropTrial(results, core.trialIds(cfg));
    d.results = split.results;
    d.trial = split.dropped;
    d.cache = cache;
    d.stats = core.computeStats(d.index, d.assignment, d.results, d.examples);
  }

  function showLogin(message) {
    if (D && D.timer) {
      clearInterval(D.timer);
    }
    D = null;
    appEl.innerHTML = views.dashLoginHtml(cfg, message);
    var input = appEl.querySelector('input[name="token"]');
    if (input && input.focus) {
      input.focus();
    }
  }

  function clockText() {
    return views.localTime(new Date().toISOString());
  }

  function setStatus(text) {
    var el = byId("dash-status");
    if (el) {
      el.textContent = text;
    }
  }

  function draw() {
    byId("stats").innerHTML = views.dashNoticesHtml({ publicRepos: D.publicRepos, trial: D.trial }) + views.dashboardHtml(D.stats);
  }

  async function refresh() {
    var d = D;
    if (!d || d.loading) {
      return;
    }
    d.loading = true;
    setStatus("正在读取…");
    try {
      await loadResults(d, false);
      if (D === d) {
        draw();
        setStatus("更新于 " + clockText());
      }
    } catch (e) {
      if (D === d) {
        setStatus("这次没有读到（" + errorText(e) + "），页面上是 " + d.shownAt + " 的数字。");
      }
      d.loading = false;
      return;
    }
    d.shownAt = clockText();
    d.loading = false;
  }

  async function enter(token) {
    appEl.innerHTML = views.bootHtml("正在读取…");
    var d = { stores: makeStores(token), cache: null, results: {}, trial: {}, publicRepos: [], stats: null, loading: false, timer: null, shownAt: "" };
    try {
      d.index = await fetchStatic("data/index.json", false);
      d.assignment = await fetchStatic("data/assignment.json", true);
      var examples = await fetchStatic("examples.json", true);
      d.examples = examples && Array.isArray(examples.keys) ? examples.keys : [];
    } catch (e) {
      showLogin("PR 列表没有加载出来，请刷新页面重试。");
      return;
    }
    if (!d.index || !Array.isArray(d.index.items)) {
      showLogin("PR 列表的格式不对。");
      return;
    }
    if (!d.stores.length) {
      showLogin("config.js 里每人一个仓库的写法需要同时列出 annotators。");
      return;
    }
    try {
      await loadResults(d, true);
    } catch (e) {
      sessionSet("");
      showLogin(errorText(e));
      return;
    }
    sessionSet(token);
    D = d;
    d.shownAt = clockText();
    appEl.innerHTML = views.dashFrameHtml();
    draw();
    setStatus("更新于 " + d.shownAt);
    d.timer = setInterval(function () {
      var auto = byId("auto");
      if (D === d && auto && auto.checked && document.visibilityState !== "hidden") {
        refresh();
      }
    }, REFRESH_MS);
  }

  function stampForName() {
    var d = new Date();
    function two(n) {
      return (n < 10 ? "0" : "") + n;
    }
    return d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + "_" + two(d.getHours()) + two(d.getMinutes());
  }

  function download(name, text, type) {
    var url = URL.createObjectURL(new Blob([text], { type: type }));
    var a = document.createElement("a");
    a.setAttribute("href", url);
    a.setAttribute("download", name);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 2000);
  }

  function disagreementRows(d) {
    var ids = d.stats.annotators.map(function (a) {
      return a.id;
    });
    var rows = [["n", "repo", "pr"].concat(ids)];
    d.stats.disagreements.forEach(function (x) {
      var by = {};
      x.labels.forEach(function (l) {
        by[l.id] = l.verdict + (l.unsure ? " (unsure)" : "");
      });
      rows.push([x.n, x.repo, x.pr].concat(ids.map(function (id) {
        return by[id] || "";
      })));
    });
    return rows;
  }

  function onClick(e) {
    var t = withAttr(e.target, "data-action");
    if (!t || !D) {
      return;
    }
    var round = cfg.round || "round1";
    switch (t.getAttribute("data-action")) {
      case "refresh":
        refresh();
        break;
      case "csv":
        // the leading mark lets spreadsheet programs recognise the file as UTF-8
        download("labels_" + round + "_" + stampForName() + ".csv", "﻿" + core.toCsv(core.exportRows(D.index, D.results)), "text/csv;charset=utf-8");
        break;
      case "disagree":
        download("disagreements_" + round + "_" + stampForName() + ".csv", "﻿" + core.toCsv(disagreementRows(D)), "text/csv;charset=utf-8");
        break;
      case "json":
        download(
          "labels_" + round + "_" + stampForName() + ".json",
          JSON.stringify({ exported_at: new Date().toISOString(), round: round, total: D.index.items.length, results: D.results }, null, 1),
          "application/json"
        );
        break;
      case "logout":
        sessionSet("");
        showLogin("");
        break;
      default:
        break;
    }
  }

  function onSubmit(e) {
    var form = withAttr(e.target, "data-form");
    if (!form) {
      return;
    }
    e.preventDefault();
    if (D) {
      return;
    }
    var input = form.querySelector('[name="token"]');
    var token = String(input ? input.value : "").trim();
    if (!token) {
      showLogin("请输入访问码。");
      return;
    }
    enter(token).catch(function (err) {
      showLogin("出错了：" + ((err && err.message) || err));
    });
  }

  appEl.addEventListener("click", onClick);
  appEl.addEventListener("submit", onSubmit);

  var saved = sessionGet();
  if (saved) {
    enter(saved).catch(function (err) {
      showLogin("出错了：" + ((err && err.message) || err));
    });
  } else {
    showLogin("");
  }
})();
