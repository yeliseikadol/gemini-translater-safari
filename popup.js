const translateBtn = document.getElementById("translate");
const restoreBtn = document.getElementById("restore");
const statusEl = document.getElementById("status");
const optionsLink = document.getElementById("options");
const autoSiteEl = document.getElementById("autoSite");
const siteNameEl = document.getElementById("siteName");
const autoInfoEl = document.getElementById("autoInfo");
const autoTextEl = document.getElementById("autoText");
const dotEl = document.getElementById("dot");

let currentTab = null;
let origin = "";
let pageKey = "";
let siteKey = "";

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

function setDot(color) {
  dotEl.className = "dot" + (color ? " " + color : "");
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function sendToTab(tab, msg) {
  try {
    return await chrome.tabs.sendMessage(tab.id, msg);
  } catch (_) {
    // Content script not present (e.g. chrome:// pages, PDF viewer, store).
    return null;
  }
}

// Show whether auto-translation is on for this page / whole site, plus a dot.
async function refreshAutoInfo(state) {
  const marks = await chrome.storage.local.get([pageKey, siteKey]);
  const site = !!marks[siteKey];
  const page = !!marks[pageKey];
  autoSiteEl.checked = site;

  if (site) {
    autoTextEl.textContent = "Автоперевод: весь сайт";
  } else if (page) {
    autoTextEl.textContent = "Автоперевод: только эта страница";
  } else {
    autoTextEl.textContent = "Автоперевод выключен";
  }

  if (state === "translated") setDot("green");
  else if (site || page) setDot("yellow");
  else setDot("");
}

function disableControls(msg) {
  setStatus(msg, true);
  translateBtn.disabled = true;
  restoreBtn.disabled = true;
  autoSiteEl.disabled = true;
  autoInfoEl.style.display = "none";
}

async function init() {
  currentTab = await activeTab();

  try {
    origin = new URL(currentTab.url).origin;
    pageKey = "page:" + origin + new URL(currentTab.url).pathname;
    siteKey = "site:" + origin;
    siteNameEl.textContent = "(" + new URL(currentTab.url).hostname + ")";
  } catch (_) {
    disableControls("На этой странице расширение не работает.");
    return;
  }

  const { apiKey } = await chrome.storage.local.get(["apiKey"]);
  if (!apiKey) {
    setStatus("Сначала задайте API-ключ в настройках.", true);
    translateBtn.disabled = true;
    autoSiteEl.disabled = true;
    return;
  }

  const status = await sendToTab(currentTab, { type: "getStatus" });
  if (status === null) {
    disableControls("На этой странице расширение не работает.");
    return;
  }

  await refreshAutoInfo(status.state);
  if (status.state === "translated") setStatus("Страница переведена.");
}

translateBtn.addEventListener("click", async () => {
  translateBtn.disabled = true;
  restoreBtn.disabled = true;
  setStatus("Перевод…");
  setDot("yellow");
  const res = await sendToTab(currentTab, { type: "translate" });
  translateBtn.disabled = false;
  restoreBtn.disabled = false;
  if (!res) {
    setStatus("На этой странице расширение не работает.", true);
    setDot("");
    return;
  }
  if (!res.ok) {
    setStatus("Ошибка: " + res.error, true);
    setDot("red");
    return;
  }
  if (res.count === 0) {
    setStatus("Всё актуально — нового текста нет.");
  } else {
    setStatus(
      `Готово. Строк: ${res.count}, изменено: ${res.changed}\n` +
        `из кэша: ${res.fromCache}, через Gemini: ${res.fromApi}`
    );
  }
  await refreshAutoInfo("translated");
});

restoreBtn.addEventListener("click", async () => {
  const res = await sendToTab(currentTab, { type: "restore" });
  if (res?.ok) {
    setStatus("Показан оригинал. Автоперевод выключен для этого сайта.");
    await refreshAutoInfo("original");
  }
});

autoSiteEl.addEventListener("change", async () => {
  if (autoSiteEl.checked) {
    await chrome.storage.local.set({ [siteKey]: true });
    // Turning it on translates the current page right away.
    setStatus("Автоперевод включён для всего сайта. Перевод…");
    setDot("yellow");
    const res = await sendToTab(currentTab, { type: "translate" });
    if (res?.ok) {
      setStatus("Весь сайт будет переводиться автоматически.");
      await refreshAutoInfo("translated");
    } else if (res && !res.ok) {
      setStatus("Ошибка: " + res.error, true);
      setDot("red");
    }
  } else {
    await chrome.storage.local.remove(siteKey);
    setStatus("Автоперевод всего сайта выключен.");
    await refreshAutoInfo();
  }
});

optionsLink.addEventListener("click", () => chrome.runtime.openOptionsPage());

init();
