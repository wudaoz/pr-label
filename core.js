/* Pure helpers shared by the labelling page, the statistics page and the tests.
   Nothing in this file touches the DOM or the network. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LabelCore = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var VERDICTS = ["DEFECT", "NOT_DEFECT", "SUMMARY_CONTENT"];
  var ANNOTATOR_RE = /^[A-Za-z0-9_-]{1,24}$/;

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /* ---------- markdown (a safe subset; the input is untrusted text) ---------- */

  var HTML_TAG_NAMES =
    "details|summary|p|div|span|sub|sup|kbd|strong|em|b|i|u|a|picture|source|table|thead|tbody|tr|td|th|" +
    "ul|ol|li|h[1-6]|center|code|pre|hr|blockquote|video|font|small|del|ins|s";
  var RE_HTML_TAG = new RegExp("<\\/?(?:" + HTML_TAG_NAMES + ")(?:\\s[^>\\n]*)?\\/?>", "gi");
  var RE_BR_TAG = /<br\s*\/?>/gi;
  var RE_IMG_TAG = /<img\b[^>\n]*>/gi;
  var IMAGE_LABEL = "〔图片"; // opening bracket + the word for "image"
  var IMAGE_LABEL_END = "〕";
  var LINK_ATTRS = ' target="_blank" rel="noopener noreferrer"';

  function isHttpUrl(u) {
    return /^https?:\/\/\S/i.test(u);
  }

  // As on GitHub, an opening mark must be followed by a non-space and a closing mark must follow a non-space,
  // so that "a ** b" or a file pattern such as src/**/x stays as it is. Bold text may run over a line break
  // inside its paragraph (authors often wrap their lines).
  function emphasis(t) {
    t = t.replace(/\*\*(?!\s)([\s\S]*?[^\s])\*\*/g, "<strong>$1</strong>");
    t = t.replace(/(^|[^*\w\\])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![*\w])/g, "$1<em>$2</em>");
    t = t.replace(/~~([^\n]+?)~~/g, "<del>$1</del>");
    return t;
  }

  var RE_PLACEHOLDER = /[\u0001-\u0004]/;

  // text whose code spans have been replaced by placeholders (see inline)
  function inlineText(raw) {
    var s = raw.replace(RE_IMG_TAG, IMAGE_LABEL + IMAGE_LABEL_END).replace(RE_BR_TAG, "\n").replace(RE_HTML_TAG, "");
    s = escapeHtml(s);
    var held = [];
    function hold(html) {
      held.push(html);
      return "\u0001" + (held.length - 1) + "\u0002";
    }
    // images: never loaded, shown as a link
    s = s.replace(/!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+&quot;[^)\n]*?&quot;)?\)/g, function (m, alt, url) {
      var label = IMAGE_LABEL + (alt ? "：" + alt : "") + IMAGE_LABEL_END;
      return hold(isHttpUrl(url) && !RE_PLACEHOLDER.test(url) ? '<a class="img" href="' + url + '"' + LINK_ATTRS + ">" + label + "</a>" : label);
    });
    // links
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)(?:\s+&quot;[^)\n]*?&quot;)?\)/g, function (m, text, url) {
      if (!isHttpUrl(url) || RE_PLACEHOLDER.test(url)) {
        return m;
      }
      return hold('<a href="' + url + '"' + LINK_ATTRS + ">" + emphasis(text) + "</a>");
    });
    // bare URLs
    s = s.replace(/https?:\/\/[^\s\u0001-\u0004，。；）、》】]+/g, function (u) {
      var tail = "";
      var m;
      while ((m = u.match(/(&gt;|&lt;|&quot;|&#39;|[.,;:!?)\]}*_~])$/))) {
        tail = m[1] + tail;
        u = u.slice(0, -m[1].length);
      }
      if (!isHttpUrl(u)) {
        return u + tail;
      }
      return hold('<a href="' + u + '"' + LINK_ATTRS + ">" + u + "</a>") + tail;
    });
    s = emphasis(s);
    for (var depth = 0; depth < 4 && s.indexOf("\u0001") >= 0; depth++) {
      s = s.replace(/\u0001(\d+)\u0002/g, function (m, i) {
        return held[+i];
      });
    }
    return s;
  }

  function inline(raw) {
    // Code spans are taken out first, because nothing inside them is markup, and put back at the very end.
    // That way bold text or a link may contain a code span.
    var codes = [];
    var s = raw.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, function (m, ticks, body) {
      codes.push("<code>" + escapeHtml(body.replace(/\n/g, " ")) + "</code>");
      return "\u0003" + (codes.length - 1) + "\u0004";
    });
    s = inlineText(s).replace(/\u0003(\d+)\u0004/g, function (m, i) {
      return codes[+i];
    });
    return s.replace(/\n/g, "<br>");
  }

  function matchFence(l) {
    var m = /^\s{0,3}(`{3,})([^`]*)$/.exec(l) || /^\s{0,3}(~{3,})(.*)$/.exec(l);
    return m ? { mark: m[1], info: m[2] } : null;
  }
  var RE_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  var RE_HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  var RE_QUOTE = /^\s{0,3}>\s?(.*)$/;
  var RE_LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  var RE_TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  var MAX_DEPTH = 6;

  function isBlank(l) {
    return /^\s*$/.test(l);
  }

  function splitTableRow(line) {
    var l = line.trim();
    if (l.charAt(0) === "|") {
      l = l.slice(1);
    }
    var cells = [];
    var cur = "";
    for (var i = 0; i < l.length; i++) {
      var c = l.charAt(i);
      if (c === "\\" && l.charAt(i + 1) === "|") {
        cur += "|";
        i++;
      } else if (c === "|") {
        cells.push(cur);
        cur = "";
      } else {
        cur += c;
      }
    }
    if (cur.trim() !== "" || cells.length === 0) {
      cells.push(cur);
    }
    return cells.map(function (x) {
      return x.trim();
    });
  }

  function isTableStart(lines, i) {
    if (i + 1 >= lines.length) {
      return false;
    }
    var head = lines[i];
    var sep = lines[i + 1];
    return head.indexOf("|") >= 0 && sep.indexOf("-") >= 0 && sep.indexOf("|") >= 0 && RE_TABLE_SEP.test(sep);
  }

  function startsBlock(lines, i) {
    var l = lines[i];
    return !!matchFence(l) || RE_HEADING.test(l) || RE_HR.test(l) || RE_QUOTE.test(l) || RE_LIST.test(l) || isTableStart(lines, i);
  }

  function renderBlocks(lines, depth) {
    if (depth > MAX_DEPTH) {
      return "<p>" + escapeHtml(lines.join("\n")).replace(/\n/g, "<br>") + "</p>";
    }
    var html = [];
    var i = 0;
    var m;
    while (i < lines.length) {
      var line = lines[i];
      if (isBlank(line)) {
        i++;
        continue;
      }
      // fenced code
      var fenceStart = matchFence(line);
      if (fenceStart) {
        var fence = fenceStart.mark;
        var code = [];
        i++;
        while (i < lines.length) {
          var cm = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
          if (cm && cm[1].charAt(0) === fence.charAt(0) && cm[1].length >= fence.length) {
            i++;
            break;
          }
          code.push(lines[i]);
          i++;
        }
        html.push('<pre class="md-code"><code>' + escapeHtml(code.join("\n")) + "</code></pre>");
        continue;
      }
      if ((m = line.match(RE_HEADING))) {
        html.push('<div class="md-h md-h' + m[1].length + '">' + inline(m[2]) + "</div>");
        i++;
        continue;
      }
      if (RE_HR.test(line)) {
        html.push("<hr>");
        i++;
        continue;
      }
      if (RE_QUOTE.test(line)) {
        var quoted = [];
        while (i < lines.length && (m = lines[i].match(RE_QUOTE))) {
          quoted.push(m[1]);
          i++;
        }
        html.push("<blockquote>" + renderBlocks(quoted, depth + 1) + "</blockquote>");
        continue;
      }
      if (isTableStart(lines, i)) {
        var head = splitTableRow(lines[i]);
        var rows = [];
        i += 2;
        while (i < lines.length && !isBlank(lines[i]) && lines[i].indexOf("|") >= 0) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        var t = '<div class="md-table"><table><thead><tr>';
        head.forEach(function (c) {
          t += "<th>" + inline(c) + "</th>";
        });
        t += "</tr></thead><tbody>";
        rows.forEach(function (r) {
          t += "<tr>";
          for (var c = 0; c < Math.max(head.length, r.length); c++) {
            t += "<td>" + inline(r[c] == null ? "" : r[c]) + "</td>";
          }
          t += "</tr>";
        });
        html.push(t + "</tbody></table></div>");
        continue;
      }
      if ((m = line.match(RE_LIST))) {
        var baseIndent = m[1].length;
        var ordered = /\d/.test(m[2]);
        var items = [];
        var cur = null;
        var curOffset = baseIndent + 2;
        while (i < lines.length) {
          var l = lines[i];
          var lm = l.match(RE_LIST);
          if (lm && lm[1].length >= baseIndent && lm[1].length < baseIndent + 2) {
            if (/\d/.test(lm[2]) !== ordered) {
              break;
            }
            cur = [lm[3]];
            curOffset = lm[1].length + lm[2].length + 1;
            items.push(cur);
            i++;
            continue;
          }
          if (isBlank(l)) {
            // a blank line keeps the list going only if indented text or another item follows
            var j = i + 1;
            while (j < lines.length && isBlank(lines[j])) {
              j++;
            }
            if (j >= lines.length) {
              break;
            }
            var nm = lines[j].match(RE_LIST);
            var nextIndent = lines[j].match(/^\s*/)[0].length;
            var sameLevelItem = nm && nm[1].length >= baseIndent && nm[1].length < baseIndent + 2 && /\d/.test(nm[2]) === ordered;
            if (!(sameLevelItem || nextIndent >= baseIndent + 2)) {
              break;
            }
            cur.push("");
            i++;
            continue;
          }
          var indent = l.match(/^\s*/)[0].length;
          if (indent >= baseIndent + 2) {
            cur.push(l.slice(Math.min(indent, curOffset)));
            i++;
            continue;
          }
          if (lm || startsBlock(lines, i)) {
            break; // an item of an outer list, or another kind of block
          }
          cur.push(l.trim()); // lazy continuation of the current item
          i++;
        }
        var tag = ordered ? "ol" : "ul";
        var lh = "<" + tag + ">";
        items.forEach(function (it) {
          var first = it[0];
          var box = first.match(/^\[([ xX])\]\s+(.*)$/);
          if (box) {
            it[0] = (box[1] === " " ? "☐ " : "☑ ") + box[2];
          }
          lh += "<li>" + renderBlocks(it, depth + 1) + "</li>";
        });
        html.push(lh + "</" + tag + ">");
        continue;
      }
      // paragraph
      var para = [line];
      i++;
      while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i)) {
        para.push(lines[i]);
        i++;
      }
      html.push("<p>" + inline(para.join("\n")) + "</p>");
    }
    return html.join("\n");
  }

  // remove <!-- ... --> outside fenced code
  function stripComments(lines) {
    var out = [];
    var fence = null;
    var inComment = false;
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (!inComment) {
        var fm = matchFence(l);
        if (fm) {
          if (!fence) {
            fence = fm.mark;
          } else if (fm.mark.charAt(0) === fence.charAt(0) && fm.mark.length >= fence.length && /^\s*$/.test(fm.info)) {
            fence = null;
          }
          out.push(l);
          continue;
        }
      }
      if (fence) {
        out.push(l);
        continue;
      }
      var rest = l;
      var kept = "";
      for (;;) {
        if (inComment) {
          var end = rest.indexOf("-->");
          if (end < 0) {
            rest = "";
            break;
          }
          rest = rest.slice(end + 3);
          inComment = false;
        } else {
          var start = rest.indexOf("<!--");
          if (start < 0) {
            kept += rest;
            break;
          }
          kept += rest.slice(0, start);
          rest = rest.slice(start + 4);
          inComment = true;
        }
      }
      if (kept !== "" || l === "") {
        out.push(kept);
      }
    }
    return out;
  }

  function renderMarkdown(src) {
    var text = String(src == null ? "" : src).replace(/\r\n?/g, "\n").replace(/[\u0001-\u0004]/g, ""); // these four are used as placeholders
    return renderBlocks(stripComments(text.split("\n")), 0);
  }

  /* ---------- unified diff ---------- */

  function classifyPath(p) {
    var s = String(p || "").toLowerCase();
    if (
      /(^|\/)(__tests__|tests?|testing|specs?|e2e|fixtures?|__snapshots__|__mocks__|mocks?)(\/|$)/.test(s) ||
      /[._-](test|spec)s?\.[a-z0-9]+$/.test(s) ||
      /(^|\/)test_[^\/]*$/.test(s) ||
      /_tests?\.[a-z0-9]+$/.test(s) ||
      /\.snap$/.test(s)
    ) {
      return "test";
    }
    if (/prompt/.test(s)) {
      return "source"; // prompt files are often plain text or markdown and still matter
    }
    if (
      /\.(md|mdx|rst|adoc)$/.test(s) ||
      /(^|\/)(docs?|documentation|\.changeset)(\/|$)/.test(s) ||
      /(^|\/)(changelog|readme|license|notice)[^\/]*$/.test(s)
    ) {
      return "docs";
    }
    if (
      /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|poetry\.lock|uv\.lock|go\.sum)$/.test(s) ||
      /\.(lock|min\.js|map|svg|png|jpe?g|gif|webp|ico|pdf)$/.test(s) ||
      /(^|\/)(dist|vendor|generated|locales?|i18n|translations?)(\/|$)/.test(s)
    ) {
      return "other";
    }
    return "source";
  }

  function parseDiff(text) {
    var files = [];
    var cur = null;
    var hunk = null;
    var oldNo = 0;
    var newNo = 0;
    var lines = String(text == null ? "" : text).replace(/\r\n/g, "\n").split("\n");
    if (lines.length && lines[lines.length - 1] === "") {
      lines.pop();
    }
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      var m;
      if (l.lastIndexOf("diff --git ", 0) === 0) {
        m = l.match(/^diff --git a\/(.*?) b\/(.*)$/);
        cur = {
          oldPath: m ? m[1] : "",
          newPath: m ? m[2] : "",
          status: "modified",
          binary: false,
          added: 0,
          removed: 0,
          hunks: [],
          lineCount: 0
        };
        files.push(cur);
        hunk = null;
        continue;
      }
      if (!cur) {
        continue;
      }
      if ((m = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/))) {
        oldNo = +m[1];
        newNo = +m[3];
        hunk = { header: l, lines: [] };
        cur.hunks.push(hunk);
        cur.lineCount++;
        continue;
      }
      if (!hunk) {
        if (l.lastIndexOf("new file mode", 0) === 0) {
          cur.status = "added";
        } else if (l.lastIndexOf("deleted file mode", 0) === 0) {
          cur.status = "deleted";
        } else if (l.lastIndexOf("rename from ", 0) === 0) {
          cur.status = "renamed";
          cur.oldPath = l.slice(12);
        } else if (l.lastIndexOf("rename to ", 0) === 0) {
          cur.status = "renamed";
          cur.newPath = l.slice(10);
        } else if (l.lastIndexOf("--- a/", 0) === 0) {
          cur.oldPath = l.slice(6);
        } else if (l.lastIndexOf("+++ b/", 0) === 0) {
          cur.newPath = l.slice(6);
        } else if (l.lastIndexOf("Binary files ", 0) === 0 || l.lastIndexOf("GIT binary patch", 0) === 0) {
          cur.binary = true;
        }
        continue;
      }
      var c = l.charAt(0);
      if (c === "+") {
        hunk.lines.push({ t: "+", o: null, n: newNo++, s: l.slice(1) });
        cur.added++;
      } else if (c === "-") {
        hunk.lines.push({ t: "-", o: oldNo++, n: null, s: l.slice(1) });
        cur.removed++;
      } else if (c === "\\") {
        hunk.lines.push({ t: "\\", o: null, n: null, s: l.slice(1).trim() });
      } else {
        hunk.lines.push({ t: " ", o: oldNo++, n: newNo++, s: l.slice(1) });
      }
      cur.lineCount++;
    }
    files.forEach(function (f) {
      f.path = f.status === "deleted" ? f.oldPath : f.newPath || f.oldPath;
      f.kind = classifyPath(f.path);
    });
    return files;
  }

  // limit: maximum number of table rows, 0 for no limit
  function renderDiffFile(file, limit) {
    var rows = [];
    var count = 0;
    var done = false;
    for (var h = 0; h < file.hunks.length && !done; h++) {
      var hk = file.hunks[h];
      if (limit && count >= limit) {
        break;
      }
      rows.push('<tr class="hunk"><td class="ln"></td><td class="ln"></td><td class="code">' + escapeHtml(hk.header) + "</td></tr>");
      count++;
      for (var j = 0; j < hk.lines.length; j++) {
        if (limit && count >= limit) {
          done = true;
          break;
        }
        var ln = hk.lines[j];
        var cls = ln.t === "+" ? "add" : ln.t === "-" ? "del" : ln.t === "\\" ? "meta" : "ctx";
        var sign = ln.t === " " ? "&nbsp;" : escapeHtml(ln.t);
        rows.push(
          '<tr class="' + cls + '"><td class="ln">' + (ln.o == null ? "" : ln.o) + '</td><td class="ln">' + (ln.n == null ? "" : ln.n) +
          '</td><td class="code"><span class="sign">' + sign + "</span>" + escapeHtml(ln.s) + "</td></tr>"
        );
        count++;
      }
    }
    return {
      html: '<table class="diff"><tbody>' + rows.join("") + "</tbody></table>",
      shown: count,
      total: file.lineCount
    };
  }

  /* ---------- labels ---------- */

  function cleanText(s) {
    return String(s == null ? "" : s).trim();
  }

  // "empty": nothing entered; "draft": started but incomplete; "done": counts as a label
  function labelStatus(l) {
    if (!l) {
      return "empty";
    }
    var touched = cleanText(l.what_wrong) || cleanText(l.trigger_condition) || cleanText(l.note) || l.unsure;
    if (VERDICTS.indexOf(l.verdict) < 0) {
      return touched ? "draft" : "empty";
    }
    if (l.verdict === "DEFECT" && !(cleanText(l.what_wrong) && cleanText(l.trigger_condition))) {
      return "draft";
    }
    return "done";
  }

  // per PR the entry with the later updated_at wins
  function mergeLabels(a, b) {
    var out = {};
    var k;
    for (k in a || {}) {
      if (has(a, k)) {
        out[k] = a[k];
      }
    }
    for (k in b || {}) {
      if (has(b, k)) {
        if (!out[k] || String(b[k].updated_at || "") > String(out[k].updated_at || "")) {
          out[k] = b[k];
        }
      }
    }
    return out;
  }

  function partOf(position, shardSize) {
    return Math.floor(position / shardSize);
  }

  function partName(part) {
    var s = String(part);
    while (s.length < 3) {
      s = "0" + s;
    }
    return "part_" + s + ".json";
  }

  function partFromName(name) {
    var m = /^part_(\d{3,})\.json$/.exec(name);
    return m ? parseInt(m[1], 10) : null;
  }

  function utf8ToBase64(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  function base64ToUtf8(b64) {
    var bin = atob(String(b64).replace(/\s+/g, ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder("utf-8").decode(bytes);
  }

  /* ---------- statistics ---------- */

  // rows: one array of category counts per item; every row must sum to the same number of raters
  function fleissKappa(rows) {
    var N = rows.length;
    if (!N) {
      return null;
    }
    var k = rows[0].length;
    var n = 0;
    var j;
    for (j = 0; j < k; j++) {
      n += rows[0][j];
    }
    if (n < 2) {
      return null;
    }
    var totals = [];
    for (j = 0; j < k; j++) {
      totals.push(0);
    }
    var pBar = 0;
    for (var i = 0; i < N; i++) {
      var sq = 0;
      for (j = 0; j < k; j++) {
        totals[j] += rows[i][j];
        sq += rows[i][j] * rows[i][j];
      }
      pBar += (sq - n) / (n * (n - 1));
    }
    pBar /= N;
    var pe = 0;
    for (j = 0; j < k; j++) {
      var p = totals[j] / (N * n);
      pe += p * p;
    }
    if (1 - pe < 1e-12) {
      return null;
    }
    return (pBar - pe) / (1 - pe);
  }

  function median(values) {
    if (!values.length) {
      return null;
    }
    var v = values.slice().sort(function (a, b) {
      return a - b;
    });
    var mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  }

  function assignedKeys(index, assignment, annotator) {
    var all = index.items.map(function (it) {
      return it.key;
    });
    if (assignment && assignment.annotators && has(assignment.annotators, annotator) && Array.isArray(assignment.annotators[annotator])) {
      var wanted = {};
      assignment.annotators[annotator].forEach(function (k) {
        wanted[k] = true;
      });
      return all.filter(function (k) {
        return wanted[k];
      });
    }
    return all;
  }

  // results: { annotator: { prKey: label } }
  // excluded: optional list of PR keys left out of the agreement figures (PRs whose answer the handbook gives away)
  function computeStats(index, assignment, results, excluded) {
    var skip = {};
    (excluded || []).forEach(function (k) {
      skip[k] = true;
    });
    var skipped = 0;
    var ids = {};
    var a;
    for (a in results || {}) {
      if (has(results, a)) {
        ids[a] = true;
      }
    }
    if (assignment && assignment.annotators) {
      for (a in assignment.annotators) {
        if (has(assignment.annotators, a)) {
          ids[a] = true;
        }
      }
    }
    var annotators = Object.keys(ids).sort();
    var perAnnotator = annotators.map(function (id) {
      var labels = (results && results[id]) || {};
      var keys = assignedKeys(index, assignment, id);
      var row = { id: id, assigned: keys.length, done: 0, draft: 0, DEFECT: 0, NOT_DEFECT: 0, SUMMARY_CONTENT: 0, unsure: 0, seconds: 0, medianSeconds: null, last: "" };
      var secs = [];
      keys.forEach(function (k) {
        var l = labels[k];
        var st = labelStatus(l);
        if (st === "draft") {
          row.draft++;
        }
        if (st !== "done") {
          return;
        }
        row.done++;
        row[l.verdict]++;
        if (l.unsure) {
          row.unsure++;
        }
        if (l.seconds > 0) {
          row.seconds += l.seconds;
          secs.push(l.seconds);
        }
      });
      for (var k in labels) {
        if (has(labels, k) && String(labels[k].updated_at || "") > row.last) {
          row.last = String(labels[k].updated_at || "");
        }
      }
      row.medianSeconds = median(secs);
      return row;
    });

    var coverage = {};
    var groups = {};
    var disagreements = [];
    index.items.forEach(function (it) {
      var done = [];
      annotators.forEach(function (id) {
        var l = results && results[id] && results[id][it.key];
        if (labelStatus(l) === "done") {
          done.push({ id: id, verdict: l.verdict, unsure: !!l.unsure });
        }
      });
      var n = done.length;
      coverage[n] = (coverage[n] || 0) + 1;
      if (has(skip, it.key)) {
        skipped++;
        return;
      }
      if (n < 2) {
        return;
      }
      var counts3 = [0, 0, 0];
      done.forEach(function (d) {
        counts3[VERDICTS.indexOf(d.verdict)]++;
      });
      var same = counts3.indexOf(n) >= 0;
      var g = groups[n] || (groups[n] = { raters: n, items: 0, allSame: 0, rows3: [], rows2: [] });
      g.items++;
      if (same) {
        g.allSame++;
      }
      g.rows3.push(counts3);
      g.rows2.push([counts3[0], n - counts3[0]]);
      if (!same) {
        disagreements.push({ n: it.n, key: it.key, repo: it.repo, pr: it.pr, labels: done });
      }
    });
    var agreement = Object.keys(groups)
      .map(function (n) {
        var g = groups[n];
        return {
          raters: g.raters,
          items: g.items,
          allSame: g.allSame,
          kappa3: fleissKappa(g.rows3),
          kappa2: fleissKappa(g.rows2)
        };
      })
      .sort(function (x, y) {
        return x.raters - y.raters;
      });
    return {
      total: index.items.length,
      annotators: perAnnotator,
      coverage: coverage,
      excluded: skipped,
      agreement: agreement,
      disagreements: disagreements
    };
  }

  /* ---------- ids for trying the site out ---------- */

  var DEFAULT_TRIAL_IDS = ["test"];

  // the ids whose labels are left out of the statistics and the exports
  function trialIds(cfg) {
    var list = cfg && Array.isArray(cfg.trialAnnotators) ? cfg.trialAnnotators : DEFAULT_TRIAL_IDS;
    return list.map(String);
  }

  // { results: the results without those ids, dropped: { id: number of labels that hold something } }
  function dropTrial(results, ids) {
    var kept = {};
    var dropped = {};
    Object.keys(results || {}).forEach(function (id) {
      if (ids.indexOf(id) < 0) {
        kept[id] = results[id];
        return;
      }
      var n = 0;
      Object.keys(results[id] || {}).forEach(function (k) {
        if (labelStatus(results[id][k]) !== "empty") {
          n++;
        }
      });
      dropped[id] = n;
    });
    return { results: kept, dropped: dropped };
  }

  function csvCell(v) {
    var s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function toCsv(rows) {
    return rows
      .map(function (r) {
        return r.map(csvCell).join(",");
      })
      .join("\r\n") + "\r\n";
  }

  function exportRows(index, results) {
    var rows = [["n", "repo", "pr", "annotator", "status", "verdict", "what_wrong", "trigger_condition", "unsure", "note", "seconds", "updated_at"]];
    Object.keys(results || {})
      .sort()
      .forEach(function (id) {
        index.items.forEach(function (it) {
          var l = results[id][it.key];
          var status = labelStatus(l);
          if (status === "empty") {
            return; // nothing entered (at most some reading time)
          }
          // the two sentences belong to a "defect" verdict only; text left over from an earlier choice is not exported
          var isDefect = l.verdict === "DEFECT";
          rows.push([
            it.n, it.repo, it.pr, id, status, l.verdict || "",
            isDefect ? cleanText(l.what_wrong) : "", isDefect ? cleanText(l.trigger_condition) : "",
            l.unsure ? "Y" : "", cleanText(l.note), l.seconds || 0, l.updated_at || ""
          ]);
        });
      });
    return rows;
  }

  return {
    VERDICTS: VERDICTS,
    ANNOTATOR_RE: ANNOTATOR_RE,
    escapeHtml: escapeHtml,
    renderMarkdown: renderMarkdown,
    classifyPath: classifyPath,
    parseDiff: parseDiff,
    renderDiffFile: renderDiffFile,
    labelStatus: labelStatus,
    mergeLabels: mergeLabels,
    partOf: partOf,
    partName: partName,
    partFromName: partFromName,
    utf8ToBase64: utf8ToBase64,
    base64ToUtf8: base64ToUtf8,
    fleissKappa: fleissKappa,
    median: median,
    assignedKeys: assignedKeys,
    computeStats: computeStats,
    trialIds: trialIds,
    dropTrial: dropTrial,
    toCsv: toCsv,
    exportRows: exportRows
  };
});
