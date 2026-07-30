const apiKeyEl = document.getElementById("apiKey");
const modelEl = document.getElementById("model");
const customInstructionsEl = document.getElementById("customInstructions");
const saveBtn = document.getElementById("save");
const savedEl = document.getElementById("saved");
const cacheInfoEl = document.getElementById("cacheInfo");
const clearCacheBtn = document.getElementById("clearCache");
const loadModelsBtn = document.getElementById("loadModels");
const modelsStatusEl = document.getElementById("modelsStatus");

const CACHE_PREFIX = "tr:";
const DEFAULT_MODEL = "gemini-3.5-flash-lite";

// Fallback list used when we haven't fetched the account's models yet.
// The "Load models" button replaces this with the live list from the API.
const FALLBACK_MODELS = [
  { id: "gemini-3.5-flash-lite", label: "gemini-3.5-flash-lite — быстрее и дешевле всего" },
  { id: "gemini-3.1-flash-lite", label: "gemini-3.1-flash-lite — дешёвая, чуть новее ядро" },
  { id: "gemini-3.6-flash", label: "gemini-3.6-flash — баланс скорости и качества" },
  { id: "gemini-3.5-flash", label: "gemini-3.5-flash — умнее" },
];

function populateModels(models, selected) {
  modelEl.innerHTML = "";
  // Make sure the currently-selected model is always present as an option.
  if (selected && !models.some((m) => m.id === selected)) {
    models = [{ id: selected, label: selected }, ...models];
  }
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.label || m.id;
    modelEl.appendChild(opt);
  }
  if (selected) modelEl.value = selected;
}

async function load() {
  const { apiKey, model, customInstructions, cachedModels } =
    await chrome.storage.local.get([
      "apiKey",
      "model",
      "customInstructions",
      "cachedModels",
    ]);
  if (apiKey) apiKeyEl.value = apiKey;
  if (customInstructions) customInstructionsEl.value = customInstructions;
  const list =
    Array.isArray(cachedModels) && cachedModels.length ? cachedModels : FALLBACK_MODELS;
  populateModels(list, model || DEFAULT_MODEL);
  await refreshCacheInfo();
}

async function fetchModels() {
  const apiKey = apiKeyEl.value.trim();
  if (!apiKey) {
    modelsStatusEl.textContent = "Сначала введите ключ.";
    return;
  }
  modelsStatusEl.textContent = "Загрузка…";
  try {
    const url =
      "https://generativelanguage.googleapis.com/v1beta/models?key=" +
      encodeURIComponent(apiKey) +
      "&pageSize=200";
    const resp = await fetch(url);
    if (!resp.ok) {
      let detail = "";
      try {
        detail = (await resp.json())?.error?.message || "";
      } catch (_) {}
      throw new Error(`${resp.status}: ${detail || resp.statusText}`);
    }
    const data = await resp.json();
    const models = (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => ({ id: m.name.replace(/^models\//, ""), display: m.displayName }))
      .filter((m) => m.id.startsWith("gemini") && !m.id.includes("embedding"))
      .map((m) => ({ id: m.id, label: m.display ? `${m.id} — ${m.display}` : m.id }))
      .sort((a, b) => b.id.localeCompare(a.id)); // newest-ish first

    if (models.length === 0) throw new Error("Подходящих моделей не найдено.");

    await chrome.storage.local.set({ cachedModels: models });
    const current = modelEl.value;
    populateModels(models, models.some((m) => m.id === current) ? current : models[0].id);
    modelsStatusEl.textContent = `Найдено моделей: ${models.length}.`;
  } catch (err) {
    modelsStatusEl.textContent = "Ошибка: " + String(err.message || err);
  }
}

async function refreshCacheInfo() {
  const all = await chrome.storage.local.get(null);
  const count = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX)).length;
  cacheInfoEl.textContent = `Записей в кэше: ${count}`;
}

saveBtn.addEventListener("click", async () => {
  await chrome.storage.local.set({
    apiKey: apiKeyEl.value.trim(),
    model: modelEl.value,
    customInstructions: customInstructionsEl.value.trim(),
  });
  savedEl.textContent = "Сохранено ✓";
  setTimeout(() => (savedEl.textContent = ""), 2000);
});

loadModelsBtn.addEventListener("click", fetchModels);

clearCacheBtn.addEventListener("click", async () => {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
  if (keys.length === 0) return;
  await chrome.storage.local.remove(keys);
  await refreshCacheInfo();
});

load();
