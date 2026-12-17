/* Reading and writing label files through the GitHub "repository contents" API.
   The same calls work against a real GitHub repository and against serve.py, which imitates that API.

   Layout in the results repository:
     <resultsDir>/<round>/<annotator>/part_NNN.json     one file per block of PRs
   Each file: { "annotator": "...", "round": "...", "part": N, "labels": { "<pr key>": {...} } } */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./core.js"));
  } else {
    root.LabelStorage = factory(root.LabelCore);
  }
})(typeof self !== "undefined" ? self : this, function (core) {
  "use strict";

  var PLACEHOLDER = "{annotator}";

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  // One results repository per annotator is possible: write "{annotator}" inside cfg.repo.
  function usesOwnRepos(cfg) {
    return String(cfg.repo || "").indexOf(PLACEHOLDER) >= 0;
  }

  function configFor(cfg, annotator) {
    var out = {};
    for (var k in cfg) {
      if (Object.prototype.hasOwnProperty.call(cfg, k)) {
        out[k] = cfg[k];
      }
    }
    out.repo = String(cfg.repo || "").split(PLACEHOLDER).join(annotator);
    return out;
  }

  function makeStore(cfg, token, fetchImpl) {
    var doFetch = fetchImpl || function (u, o) {
      return fetch(u, o);
    };
    var apiBase = String(cfg.apiBase || "").replace(/\/+$/, "");
    var repoRoot = apiBase + "/repos/" + encodeURIComponent(cfg.owner) + "/" + encodeURIComponent(cfg.repo);
    var roundDir = (cfg.resultsDir || "results") + "/" + (cfg.round || "round1");

    function urlFor(path, withRef) {
      var u = repoRoot + "/contents/" + path.split("/").map(encodeURIComponent).join("/");
      if (withRef && cfg.branch) {
        u += "?ref=" + encodeURIComponent(cfg.branch);
      }
      return u;
    }

    function httpError(status, data) {
      var e = new Error((data && data.message) || "HTTP " + status);
      e.status = status;
      return e;
    }

    async function call(method, url, body) {
      // A browser refuses to send a header with such characters, and the refusal looks like a dead network.
      if (/[^\x21-\x7e]/.test(String(token))) {
        var bad = new Error("the access code holds a character that cannot be sent");
        bad.badCode = true;
        throw bad;
      }
      var opts = {
        method: method,
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" },
        cache: "no-store"
      };
      if (body) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
      var res;
      try {
        res = await doFetch(url, opts);
      } catch (e) {
        // the request never got an answer: no network, a blocked address, a server that is down
        var down = new Error("no answer from the server (" + ((e && e.message) || e) + ")");
        down.network = true;
        throw down;
      }
      var data = null;
      try {
        data = await res.json();
      } catch (e) {
        data = null;
      }
      return { status: res.status, data: data };
    }

    function request(method, path, body) {
      return call(method, urlFor(path, method === "GET"), body);
    }

    // The results repository as this code sees it: { full_name, private, ... }. Throws an error with .status
    // otherwise (401: the code is not accepted; 403 or 404: the code is accepted but may not see the repository).
    async function repoInfo() {
      var r = await call("GET", repoRoot, null);
      if (r.status !== 200) {
        throw httpError(r.status, r.data);
      }
      return r.data && typeof r.data === "object" ? r.data : {};
    }

    // Can this code reach the results repository at all? Resolves to true, otherwise throws as repoInfo does.
    async function checkAccess() {
      await repoInfo();
      return true;
    }

    // entries of a folder; a missing folder is an empty one
    async function listDir(path) {
      var r = await request("GET", path);
      if (r.status === 404) {
        return [];
      }
      if (r.status !== 200) {
        throw httpError(r.status, r.data);
      }
      return Array.isArray(r.data) ? r.data : [];
    }

    // { value, sha } or null when the file does not exist
    async function getJson(path) {
      var r = await request("GET", path);
      if (r.status === 404) {
        return null;
      }
      if (r.status !== 200) {
        throw httpError(r.status, r.data);
      }
      if (!r.data || typeof r.data.content !== "string" || r.data.encoding !== "base64") {
        throw new Error("unexpected answer for " + path);
      }
      return { value: JSON.parse(core.base64ToUtf8(r.data.content)), sha: r.data.sha };
    }

    async function putJson(path, value, sha, message) {
      var body = { message: message, content: core.utf8ToBase64(JSON.stringify(value, null, 1) + "\n") };
      if (cfg.branch) {
        body.branch = cfg.branch;
      }
      if (sha) {
        body.sha = sha;
      }
      var r = await request("PUT", path, body);
      if (r.status === 200 || r.status === 201) {
        return r.data && r.data.content ? r.data.content.sha : null;
      }
      throw httpError(r.status, r.data);
    }

    function shardPath(annotator, part) {
      return roundDir + "/" + annotator + "/" + core.partName(part);
    }

    // Writes one block. If the copy on the server changed in the meantime (or we never read it),
    // the two versions are merged PR by PR and the write is tried again.
    async function saveShard(annotator, part, labels, knownSha) {
      var path = shardPath(annotator, part);
      var sha = knownSha || null;
      var current = labels;
      var lastError = null;
      for (var attempt = 0; attempt < 5; attempt++) {
        try {
          var count = Object.keys(current).length;
          var newSha = await putJson(
            path,
            { annotator: annotator, round: cfg.round || "round1", part: part, labels: current },
            sha,
            "labels: " + annotator + " part " + part + " (" + count + ")"
          );
          return { sha: newSha, labels: current };
        } catch (e) {
          lastError = e;
          if (e.status !== 409 && e.status !== 422) {
            throw e;
          }
          await sleep(200 + Math.floor(Math.random() * 600) * (attempt + 1));
          var remote = await getJson(path);
          if (remote) {
            sha = remote.sha;
            current = core.mergeLabels((remote.value && remote.value.labels) || {}, current);
          } else {
            sha = null;
          }
        }
      }
      throw lastError;
    }

    async function loadAnnotatorDir(annotator, cache) {
      var entries = await listDir(roundDir + "/" + annotator);
      var labels = {};
      var shas = {};
      var fresh = {};
      for (var i = 0; i < entries.length; i++) {
        var part = entries[i].type === "file" ? core.partFromName(entries[i].name) : null;
        if (part === null) {
          continue;
        }
        var id = annotator + "/" + part;
        var hit = cache && cache[id] && cache[id].sha === entries[i].sha ? cache[id] : null;
        if (!hit) {
          var got = await getJson(shardPath(annotator, part));
          if (!got) {
            continue;
          }
          hit = { sha: got.sha, labels: (got.value && got.value.labels) || {} };
        }
        fresh[id] = hit;
        shas[part] = hit.sha;
        labels = core.mergeLabels(labels, hit.labels);
      }
      return { labels: labels, shas: shas, cache: fresh };
    }

    async function loadAnnotator(annotator) {
      var r = await loadAnnotatorDir(annotator, null);
      return { labels: r.labels, shas: r.shas };
    }

    // everything of every annotator; pass the cache of the previous call to skip unchanged files
    async function loadAll(cache) {
      var entries = await listDir(roundDir);
      var results = {};
      var fresh = {};
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].type !== "dir" || !core.ANNOTATOR_RE.test(entries[i].name)) {
          continue;
        }
        var r = await loadAnnotatorDir(entries[i].name, cache);
        results[entries[i].name] = r.labels;
        for (var k in r.cache) {
          if (Object.prototype.hasOwnProperty.call(r.cache, k)) {
            fresh[k] = r.cache[k];
          }
        }
      }
      return { results: results, cache: fresh };
    }

    return {
      repoInfo: repoInfo,
      checkAccess: checkAccess,
      listDir: listDir,
      getJson: getJson,
      putJson: putJson,
      saveShard: saveShard,
      loadAnnotator: loadAnnotator,
      loadAll: loadAll,
      shardPath: shardPath
    };
  }

  return { makeStore: makeStore, configFor: configFor, usesOwnRepos: usesOwnRepos };
});
