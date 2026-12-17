/* Where the labels are stored.
   When the site is served by serve.py, the server answers /config.js itself and this file is not used.

   Published as GitHub Pages, the address of the site is https://<account>.github.io/<site repository>/ .
   With "owner" left empty the results repository is looked for under the account in that address, so nothing
   has to be filled in here as long as the results repository carries the name given in "repo". */
window.LABEL_CONFIG = {
  mode: "github",
  apiBase: "https://api.github.com",
  owner: "",                  // empty: the account in the address of the page
  repo: "pr-label-results",   // the results repository (keep it private); "{annotator}" in the name gives every annotator a repository of their own
  branch: "",                 // empty: the repository's default branch
  resultsDir: "results",
  round: "round1",
  shardSize: 50,
  annotators: ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "test"],   // the ids that may log in; an empty list accepts any id
  trialAnnotators: ["test"]   // ids for trying the site out: their labels are left out of the statistics and the exports
};
(function (cfg) {
  var m = /^([a-z0-9][a-z0-9-]*)\.github\.io$/i.exec(String(window.location.hostname || ""));
  if (!cfg.owner && m) {
    cfg.owner = m[1];
  }
})(window.LABEL_CONFIG);
