/* A check for whoever sets the site up: can this access code read and write the results repository, and does the
   repository answer the way the labelling page relies on (a new file, an update, a refused stale version,
   a merge after a refusal)?
   It writes one small file under <resultsDir>/selftest/ and nowhere else. "selftest" takes the place of the
   round in the path, so the labelling page and the statistics page never read what is written here.
   The access code is kept in memory only. */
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

  var FOLDER = "selftest";
  var DEFAULT_ID = "check";
  var TEXT = "自检 ✓ 中文 😀 <b>&\"'";
  var READ_TRIES = 4;
  var READ_PAUSE_MS = cfg.retryDelayMs > 0 ? cfg.retryDelayMs : 1500;
  var needsId = storage.usesOwnRepos(cfg) || cfg.mode === "local";
  var running = false;

  function byId(id) {
    return document.getElementById(id);
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function label(note) {
    return { verdict: "NOT_DEFECT", what_wrong: "", trigger_condition: "", unsure: false, note: note, seconds: 0, updated_at: new Date().toISOString() };
  }

  // an error whose text is already meant for the reader
  function plain(text) {
    var e = new Error(text);
    e.plain = true;
    return e;
  }

  function isRateLimit(e) {
    return !!e && (e.status === 429 || (e.status === 403 && /rate limit/i.test(String(e.message || ""))));
  }

  // doing: "repo" (looking at the repository), "read" or "write" (a file in it)
  function explain(e, doing, repoName) {
    if (e && e.plain) {
      return e.message;
    }
    var said = e && e.status ? "（服务器返回 " + e.status + "：" + String(e.message || "") + "）" : "";
    if (e && e.badCode) {
      return views.BAD_CODE_TEXT;
    }
    if (e && e.network) {
      return views.noAnswerText(cfg);
    }
    if (!e || !e.status) {
      return "程序出错：" + ((e && e.message) || e);
    }
    if (e.status === 401) {
      return "访问码不对，或者已经过期。" + said;
    }
    if (isRateLimit(e)) {
      return "访问得太频繁，被暂时限制了。过几分钟再试。" + said;
    }
    if (cfg.mode === "local") {
      return (e.status === 403 ? "这个访问码不能读写这个位置。不填代号时要用管理访问码；填了代号要用这个代号自己的访问码。" : "没有成功。") + said;
    }
    if (doing === "repo") {
      return (
        "这个访问码看不到仓库 " + repoName + "。可能是仓库名和 config.js 里写的不一样，" +
        "也可能是生成访问码时没有在“Only select repositories”里选中这个仓库。" + said
      );
    }
    if (doing === "write" && (e.status === 403 || e.status === 404)) {
      return "访问码写不了这个仓库。生成访问码时，Repository permissions 里的 Contents 要选“Read and write”。" + said;
    }
    if (doing === "write" && e.status === 409) {
      return "仓库拒绝了写入。如果这个仓库还是空的（建的时候没有勾“Add a README file”），先在仓库页面上随便建一个文件再试。" + said;
    }
    if (e.status === 403 || e.status === 404) {
      return "访问码读不了这个仓库里的文件。生成访问码时，Repository permissions 里的 Contents 要选“Read and write”。" + said;
    }
    return "没有成功。" + said;
  }

  function buildSteps(store, who, repoName) {
    var path = store.shardPath(who, 0);
    function file(labels) {
      return { annotator: who, round: FOLDER, part: 0, labels: labels };
    }
    return [
      {
        title: "访问码能看到存放结果的仓库",
        doing: "repo",
        blocking: true,
        run: async function (ctx) {
          ctx.info = await store.repoInfo();
          return "仓库 " + String(ctx.info.full_name || repoName);
        }
      },
      {
        title: "这个仓库是私有的",
        doing: "repo",
        blocking: false,
        run: async function (ctx) {
          if (ctx.info.private === false) {
            throw plain("这个仓库是公开的，任何人都能看到标注结果。到仓库的 Settings 页面最下面，把它改成 Private。");
          }
          return ctx.info.private === true ? "" : "服务器没有说它是不是私有的，请自己在仓库页面上确认。";
        }
      },
      {
        title: "写入一个文件",
        doing: "write",
        blocking: true,
        run: async function (ctx) {
          ctx.first = await store.saveShard(who, 0, { selftest_a: label(TEXT) }, null);
          return path;
        }
      },
      {
        title: "读回来，和写进去的一样",
        doing: "read",
        blocking: true,
        run: async function (ctx) {
          for (var i = 1; ; i++) {
            var got = await store.getJson(path);
            if (got && got.sha === ctx.first.sha) {
              var back = got.value && got.value.labels && got.value.labels.selftest_a;
              if (!back || back.note !== TEXT) {
                throw plain("读回来的内容和写进去的不一样。");
              }
              return "中文和符号都没有变";
            }
            if (i >= READ_TRIES) {
              throw plain("写进去之后，读到的还是旧内容。");
            }
            await sleep(READ_PAUSE_MS);
          }
        }
      },
      {
        title: "更新这个文件",
        doing: "write",
        blocking: true,
        run: async function (ctx) {
          var labels = {};
          Object.keys(ctx.first.labels).forEach(function (k) {
            labels[k] = ctx.first.labels[k];
          });
          labels.selftest_a = label(TEXT + " 2");
          ctx.secondSha = await store.putJson(path, file(labels), ctx.first.sha, "selftest: update");
          return "";
        }
      },
      {
        title: "拿旧版本去覆盖会被拒绝",
        doing: "write",
        blocking: false,
        run: async function (ctx) {
          try {
            await store.putJson(path, file({}), ctx.first.sha, "selftest: stale version");
          } catch (e) {
            if (e && (e.status === 409 || e.status === 422)) {
              return "被拒绝了（返回 " + e.status + "），这是对的";
            }
            throw e;
          }
          throw plain("旧版本覆盖成功了。同一个代号在两台电脑上同时标的时候，后保存的会盖掉先保存的。");
        }
      },
      {
        title: "两边都改过时能自动合并",
        doing: "write",
        blocking: false,
        run: async function (ctx) {
          var r = await store.saveShard(who, 0, { selftest_b: label("另一台电脑上的改动") }, ctx.first.sha);
          if (!r.labels.selftest_a || !r.labels.selftest_b) {
            throw plain("合并之后少了一条。");
          }
          return "";
        }
      },
      {
        title: "按文件夹读取",
        doing: "read",
        blocking: false,
        run: async function () {
          for (var i = 1; ; i++) {
            var all = await store.loadAnnotator(who);
            if (all.labels.selftest_a && all.labels.selftest_b) {
              return "";
            }
            if (i >= READ_TRIES) {
              throw plain("读到的内容不全。");
            }
            await sleep(READ_PAUSE_MS);
          }
        }
      }
    ];
  }

  async function run(token, annotator) {
    var who = annotator || DEFAULT_ID;
    var conf = storage.configFor(cfg, who);
    conf.round = FOLDER;
    var repoName = conf.owner + "/" + conf.repo;
    var store = storage.makeStore(conf, token);
    var steps = buildSteps(store, who, repoName);
    var shown = steps.map(function (s) {
      return { title: s.title, state: "wait", detail: "" };
    });
    var failed = 0;
    var stopped = false;
    var ctx = {};
    function draw(done) {
      byId("steps").innerHTML = views.selftestStepsHtml(shown);
      byId("verdict").innerHTML = views.selftestVerdictHtml(failed, done);
    }
    for (var i = 0; i < steps.length; i++) {
      if (stopped) {
        shown[i].state = "skip";
        shown[i].detail = "前面有一步没过，这一步没有做";
        continue;
      }
      shown[i].state = "run";
      draw(false);
      try {
        shown[i].detail = (await steps[i].run(ctx)) || "";
        shown[i].state = "ok";
      } catch (e) {
        failed++;
        shown[i].state = "fail";
        shown[i].detail = explain(e, steps[i].doing, repoName);
        stopped = steps[i].blocking;
      }
    }
    draw(true);
  }

  function showPage() {
    var target = (cfg.resultsDir || "results") + "/" + FOLDER + "/";
    var repoName = String(cfg.owner || "") + "/" + String(cfg.repo || "");
    appEl.innerHTML = views.selftestHtml(cfg, repoName, target, needsId);
    var input = appEl.querySelector('input[name="token"]');
    if (input && input.focus) {
      input.focus();
    }
  }

  appEl.addEventListener("submit", function (e) {
    e.preventDefault();
    if (running) {
      return;
    }
    var form = e.target;
    var tokenEl = form.querySelector('[name="token"]');
    var idEl = form.querySelector('[name="annotator"]');
    var token = String(tokenEl ? tokenEl.value : "").trim();
    var annotator = String(idEl ? idEl.value : "").trim();
    var verdict = byId("verdict");
    if (!token) {
      verdict.innerHTML = '<p class="notice bad">请先填访问码。</p>';
      return;
    }
    if (annotator && !core.ANNOTATOR_RE.test(annotator)) {
      verdict.innerHTML = '<p class="notice bad">代号只能用字母、数字、下划线和短横线，最多 24 个字符。</p>';
      return;
    }
    if (storage.usesOwnRepos(cfg) && !annotator) {
      verdict.innerHTML = '<p class="notice bad">每人一个仓库的配置下，要填代号，检查的是这个代号的仓库。</p>';
      return;
    }
    running = true;
    var button = form.querySelector("button");
    if (button) {
      button.disabled = true;
    }
    var finish = function () {
      running = false;
      if (button) {
        button.disabled = false;
      }
    };
    run(token, annotator).then(finish, function (err) {
      finish();
      verdict.innerHTML = '<p class="notice bad">' + core.escapeHtml("程序出错：" + ((err && err.message) || err)) + "</p>";
    });
  });

  showPage();
})();
