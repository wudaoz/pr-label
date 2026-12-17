/* Functions that turn data into HTML text. No DOM access here, so they can be tested without a browser.
   Every piece of outside text goes through escapeHtml or the markdown renderer. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./core.js"));
  } else {
    root.LabelViews = factory(root.LabelCore);
  }
})(typeof self !== "undefined" ? self : this, function (core) {
  "use strict";
  var esc = core.escapeHtml;

  var VERDICT_TEXT = { DEFECT: "是", NOT_DEFECT: "不是", SUMMARY_CONTENT: "只是摘要内容问题" };
  var KIND_TEXT = { source: "源码", test: "测试", docs: "文档", other: "其他" };
  var KIND_ORDER = ["source", "test", "docs", "other"];
  var FILTER_TEXT = { all: "全部", todo: "未完成", unsure: "拿不准" };
  var STATUS_TEXT = { added: "新增文件", deleted: "删除文件", renamed: "改名" };
  var FILE_ROW_LIMIT = 600; // rows shown per file before the "show more" button
  var FILE_ROW_STEP = 3000; // rows added by one press of that button
  var OPEN_BUDGET = 1500; // rows of source files that start opened

  function shortRepo(repo) {
    var s = String(repo || "");
    return s.indexOf("/") >= 0 ? s.slice(s.indexOf("/") + 1) : s;
  }

  /* ---------- labelling page ---------- */

  function isUnconfigured(cfg) {
    return cfg.mode !== "local" && !(cfg.owner && cfg.repo);
  }
  var BAD_CODE_TEXT = "访问码里有不该出现的字符（空格、中文或全角符号）。它应该是一整串英文字母、数字和下划线，请清空后重新粘贴。";
  // no answer at all from the place where results are stored
  function noAnswerText(cfg) {
    if (cfg && cfg.mode === "local") {
      return "连不上服务器，请检查网络后再试。";
    }
    return "连不上存放结果的服务器（api.github.com）。请检查网络；有些网络要开代理才能访问这个地址。";
  }

  var UNCONFIGURED_TEXT =
    "这个页面不知道结果该存到哪个仓库：config.js 里的 owner 或 repo 是空的。" +
    "owner 留空只在页面地址是“账号.github.io/…”时才行，那时用的就是地址里的账号。";

  function loginHtml(cfg, message, annotator) {
    var unconfigured = isUnconfigured(cfg);
    return (
      '<div class="login"><h1>PR 标注</h1>' +
      (unconfigured
        ? '<p class="error">' + UNCONFIGURED_TEXT + "</p>"
        : '<p class="hint">输入你的代号和访问码。标注会自动保存，换一台电脑用同样的代号和访问码可以接着标。</p>') +
      '<form data-form="login">' +
      '<label>代号<input name="annotator" autocomplete="username" maxlength="24" placeholder="例如 A1" value="' + esc(annotator || "") + '"></label>' +
      '<label>访问码<input name="token" type="password" autocomplete="current-password"></label>' +
      '<label class="check"><input name="remember" type="checkbox">在这台电脑上记住我（公用电脑不要勾）</label>' +
      '<button class="primary" type="submit"' + (unconfigured ? " disabled" : "") + ">进入</button>" +
      '<div class="error" id="login-error">' + esc(message || "") + "</div></form>" +
      '<p class="hint"><a href="handbook.html" target="_blank" rel="noopener">先读标注手册</a></p></div>'
    );
  }

  function bootHtml(text) {
    return '<p class="boot">' + esc(text) + "</p>";
  }

  function loadingHtml(n) {
    return '<div class="loading">正在加载第 ' + esc(n) + " 条…</div>";
  }

  function loadFailedHtml() {
    return '<div class="loading">这一条的材料没有加载出来。<button data-action="reload-doc">重试</button></div>';
  }

  function noItemsHtml() {
    return '<div class="loading">没有分给这个代号的条目。</div>';
  }

  // trial: this id is for trying the site out; its labels are left out of the statistics
  function shellHtml(annotator, trial) {
    return (
      '<header class="top"><div class="brand">PR 标注</div><div class="who">代号 <b>' + esc(annotator) + "</b>" +
      (trial ? "（试用，不计入统计）" : "") + "</div>" +
      '<div class="progress" id="progress"></div><div class="sync" id="sync"></div><div class="spacer"></div>' +
      '<a class="btn" href="handbook.html" target="_blank" rel="noopener">标注手册</a>' +
      '<button data-action="toggle-side">列表</button><button data-action="logout">退出</button></header>' +
      '<div class="layout" id="layout"><aside class="side" id="side"></aside><main class="pr" id="pr"></main>' +
      '<section class="form" id="form"></section></div>'
    );
  }

  function progressHtml(done, total, unsure) {
    return "已完成 <b>" + done + "</b> / " + total + (unsure ? " · 拿不准 " + unsure : "");
  }

  // sync: { state: idle|saving|saved|pending|error|offline, time: "HH:MM:SS", message: "" }
  function syncView(sync) {
    var retry = '<button data-action="retry-sync">重试</button>'; // first, so that a long message cannot push it out of view
    switch (sync.state) {
      case "saving":
        return { cls: "sync wait", html: "正在保存…" };
      case "saved":
        return { cls: "sync", html: "已保存 " + esc(sync.time || "") };
      case "pending":
        return { cls: "sync wait", html: "有改动，稍后自动保存" };
      case "error":
        return { cls: "sync err", html: retry + "保存失败：" + esc(sync.message || "") };
      case "offline":
        return { cls: "sync err", html: retry + "连不上服务器，改动先存在这台电脑的浏览器里" };
      default:
        return { cls: "sync", html: "" };
    }
  }

  // row: { key, n, repo, pr, status, unsure, current }
  function rowClass(r) {
    return "row st-" + r.status + (r.unsure ? " unsure" : "") + (r.current ? " current" : "");
  }

  function rowHtml(r) {
    return (
      '<div class="' + esc(rowClass(r)) + '" data-action="open" data-key="' + esc(r.key) + '"><span class="dot"></span><span class="num">' + esc(r.n) +
      '</span><span class="name">' + esc(shortRepo(r.repo)) + '</span><span class="prn">#' + esc(r.pr) + "</span></div>"
    );
  }

  function sideHtml(rows, filter) {
    var h = '<div class="filters">';
    ["all", "todo", "unsure"].forEach(function (f) {
      h += '<button data-action="filter" data-f="' + f + '"' + (f === filter ? ' class="on"' : "") + ">" + FILTER_TEXT[f] + "</button>";
    });
    h += '</div><div class="list" id="list">';
    h += rows.length ? rows.map(rowHtml).join("") : '<div class="none">这里没有条目。</div>';
    return h + "</div>";
  }

  // decides the order of the files and which ones start opened
  function planFiles(files) {
    var ordered = files
      .map(function (f, i) {
        return { file: f, index: i, open: false };
      })
      .sort(function (a, b) {
        return KIND_ORDER.indexOf(a.file.kind) - KIND_ORDER.indexOf(b.file.kind) || a.index - b.index;
      });
    var budget = OPEN_BUDGET;
    var anyOpen = false;
    ordered.forEach(function (e) {
      if (e.file.kind === "source" && !e.file.binary && budget > 0) {
        e.open = true;
        anyOpen = true;
        budget -= Math.min(e.file.lineCount, FILE_ROW_LIMIT);
      }
    });
    if (!anyOpen && ordered.length) {
      ordered[0].open = true;
    }
    return ordered;
  }

  function fileBodyHtml(file, index, limit) {
    if (file.binary) {
      return '<div class="file-note">二进制文件，没有可显示的内容。</div>';
    }
    if (!file.hunks.length) {
      return '<div class="file-note">没有文本改动（只是改名、改权限，或者是空文件）。</div>';
    }
    var r = core.renderDiffFile(file, limit);
    var left = r.total - r.shown;
    var more = "";
    if (left > 0) {
      more = '<div class="file-more"><button data-action="more-lines" data-file="' + index + '">' +
        (left > FILE_ROW_STEP ? "再显示 " + FILE_ROW_STEP + " 行（还剩 " + left + " 行）" : "显示剩下的 " + left + " 行") + "</button></div>";
    }
    return r.html + more;
  }

  // the row limit after one more press of the "show more" button; 0 means everything
  function nextRowLimit(file, limit) {
    var next = limit + FILE_ROW_STEP;
    return next >= file.lineCount ? 0 : next;
  }

  function fileHtml(entry) {
    var f = entry.file;
    var extra = "";
    if (f.status === "renamed" && f.oldPath && f.oldPath !== f.newPath) {
      extra = ' <span class="hint">（原名 ' + esc(f.oldPath) + "）</span>";
    } else if (STATUS_TEXT[f.status]) {
      extra = ' <span class="hint">（' + STATUS_TEXT[f.status] + "）</span>";
    }
    return (
      '<details class="file kind-' + f.kind + '" data-file="' + entry.index + '"' + (entry.open ? " open" : "") + ">" +
      '<summary><span class="badge">' + KIND_TEXT[f.kind] + '</span><span class="path">' + esc(f.path) + extra + "</span>" +
      '<span class="stat"><span class="a">+' + f.added + '</span> <span class="d">−' + f.removed + "</span></span></summary>" +
      '<div class="file-body"' + (entry.open ? ' data-done="1"' : "") + ">" +
      (entry.open ? fileBodyHtml(f, entry.index, FILE_ROW_LIMIT) : "") + "</div></details>"
    );
  }

  function prHtml(doc, entries) {
    var url = /^https:\/\/github\.com\/[^\s"<>]+$/.test(doc.url || "") ? doc.url : "";
    var counts = { source: 0, test: 0, docs: 0, other: 0 };
    entries.forEach(function (e) {
      counts[e.file.kind]++;
    });
    var summary = KIND_ORDER.filter(function (k) {
      return counts[k];
    })
      .map(function (k) {
        return KIND_TEXT[k] + " " + counts[k] + " 个";
      })
      .join(" · ");
    var body = String(doc.body || "");
    var issue = String(doc.issue || "");
    return (
      '<div class="pr-head"><div class="pr-id">第 ' + esc(doc.n) + " 条 · " + esc(doc.repo) + " #" + esc(doc.pr) + "</div>" +
      "<h1>" + esc(doc.title) + "</h1>" +
      '<div class="pr-meta">改动 +' + esc(doc.additions) + " −" + esc(doc.deletions) + "，" + esc(doc.changed_files) + " 个文件" +
      (url ? ' · <a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">在 GitHub 上看这个 PR</a>' : "") + "</div>" +
      '<div class="jump"><button data-action="jump" data-target="sec-body">作者的说明</button>' +
      '<button data-action="jump" data-target="sec-diff">代码改动</button>' +
      '<button data-action="jump" data-target="sec-issue">issue 和讨论</button></div></div>' +
      '<section id="sec-body"><h2>作者的说明</h2><div class="md">' +
      (body.trim() ? core.renderMarkdown(body) : '<p class="empty">作者没有写说明。</p>') + "</div></section>" +
      '<section id="sec-diff"><h2>代码改动</h2><div class="files-summary">' +
      (entries.length ? summary + "。源码默认展开，其余点一下文件名展开。" : "没有代码改动。") + "</div>" +
      entries.map(fileHtml).join("") + "</section>" +
      '<section id="sec-issue"><h2>关联的 issue 和讨论</h2><div class="md">' +
      (issue.trim() ? core.renderMarkdown(issue) : '<p class="empty">这个 PR 没有关联的 issue，也没有讨论。</p>') + "</div></section>"
    );
  }

  function missingText(label) {
    var l = label || {};
    if (l.verdict === "DEFECT") {
      var miss = [];
      if (!String(l.what_wrong || "").trim()) {
        miss.push("哪里错了");
      }
      if (!String(l.trigger_condition || "").trim()) {
        miss.push("什么情况下出错");
      }
      return miss.length ? "还差：" + miss.join("、") : "";
    }
    if (core.labelStatus(l) === "draft") {
      return "还没有选是不是缺陷";
    }
    return "";
  }

  function formHtml(label) {
    var l = label || {};
    var v = l.verdict || "";
    var h = '<div class="q">这个 PR 是不是在修一个上下文压缩缺陷？</div><div class="verdicts">';
    core.VERDICTS.forEach(function (x) {
      h += '<button data-action="verdict" data-v="' + x + '"' + (x === v ? ' class="on"' : "") + ">" + VERDICT_TEXT[x] + "</button>";
    });
    h +=
      "</div>" +
      '<div class="defect-only' + (v === "DEFECT" ? "" : " hidden") + '" id="defect-only">' +
      '<label class="field">哪里错了<small>修复前，哪段代码的什么逻辑是错的？一两句话，写具体的事实。</small>' +
      '<textarea data-field="what_wrong">' + esc(l.what_wrong || "") + "</textarea></label>" +
      '<label class="field">什么情况下出错<small>在什么条件下这个错误会表现出来？</small>' +
      '<textarea data-field="trigger_condition">' + esc(l.trigger_condition || "") + "</textarea></label></div>" +
      '<label class="check"><input type="checkbox" data-field="unsure"' + (l.unsure ? " checked" : "") + ">拿不准</label>" +
      '<label class="field">备注<small>可以不填。拿不准时写一句卡在哪里。</small>' +
      '<textarea class="short" data-field="note">' + esc(l.note || "") + "</textarea></label>" +
      '<div class="missing" id="missing">' + esc(missingText(l)) + "</div>" +
      '<div class="nav"><button data-action="prev">上一个</button><button class="primary" data-action="next">保存，下一个</button></div>' +
      '<div class="nav"><button data-action="next-todo">跳到下一个未完成的</button></div>' +
      '<div class="keys">Ctrl + Enter：保存并到下一个</div>';
    return h;
  }

  /* ---------- statistics page ---------- */

  function formatDuration(sec) {
    if (!sec || sec < 0) {
      return "–";
    }
    sec = Math.round(sec);
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    if (h) {
      return h + " 小时 " + m + " 分";
    }
    return m ? m + " 分 " + s + " 秒" : s + " 秒";
  }

  function kappaText(k) {
    return k == null ? "算不出" : k.toFixed(3);
  }

  function percent(a, b) {
    return b ? Math.round((a / b) * 1000) / 10 + "%" : "–";
  }

  function localTime(iso) {
    if (!iso) {
      return "–";
    }
    var d = new Date(iso);
    if (isNaN(d.getTime())) {
      return "–";
    }
    function two(n) {
      return (n < 10 ? "0" : "") + n;
    }
    return two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + ":" + two(d.getMinutes());
  }

  function dashLoginHtml(cfg, message) {
    var unconfigured = isUnconfigured(cfg);
    return (
      '<div class="login"><h1>标注进度</h1>' +
      (unconfigured
        ? '<p class="error">' + UNCONFIGURED_TEXT + "</p>"
        : '<p class="hint">这一页只给组织标注的人看。输入能读到全部结果的访问码。</p>') +
      '<form data-form="login">' +
      '<label>访问码<input name="token" type="password" autocomplete="current-password"></label>' +
      '<button class="primary" type="submit"' + (unconfigured ? " disabled" : "") + ">进入</button>" +
      '<div class="error" id="login-error">' + esc(message || "") + "</div></form>" +
      '<p class="hint"><a href="selftest.html">刚搭好？先到自检页检查存取是否正常</a></p></div>'
    );
  }

  // what the organiser should know before reading the numbers
  // notices: { publicRepos: ["owner/repo", ...], trial: { id: number of labels } }
  function dashNoticesHtml(notices) {
    var n = notices || {};
    var h = "";
    (n.publicRepos || []).forEach(function (name) {
      h += '<p class="notice bad">存放结果的仓库 ' + esc(name) + " 是公开的，任何人都能看到标注结果。请到这个仓库的 Settings 页面把它改成 Private。</p>";
    });
    Object.keys(n.trial || {}).sort().forEach(function (id) {
      h += '<p class="notice">试用代号 ' + esc(id) + " 存了 " + esc(n.trial[id]) + " 条标注，没有计入下面的数字，也不在导出的文件里。</p>";
    });
    return h;
  }

  /* ---------- self-check page (for whoever sets the site up) ---------- */

  var STEP_MARK = { wait: "·", run: "…", ok: "✓", fail: "✗", skip: "–" };

  // target: where the check writes, e.g. "results/selftest/"; repoName: e.g. "owner/repo"; needsId: ask for an id too
  function selftestHtml(cfg, repoName, target, needsId) {
    var unconfigured = isUnconfigured(cfg);
    return (
      "<h1>存取自检</h1>" +
      '<p class="hint">给搭建的人用：检查一个访问码能不能读写存放结果的仓库，以及仓库的反应是不是标注页需要的那样。' +
      "只会在仓库的 " + esc(target) + " 里写一个小文件，标注页和统计页都不读它。访问码不会被保存。</p>" +
      (unconfigured ? '<p class="error">' + UNCONFIGURED_TEXT + "</p>" : '<p class="hint">结果仓库：<b>' + esc(repoName) + "</b></p>") +
      '<form data-form="selftest" class="bar">' +
      (needsId ? '<label>代号 <input name="annotator" maxlength="24" placeholder="例如 A1"></label>' : "") +
      '<label>访问码 <input name="token" type="password" autocomplete="off"></label>' +
      '<button class="primary" type="submit"' + (unconfigured ? " disabled" : "") + ">开始检查</button></form>" +
      '<div id="steps"></div><div id="verdict"></div>' +
      '<p class="hint"><a href="index.html">标注页</a> · <a href="dashboard.html">统计页</a></p>'
    );
  }

  // steps: [{ title, state: wait | run | ok | fail | skip, detail }]
  function selftestStepsHtml(steps) {
    return (
      '<ol class="steps">' +
      steps
        .map(function (s) {
          var state = STEP_MARK[s.state] ? s.state : "wait";
          return (
            '<li class="step ' + state + '"><span class="mark">' + STEP_MARK[state] + '</span><span class="what">' + esc(s.title) + "</span>" +
            (s.detail ? '<div class="detail">' + esc(s.detail) + "</div>" : "") + "</li>"
          );
        })
        .join("") +
      "</ol>"
    );
  }

  // failed: number of steps that did not pass; done: false while the check is still running
  function selftestVerdictHtml(failed, done) {
    if (!done) {
      return "";
    }
    return failed
      ? '<p class="notice bad">有 ' + failed + " 项没有通过，见上面标 ✗ 的行。改好之后再点一次“开始检查”。</p>"
      : '<p class="notice good">全部通过。这个访问码和这个仓库可以用了。</p>';
  }

  function dashFrameHtml() {
    return (
      "<h1>标注进度</h1>" +
      '<div class="bar"><button data-action="refresh">刷新</button>' +
      '<label class="check"><input type="checkbox" id="auto" checked>每分钟自动刷新</label>' +
      '<span class="hint" id="dash-status"></span></div>' +
      '<div class="bar"><button data-action="csv">导出标注结果（CSV）</button>' +
      '<button data-action="disagree">导出不一致清单（CSV）</button>' +
      '<button data-action="json">导出全部原始数据（JSON）</button>' +
      '<button data-action="logout">退出</button></div>' +
      '<div id="stats"></div>'
    );
  }

  function dashboardHtml(stats) {
    var withAny = 0;
    var levels = Object.keys(stats.coverage)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      });
    levels.forEach(function (n) {
      if (n > 0) {
        withAny += stats.coverage[n];
      }
    });
    var h = '<div class="cards">';
    h += '<div class="card"><div class="big">' + stats.total + '</div><div class="cap">PR 总数</div></div>';
    h += '<div class="card"><div class="big">' + stats.annotators.length + '</div><div class="cap">标注者</div></div>';
    h += '<div class="card"><div class="big">' + withAny + '</div><div class="cap">至少 1 人标完的 PR</div></div>';
    levels.forEach(function (n) {
      if (n >= 2) {
        h += '<div class="card"><div class="big">' + stats.coverage[n] + '</div><div class="cap">恰好 ' + n + " 人标完的 PR</div></div>";
      }
    });
    h += '<div class="card"><div class="big">' + stats.disagreements.length + '</div><div class="cap">意见不一致的 PR</div></div></div>';

    h += "<h2>每位标注者</h2>";
    if (!stats.annotators.length) {
      h += '<p class="hint">还没有人保存过标注。</p>';
    } else {
      h += '<table class="stats"><thead><tr><th class="l">代号</th><th>分到</th><th>已完成</th><th>完成比例</th><th>没写完</th>' +
        "<th>是</th><th>不是</th><th>只是摘要内容</th><th>拿不准</th><th>累计用时</th><th>每个 PR 用时中位数</th><th>最后一次保存</th></tr></thead><tbody>";
      stats.annotators.forEach(function (a) {
        h += '<tr><td class="l">' + esc(a.id) + "</td><td>" + a.assigned + "</td><td>" + a.done + "</td><td>" + percent(a.done, a.assigned) +
          "</td><td>" + a.draft + "</td><td>" + a.DEFECT + "</td><td>" + a.NOT_DEFECT + "</td><td>" + a.SUMMARY_CONTENT + "</td><td>" + a.unsure +
          "</td><td>" + formatDuration(a.seconds) + "</td><td>" + formatDuration(a.medianSeconds) + "</td><td>" + esc(localTime(a.last)) + "</td></tr>";
      });
      h += "</tbody></table>";
      h += '<p class="hint">“没写完”指选了“是”但两句话没填全，或者只写了备注还没选判定。' +
        "用时按两次操作之间的间隔累计，隔了一分钟以上的只算一分钟。</p>";
    }

    h += "<h2>一致性</h2>";
    if (!stats.agreement.length) {
      h += '<p class="hint">还没有被两个人以上标完的 PR。</p>';
    } else {
      h += '<table class="stats"><thead><tr><th>标完的人数</th><th>PR 数</th><th>判定完全相同</th><th>比例</th>' +
        "<th>Fleiss' kappa（三种判定）</th><th>Fleiss' kappa（是 / 其他）</th></tr></thead><tbody>";
      stats.agreement.forEach(function (g) {
        h += "<tr><td>" + g.raters + "</td><td>" + g.items + "</td><td>" + g.allSame + "</td><td>" + percent(g.allSame, g.items) +
          "</td><td>" + kappaText(g.kappa3) + "</td><td>" + kappaText(g.kappa2) + "</td></tr>";
      });
      h += "</tbody></table>";
      h += '<p class="hint">每一行只算恰好被这么多人标完的 PR。所有人的判定都落在同一种上时 kappa 算不出。</p>';
    }
    if (stats.excluded) {
      h += '<p class="hint">一致性和下面的不一致清单不含手册里用作示例的 ' + stats.excluded + " 个 PR。</p>";
    }

    h += "<h2>意见不一致的 PR</h2>";
    if (!stats.disagreements.length) {
      h += '<p class="hint">目前没有。</p>';
    } else {
      var ids = stats.annotators.map(function (a) {
        return a.id;
      });
      var shown = stats.disagreements.slice(0, 300);
      h += '<table class="stats"><thead><tr><th>序号</th><th class="l">PR</th>';
      ids.forEach(function (id) {
        h += '<th class="l">' + esc(id) + "</th>";
      });
      h += "</tr></thead><tbody>";
      shown.forEach(function (d) {
        var by = {};
        d.labels.forEach(function (l) {
          by[l.id] = l;
        });
        h += "<tr><td>" + esc(d.n) + '</td><td class="l">' + esc(d.repo) + " #" + esc(d.pr) + "</td>";
        ids.forEach(function (id) {
          var l = by[id];
          h += '<td class="l">' + (l ? '<span class="v-' + l.verdict + '">' + VERDICT_TEXT[l.verdict] + "</span>" + (l.unsure ? "（拿不准）" : "") : "") + "</td>";
        });
        h += "</tr>";
      });
      h += "</tbody></table>";
      if (stats.disagreements.length > shown.length) {
        h += '<p class="hint">只显示前 ' + shown.length + " 个，共 " + stats.disagreements.length + " 个。完整清单在导出的文件里。</p>";
      }
    }
    return h;
  }

  return {
    VERDICT_TEXT: VERDICT_TEXT,
    FILE_ROW_LIMIT: FILE_ROW_LIMIT,
    FILE_ROW_STEP: FILE_ROW_STEP,
    shortRepo: shortRepo,
    isUnconfigured: isUnconfigured,
    loginHtml: loginHtml,
    bootHtml: bootHtml,
    loadingHtml: loadingHtml,
    loadFailedHtml: loadFailedHtml,
    noItemsHtml: noItemsHtml,
    shellHtml: shellHtml,
    progressHtml: progressHtml,
    syncView: syncView,
    rowClass: rowClass,
    rowHtml: rowHtml,
    sideHtml: sideHtml,
    planFiles: planFiles,
    fileBodyHtml: fileBodyHtml,
    nextRowLimit: nextRowLimit,
    fileHtml: fileHtml,
    prHtml: prHtml,
    missingText: missingText,
    formHtml: formHtml,
    formatDuration: formatDuration,
    localTime: localTime,
    dashLoginHtml: dashLoginHtml,
    dashFrameHtml: dashFrameHtml,
    dashNoticesHtml: dashNoticesHtml,
    BAD_CODE_TEXT: BAD_CODE_TEXT,
    noAnswerText: noAnswerText,
    dashboardHtml: dashboardHtml,
    selftestHtml: selftestHtml,
    selftestStepsHtml: selftestStepsHtml,
    selftestVerdictHtml: selftestVerdictHtml
  };
});
