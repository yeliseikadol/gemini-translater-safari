// Background service worker: talks to the Gemini API.
// The content script handles the DOM and the translation cache; the background
// worker only holds the API key and turns a batch of English strings into Russian.

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_MODEL = "gemini-3.5-flash-lite";

// Batching limits so a single request stays comfortably within model limits.
const MAX_ITEMS_PER_REQUEST = 80;
const MAX_CHARS_PER_REQUEST = 12000;

async function getSettings() {
  const { apiKey, model, customInstructions } = await chrome.storage.local.get([
    "apiKey",
    "model",
    "customInstructions",
  ]);
  return {
    apiKey: apiKey || "",
    model: model || DEFAULT_MODEL,
    customInstructions: (customInstructions || "").trim(),
  };
}

function chunkTexts(texts) {
  const chunks = [];
  let current = [];
  let currentChars = 0;
  for (const t of texts) {
    const len = t.length;
    if (
      current.length > 0 &&
      (current.length >= MAX_ITEMS_PER_REQUEST ||
        currentChars + len > MAX_CHARS_PER_REQUEST)
    ) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(t);
    currentChars += len;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// Pull translations out of the model's reply, aligning by id. Accepts either an
// object {"0":"…","1":"…"} (preferred) or a bare array. Returns { out, ok } where
// `out[i]` is a string when present and `ok` counts how many aligned.
function extractTranslations(parsed, texts) {
  const out = new Array(texts.length).fill(undefined);
  let ok = 0;
  if (Array.isArray(parsed)) {
    for (let i = 0; i < texts.length; i++) {
      if (typeof parsed[i] === "string") {
        out[i] = parsed[i];
        ok++;
      }
    }
  } else if (parsed && typeof parsed === "object") {
    for (let i = 0; i < texts.length; i++) {
      const v = parsed[String(i)];
      if (typeof v === "string") {
        out[i] = v;
        ok++;
      }
    }
  }
  return { out, ok };
}

async function callGemini(texts, apiKey, model, customInstructions) {
  const extra = customInstructions
    ? "\n\nAdditional instructions from the user (follow them strictly, e.g. glossary, " +
      "tone, terms to keep in English):\n" +
      customInstructions
    : "";

  // Number every segment so the response can never drift out of alignment.
  const numbered = {};
  texts.forEach((t, i) => (numbered[i] = t));

  const prompt =
    "You are a translation engine. The input is a JSON object mapping an id to an " +
    "English string. Translate each string into natural, fluent Russian.\n\n" +
    "Rules:\n" +
    "- Return ONLY a JSON object with the EXACT same ids, mapping each id to its " +
    "Russian translation.\n" +
    "- Translate EVERY segment. Do NOT copy the English text back.\n" +
    "- Keep as-is only: brand/product names (Discord, Figma, Midjourney), code, URLs, " +
    "and placeholders like {name}, %s, $1.\n\n" +
    "Example:\n" +
    'Input: {"0":"Skills","1":"Welcome to the course!","2":"Discord"}\n' +
    'Output: {"0":"Навыки","1":"Добро пожаловать на курс!","2":"Discord"}' +
    extra +
    "\n\nNow translate and output ONLY the JSON object:\n" +
    "Input: " +
    JSON.stringify(numbered);

  const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
  };

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    let detail = "";
    try {
      detail = (await resp.json())?.error?.message || "";
    } catch (_) {
      /* ignore */
    }
    throw new Error(`Gemini API ${resp.status}: ${detail || resp.statusText}`);
  }

  const data = await resp.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    const reason = data?.candidates?.[0]?.finishReason || "no content";
    throw new Error(`Пустой ответ от Gemini (${reason}).`);
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new Error("Не удалось разобрать ответ Gemini как JSON.");
  }
}

// Translate a chunk, tolerant to a malformed reply: if some segments come back
// missing/misaligned, split the chunk and retry the halves down to single items.
// Always returns an array the same length as `texts` (falling back to the source
// only for a single segment that stubbornly fails).
async function translateChunk(texts, apiKey, model, customInstructions) {
  if (texts.length === 0) return [];

  let parsed;
  try {
    parsed = await callGemini(texts, apiKey, model, customInstructions);
  } catch (err) {
    if (texts.length === 1) throw err; // surface real API errors (quota, key…)
    parsed = null;
  }

  const { out, ok } = parsed
    ? extractTranslations(parsed, texts)
    : { out: new Array(texts.length).fill(undefined), ok: 0 };

  if (ok === texts.length) return out;

  if (texts.length === 1) {
    // Give up gracefully on this one segment; keep the original.
    return [out[0] ?? texts[0]];
  }

  const mid = Math.floor(texts.length / 2);
  const [left, right] = await Promise.all([
    translateChunk(texts.slice(0, mid), apiKey, model, customInstructions),
    translateChunk(texts.slice(mid), apiKey, model, customInstructions),
  ]);
  return [...left, ...right];
}

async function translateTexts(texts) {
  const { apiKey, model, customInstructions } = await getSettings();
  if (!apiKey) {
    throw new Error("Не задан API-ключ. Откройте настройки расширения.");
  }
  const chunks = chunkTexts(texts);
  const results = [];
  for (const chunk of chunks) {
    const translated = await translateChunk(chunk, apiKey, model, customInstructions);
    results.push(...translated);
  }
  return results;
}

// --- toolbar status indicator: a colored dot drawn onto the extension icon ---
// Driven by the content script, per tab. Not the text badge — we render the base
// icon plus a corner dot on an OffscreenCanvas and swap it via chrome.action.setIcon.
const DOT_COLORS = {
  green: "#34a853", // translated
  yellow: "#f9ab00", // translating updates
  red: "#d93025", // API error
  clear: null, // plain icon, no dot
};

const baseBitmaps = {}; // size -> ImageBitmap (cached)

async function getBaseBitmap(size) {
  if (baseBitmaps[size]) return baseBitmaps[size];
  const url = chrome.runtime.getURL(`icons/icon${size}.png`);
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob);
  baseBitmaps[size] = bmp;
  return bmp;
}

async function makeIconData(size, color) {
  const base = await getBaseBitmap(size);
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(base, 0, 0, size, size);
  if (color) {
    const r = Math.max(3, Math.round(size * 0.28));
    const cx = size - r - Math.round(size * 0.03);
    const cy = size - r - Math.round(size * 0.03);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = Math.max(1, Math.round(size * 0.07));
    ctx.strokeStyle = "#ffffff"; // white ring so it reads on any icon
    ctx.stroke();
  }
  return ctx.getImageData(0, 0, size, size);
}

async function setStatusIcon(tabId, name) {
  const color = name in DOT_COLORS ? DOT_COLORS[name] : null;
  try {
    const [i16, i32] = await Promise.all([makeIconData(16, color), makeIconData(32, color)]);
    await chrome.action.setIcon({ tabId, imageData: { 16: i16, 32: i32 } });
  } catch (_) {
    /* tab may be gone */
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "geminiTranslate") {
    translateTexts(msg.texts)
      .then((translations) => sendResponse({ ok: true, translations }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true; // keep the message channel open for the async response
  }
  if (msg?.type === "setBadge" && sender.tab) {
    setStatusIcon(sender.tab.id, msg.badge);
    return false;
  }
});
