/* Shows handbook.md as a page. */
(function () {
  "use strict";
  var el = document.getElementById("handbook");
  if (!el || !window.LabelCore) {
    return;
  }
  fetch("handbook.md", { cache: "no-cache" })
    .then(function (res) {
      if (!res.ok) {
        throw new Error("HTTP " + res.status);
      }
      return res.text();
    })
    .then(
      function (text) {
        el.innerHTML = window.LabelCore.renderMarkdown(text);
      },
      function () {
        el.textContent = "手册没有加载出来，请刷新页面重试。";
      }
    );
})();
