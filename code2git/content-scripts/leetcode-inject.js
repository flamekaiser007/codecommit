// Runs in the PAGE's own JS context (world: "MAIN"), which is required
// because we need to intercept LeetCode's *own* fetch calls, not just
// ones made by our content script.
//
// LeetCode's flow (confirmed live, July 2026):
//   1. POST /problems/{slug}/submit/                -> { submission_id }
//      request body contains { lang, question_id, typed_code }
//   2. GET  /submissions/detail/{id}/v2/check/       -> polled every ~1s
//      response contains { state: "PENDING" | "STARTED" | "SUCCESS", status_msg, ... }
//
// RESILIENCE NOTE (added August 2026): confirmed via live testing that
// window.fetch can revert to native between problems -- e.g. after
// navigating from one problem to another without a full page reload, or
// possibly due to another installed extension (LeetHub) re-patching fetch
// after this script runs. Root cause wasn't 100% pinned down, so instead
// of relying on injecting once, this script now actively re-asserts its
// patch: on SPA-style URL changes, periodically, and on tab focus. This
// makes it resilient regardless of which of those causes is the real one.

(function () {
  let pendingSubmission = null; // { language, code }
  let originalFetch = window.fetch;

  function ourFetch(...args) {
    const [resource, options] = args;
    const url =
      typeof resource === "string"
        ? resource
        : resource instanceof Request
        ? resource.url
        : "";

    // Step 1: catch the submit request to grab the code + language.
    if (options?.method === "POST" && /\/problems\/[^/]+\/submit\/?$/.test(url)) {
      try {
        const body = typeof options.body === "string" ? JSON.parse(options.body) : options.body;
        pendingSubmission = {
          language: body.lang,
          code: body.typed_code,
        };
      } catch (e) {
        console.warn("[CodeConnect] couldn't parse submit body", e);
      }
    }

    const responsePromise = originalFetch.apply(this, args);

    // Step 2: catch the verdict poll and check for acceptance.
    if (/\/submissions\/detail\/\d+\/(v2\/)?check\/?$/.test(url) && pendingSubmission) {
      responsePromise
        .then((response) => response.clone().json())
        .then((data) => {
          const accepted = data.status_msg === "Accepted" || data.state === "SUCCESS";
          if (!accepted) return;

          const title =
            document.querySelector("[data-cy='question-title']")?.textContent ||
            document.title.replace(" - LeetCode", "") ||
            "Unknown Problem";

          window.postMessage(
            {
              source: "code2git",
              type: "SUBMISSION_SUCCESS",
              platform: "leetcode",
              title: title.trim(),
              language: pendingSubmission.language,
              code: pendingSubmission.code,
            },
            "*"
          );
          pendingSubmission = null;
        })
        .catch(() => {}); // ignore parse errors on unrelated responses
    }

    return responsePromise;
  }

  // Installs our patch, capturing whatever the current window.fetch is as
  // "original" first -- important so we don't lose a legitimate patch from
  // another extension that loaded before us, and so re-installing after
  // OUR OWN patch was overwritten doesn't accidentally wrap itself twice.
  function ensurePatched() {
    if (window.fetch === ourFetch) return; // already patched, nothing to do
    originalFetch = window.fetch;
    window.fetch = ourFetch;
  }

  ensurePatched();

  // --- Re-assert the patch on SPA navigation ---
  // LeetCode moving between problems without a full page reload can leave
  // this script's patch in place OR reset it depending on what triggered
  // the change; re-checking on every route change costs nothing and
  // guarantees correctness either way.
  let lastUrl = location.href;
  function checkUrlChange() {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      pendingSubmission = null; // stale state from the previous problem
      ensurePatched();
    }
  }
  const observer = new MutationObserver(checkUrlChange);
  observer.observe(document, { subtree: true, childList: true });

  const originalPushState = history.pushState;
  history.pushState = function (...args) {
    const result = originalPushState.apply(this, args);
    checkUrlChange();
    return result;
  };
  window.addEventListener("popstate", checkUrlChange);

  // --- Belt-and-suspenders: re-check periodically and on focus too ---
  setInterval(ensurePatched, 3000);
  window.addEventListener("focus", ensurePatched);
})();
