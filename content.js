// Content script: translates the page English -> Russian with a persistent cache.
//
// Speed: it runs at document_start, keeps the translation memory in RAM, and hooks
// a MutationObserver immediately. Cached text is substituted synchronously the
// moment it appears in the DOM (no per-node storage round-trips), so on a revisit
// the Russian shows up basically together with the page. Only genuinely new text
// is sent to Gemini afterwards, in the background.
//
// Toolbar icon shows a colored dot: green = translated, yellow = translating
// updates, red = API error.

(() => {
  if (window.__geminiTranslatorLoaded) return;
  window.__geminiTranslatorLoaded = true;

  const TARGET_LANG = "ru";
  let cachePrefix = `tr:${TARGET_LANG}:0:`;
  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEXTAREA",
    "CODE",
    "PRE",
    "KBD",
    "SAMP",
  ]);
  const DEBUG = false;

  let originalNodes = []; // [{ node, text }] — for restore
  let state = "original"; // "original" | "translated"
  let observer = null;
  let pending = new Set(); // nodes needing the API (cache misses)
  let debounceTimer = null;
  let busy = false;

  // In-memory translation memory: hash(sourceText) -> translation.
  let memCache = null;
  let memReady = false;
  let earlyNodes = []; // seen before memCache finished loading
  const written = new WeakMap(); // node -> exact value we wrote (skip our own output)

  // --- cyrb53 hash for short cache keys ---
  function hash(str) {
    let h1 = 0xdeadbeef ^ 0;
    let h2 = 0x41c6ce57 ^ 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  const storageKey = (core) => cachePrefix + hash(core);
  const pageKey = () => "page:" + location.origin + location.pathname;
  const siteKey = () => "site:" + location.origin;

  async function refreshCachePrefix() {
    const { customInstructions } = await chrome.storage.local.get(["customInstructions"]);
    const instr = (customInstructions || "").trim();
    cachePrefix = `tr:${TARGET_LANG}:${instr ? hash(instr) : "0"}:`;
  }

  function setBadge(name) {
    chrome.runtime.sendMessage({ type: "setBadge", badge: name }).catch(() => {});
  }

  // --- translation memory in RAM ---
  async function loadMemCache() {
    const all = await chrome.storage.local.get(null);
    memCache = new Map();
    const pl = cachePrefix.length;
    for (const k in all) {
      if (k.startsWith(cachePrefix) && typeof all[k] === "string") {
        memCache.set(k.slice(pl), all[k]);
      }
    }
    memReady = true;
  }
  const cacheGet = (core) => (memCache ? memCache.get(hash(core)) : undefined);
  const cacheSet = (core, tr) => memCache && memCache.set(hash(core), tr);

  async function ensureMem() {
    if (memReady) return;
    await loadMemCache();
    drainEarly();
  }

  // --- node filtering ---
  function nodeAllowed(node) {
    const parent = node.parentNode;
    if (!parent) return false;
    if (SKIP_TAGS.has(parent.nodeName)) return false;
    if (parent.isContentEditable) return false;
    return true;
  }
  function isTranslatable(node) {
    const text = node.nodeValue;
    if (!text) return false;
    const t = text.trim();
    if (t.length < 2) return false;
    if (!/[A-Za-z]/.test(t)) return false; // no latin -> skip
    if (written.get(node) === text) return false; // our own output, unchanged
    return true;
  }

  function collectTextNodes(root) {
    const nodes = [];
    if (!root || !root.nodeType) return nodes;
    if (root.nodeType === Node.TEXT_NODE) {
      if (nodeAllowed(root) && isTranslatable(root)) nodes.push(root);
      return nodes;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return nodeAllowed(node) && isTranslatable(node)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT;
      },
    });
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    return nodes;
  }

  // Preserve leading/trailing whitespace while swapping the core text.
  function applyTranslation(node, translated) {
    const raw = node.nodeValue;
    const leading = raw.match(/^\s*/)[0];
    const trailing = raw.match(/\s*$/)[0];
    const value = leading + translated + trailing;
    originalNodes.push({ node, text: raw });
    node.nodeValue = value;
    written.set(node, value);
  }

  // Handle one candidate node: apply instantly from cache, or queue for the API.
  function handleNode(node) {
    if (!nodeAllowed(node) || !isTranslatable(node)) return;
    if (!memReady) {
      earlyNodes.push(node);
      return;
    }
    const core = node.nodeValue.trim();
    const t = cacheGet(core);
    if (t !== undefined) {
      if (t !== core) applyTranslation(node, t); // cached, non-trivial -> apply now
    } else {
      pending.add(node); // unknown -> needs Gemini
      scheduleFlush();
    }
  }
  function handleNodes(nodes) {
    for (const node of nodes) handleNode(node);
  }
  function drainEarly() {
    const nodes = earlyNodes;
    earlyNodes = [];
    handleNodes(nodes);
    refreshBadge();
  }

  function refreshBadge() {
    if (pending.size > 0) setBadge("yellow");
    else if (originalNodes.length > 0) {
      state = "translated";
      setBadge("green");
    }
  }

  // Ask the background worker to translate cores; update memory + storage.
  async function apiTranslate(cores) {
    const resp = await chrome.runtime.sendMessage({ type: "geminiTranslate", texts: cores });
    if (!resp?.ok) throw new Error(resp?.error || "Ошибка перевода.");
    const toStore = {};
    const map = new Map();
    for (let i = 0; i < cores.length; i++) {
      const core = cores[i];
      const tr = resp.translations[i];
      map.set(core, tr);
      cacheSet(core, tr);
      toStore[storageKey(core)] = tr;
    }
    await chrome.storage.local.set(toStore);
    return map;
  }

  function groupByCore(nodes) {
    const byCore = new Map();
    for (const node of nodes) {
      const core = node.nodeValue.trim();
      let e = byCore.get(core);
      if (!e) {
        e = { nodes: [] };
        byCore.set(core, e);
      }
      e.nodes.push(node);
    }
    return byCore;
  }

  // --- observer for new / changed text (updates check) ---
  function startObserver() {
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "characterData") {
          handleNode(m.target);
        } else {
          for (const added of m.addedNodes) {
            if (added.nodeType === Node.TEXT_NODE) handleNode(added);
            else if (added.nodeType === Node.ELEMENT_NODE) {
              for (const tn of collectTextNodes(added)) handleNode(tn);
            }
          }
        }
      }
      refreshBadge();
    });
    observer.observe(document.documentElement || document, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  }
  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    pending.clear();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }
  function scheduleFlush() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flushPending, 500);
  }
  async function flushPending() {
    if (busy) {
      scheduleFlush();
      return;
    }
    const nodes = [...pending].filter((n) => n.isConnected && isTranslatable(n));
    pending.clear();
    if (nodes.length === 0) return;
    busy = true;
    setBadge("yellow");
    try {
      const byCore = groupByCore(nodes);
      const misses = [];
      for (const [core, e] of byCore) {
        const t = cacheGet(core); // may have been filled meanwhile
        if (t !== undefined) {
          if (t !== core) for (const n of e.nodes) applyTranslation(n, t);
        } else {
          misses.push(core);
        }
      }
      if (misses.length) {
        const map = await apiTranslate(misses);
        for (const core of misses) {
          const tr = map.get(core);
          if (typeof tr === "string" && tr !== core) {
            for (const n of byCore.get(core).nodes) applyTranslation(n, tr);
          }
        }
      }
      state = "translated";
      setBadge("green");
    } catch (e) {
      setBadge("red");
      if (DEBUG) console.log("[Gemini Translator] update error", e);
    } finally {
      busy = false;
    }
    if (pending.size > 0) scheduleFlush();
  }

  // --- full translate from the popup button (also enables auto for this page) ---
  async function translatePage() {
    if (busy) return { ok: true, count: 0, changed: 0, sameAsSource: 0, fromApi: 0, fromCache: 0 };
    busy = true;
    try {
      await ensureMem();
      const nodes = collectTextNodes(document.body || document.documentElement);
      const byCore = groupByCore(nodes);
      let changed = 0;
      let sameAsSource = 0;
      let fromCache = 0;
      const misses = [];

      for (const [core, e] of byCore) {
        const t = cacheGet(core);
        if (t !== undefined) {
          fromCache++;
          if (t !== core) {
            for (const n of e.nodes) applyTranslation(n, t);
            changed++;
          } else {
            sameAsSource++;
          }
        } else {
          misses.push(core);
        }
      }

      let fromApi = 0;
      if (misses.length) {
        setBadge("yellow");
        let map;
        try {
          map = await apiTranslate(misses);
        } catch (err) {
          setBadge("red");
          return {
            ok: false,
            error: String(err.message || err),
            count: byCore.size,
            changed,
            sameAsSource,
            fromApi: 0,
            fromCache,
          };
        }
        for (const core of misses) {
          const tr = map.get(core);
          if (typeof tr === "string" && tr !== core) {
            for (const n of byCore.get(core).nodes) applyTranslation(n, tr);
            changed++;
          } else {
            sameAsSource++;
          }
        }
        fromApi = misses.length;
      }

      if (changed > 0) state = "translated";
      setBadge(state === "translated" ? "green" : "clear");

      // Remember this page and keep watching for updates.
      await chrome.storage.local.set({ [pageKey()]: true });
      startObserver();

      return { ok: true, count: byCore.size, changed, sameAsSource, fromApi, fromCache };
    } finally {
      busy = false;
    }
  }

  async function restore() {
    stopObserver();
    for (const { node, text } of originalNodes) {
      try {
        node.nodeValue = text;
      } catch (_) {
        /* node may be gone */
      }
    }
    originalNodes = [];
    state = "original";
    await chrome.storage.local.remove([pageKey(), siteKey()]);
    setBadge("clear");
  }

  // --- auto mode: only on pages/sites the user has opted into ---
  async function startAuto() {
    const marks = await chrome.storage.local.get([pageKey(), siteKey()]);
    if (!marks[pageKey()] && !marks[siteKey()]) return; // stay manual
    startObserver(); // catch streaming DOM immediately
    await ensureMem(); // load translation memory into RAM
    handleNodes(collectTextNodes(document.body || document.documentElement));
    refreshBadge();
  }

  // Handle SPA navigation (URL change without a full reload).
  let lastUrl = location.href;
  function onUrlMaybeChanged() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    stopObserver();
    originalNodes = [];
    state = "original";
    setBadge("clear");
    setTimeout(startAuto, 400);
  }
  window.addEventListener("popstate", onUrlMaybeChanged);
  for (const method of ["pushState", "replaceState"]) {
    const orig = history[method];
    history[method] = function () {
      const r = orig.apply(this, arguments);
      onUrlMaybeChanged();
      return r;
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "getStatus") {
      sendResponse({ state });
      return false;
    }
    if (msg?.type === "translate") {
      translatePage()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
      return true;
    }
    if (msg?.type === "restore") {
      restore()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
      return true;
    }
    return false;
  });

  // Kick off as early as possible.
  refreshCachePrefix().then(startAuto);
})();
