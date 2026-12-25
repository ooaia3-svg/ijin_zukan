/**
 * IndexedDB character store and localStorage / JSON state persistence
 * with prototype-pollution protection and strict backup import validation.
 */

import {
  createSafeDict,
  isValidMyMapsUrl,
  safeJsonParse,
  validateMyMapsUrl,
} from "./schema.js";

export const DB_NAME = "yoshitsune_zukan_db";
const DB_VERSION = 1;
const STORE_NAME = "characters";

export const LS_KEY = "yoshitsune_zukan_state_v1";

export const MAX_STATE_JSON_BYTES = 1024 * 1024;
export const MAX_STATE_ENTRIES = 500;

const CHAR_ID_RE = /^[a-z0-9_]+$/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MIN_PLAYBACK_RATE = 0.8;
const MAX_PLAYBACK_RATE = 2.0;
const DEFAULT_PLAYBACK_RATE = 1.35;
const MAX_FORMATION_UNITS = 5;
const MAX_RESUME_TRACK_INDEX = 100;
const MAX_RESUME_POSITION_SEC = 86400;
const MAX_RESUME_TITLE_LEN = 200;
const VALID_SORT_KEYS = new Set(["sort_year", "name", "imported", "fav_order"]);
const VALID_BATTLE_ZOOMS = new Set(["normal", "compact", "zoomed"]);

export const DEFAULT_APP_STATE = Object.freeze({
  schema_version: "1.0",
  favorites: Object.freeze([]),
  favorite_order: Object.freeze([]),
  playback_rate: DEFAULT_PLAYBACK_RATE,
  audio_mode: "short",
  muted: false,
  selected_skins: Object.freeze(createSafeDict()),
  last_formation: Object.freeze({
    ally: Object.freeze([]),
    enemy: Object.freeze([]),
    ally_mode: "manual",
    enemy_mode: "smart",
  }),
  mymaps_urls: Object.freeze(createSafeDict()),
  default_mymaps_url: "",
  sort_key: "sort_year",
  battle_zoom: "normal",
  playback_resume: null,
});

let cachedDbPromise = null;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidCharId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 64 &&
    CHAR_ID_RE.test(id) &&
    !DANGEROUS_KEYS.has(id)
  );
}

function clampPlaybackRate(rate) {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    return DEFAULT_PLAYBACK_RATE;
  }
  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate));
}

function uniqueValidCharIds(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (out.length >= MAX_STATE_ENTRIES) {
      break;
    }
    if (isValidCharId(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function sanitizeFormationList(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  const out = [];
  for (const item of list) {
    if (isValidCharId(item)) {
      out.push(item);
      if (out.length >= MAX_FORMATION_UNITS) {
        break;
      }
    }
  }
  return out;
}

function sanitizePlaybackResume(raw) {
  if (!isPlainObject(raw)) {
    return null;
  }
  if (!isValidCharId(raw.character_id)) {
    return null;
  }
  const audio_mode = raw.audio_mode === "full" ? "full" : "short";
  const rawIdx = raw.track_index;
  const track_index =
    typeof rawIdx === "number" &&
    Number.isInteger(rawIdx) &&
    rawIdx >= 0 &&
    rawIdx < MAX_RESUME_TRACK_INDEX
      ? rawIdx
      : 0;
  const rawPos = raw.position_sec;
  const position_sec =
    typeof rawPos === "number" &&
    Number.isFinite(rawPos) &&
    rawPos >= 0 &&
    rawPos <= MAX_RESUME_POSITION_SEC
      ? Math.floor(rawPos)
      : 0;
  const title =
    typeof raw.title === "string"
      ? raw.title.trim().slice(0, MAX_RESUME_TITLE_LEN)
      : "";
  const updated_at =
    typeof raw.updated_at === "number" &&
    Number.isFinite(raw.updated_at) &&
    raw.updated_at >= 0
      ? Math.floor(raw.updated_at)
      : 0;

  return {
    character_id: raw.character_id,
    audio_mode,
    track_index,
    position_sec,
    title,
    updated_at,
  };
}

/**
 * Sanitize and auto-repair raw application state into a safe mutable state object.
 * Dynamic dictionaries (selected_skins, mymaps_urls) use Object.create(null).
 */
export function sanitizeAppState(raw) {
  const src = isPlainObject(raw) ? raw : {};

  const favorites = uniqueValidCharIds(src.favorites);
  const favorite_order = uniqueValidCharIds(src.favorite_order);
  const playback_rate = clampPlaybackRate(src.playback_rate);
  const audio_mode = src.audio_mode === "full" ? "full" : "short";
  const muted = typeof src.muted === "boolean" ? src.muted : false;

  const selected_skins = createSafeDict();
  if (isPlainObject(src.selected_skins)) {
    let skinCount = 0;
    for (const [cid, skinId] of Object.entries(src.selected_skins)) {
      if (skinCount >= MAX_STATE_ENTRIES) {
        break;
      }
      if (
        isValidCharId(cid) &&
        typeof skinId === "string" &&
        skinId.trim().length > 0 &&
        skinId.length <= 128
      ) {
        selected_skins[cid] = skinId.trim();
        skinCount += 1;
      }
    }
  }

  const rawFormation = isPlainObject(src.last_formation)
    ? src.last_formation
    : {};
  const ally_mode =
    rawFormation.ally_mode === "manual" ||
    rawFormation.ally_mode === "smart" ||
    rawFormation.ally_mode === "not_smart"
      ? rawFormation.ally_mode
      : "manual";
  const enemy_mode =
    rawFormation.enemy_mode === "smart" ||
    rawFormation.enemy_mode === "not_smart"
      ? rawFormation.enemy_mode
      : "smart";

  const last_formation = {
    ally: sanitizeFormationList(rawFormation.ally),
    enemy: sanitizeFormationList(rawFormation.enemy),
    ally_mode,
    enemy_mode,
  };

  const mymaps_urls = createSafeDict();
  if (isPlainObject(src.mymaps_urls)) {
    let urlCount = 0;
    for (const [cid, rawUrl] of Object.entries(src.mymaps_urls)) {
      if (urlCount >= MAX_STATE_ENTRIES) {
        break;
      }
      if (
        isValidCharId(cid) &&
        typeof rawUrl === "string" &&
        rawUrl.trim() !== "" &&
        isValidMyMapsUrl(rawUrl)
      ) {
        mymaps_urls[cid] = validateMyMapsUrl(rawUrl);
        urlCount += 1;
      }
    }
  }

  const default_mymaps_url =
    typeof src.default_mymaps_url === "string" &&
    src.default_mymaps_url.trim() !== "" &&
    isValidMyMapsUrl(src.default_mymaps_url)
      ? validateMyMapsUrl(src.default_mymaps_url)
      : "";
  const sort_key = VALID_SORT_KEYS.has(src.sort_key)
    ? src.sort_key
    : "sort_year";
  const battle_zoom = VALID_BATTLE_ZOOMS.has(src.battle_zoom)
    ? src.battle_zoom
    : "normal";
  const playback_resume = sanitizePlaybackResume(src.playback_resume);

  return {
    schema_version: "1.0",
    favorites,
    favorite_order,
    playback_rate,
    audio_mode,
    muted,
    selected_skins,
    last_formation,
    mymaps_urls,
    default_mymaps_url,
    sort_key,
    battle_zoom,
    playback_resume,
  };
}

/**
 * Load application state from localStorage, safely auto-repairing broken data.
 */
export function loadAppState() {
  try {
    if (typeof globalThis.localStorage === "undefined") {
      return sanitizeAppState(null);
    }
    const raw = globalThis.localStorage.getItem(LS_KEY);
    if (!raw) {
      return sanitizeAppState(null);
    }
    return sanitizeAppState(safeJsonParse(raw));
  } catch (_) {
    return sanitizeAppState(null);
  }
}

function assertStateEntryLimits(state) {
  if (!isPlainObject(state)) {
    return;
  }
  if (
    (Array.isArray(state.favorites) &&
      state.favorites.length > MAX_STATE_ENTRIES) ||
    (Array.isArray(state.favorite_order) &&
      state.favorite_order.length > MAX_STATE_ENTRIES) ||
    (isPlainObject(state.selected_skins) &&
      Object.keys(state.selected_skins).length > MAX_STATE_ENTRIES) ||
    (isPlainObject(state.mymaps_urls) &&
      Object.keys(state.mymaps_urls).length > MAX_STATE_ENTRIES)
  ) {
    throw new Error(`登録件数が上限(${MAX_STATE_ENTRIES}件)を超えています`);
  }
}

/**
 * Sanitize and persist application state to localStorage.
 */
export function saveAppState(state) {
  assertStateEntryLimits(state);
  const clean = sanitizeAppState(state);
  if (typeof globalThis.localStorage === "undefined") {
    return clean;
  }
  try {
    globalThis.localStorage.setItem(LS_KEY, JSON.stringify(clean));
  } catch (err) {
    if (err && err.name === "QuotaExceededError") {
      const quotaErr = new Error(
        "端末の設定保存容量（localStorage）が不足しています（QuotaExceededError）"
      );
      quotaErr.name = "QuotaExceededError";
      throw quotaErr;
    }
    throw new Error(`設定の保存に失敗しました: ${err?.message || String(err)}`);
  }
  return clean;
}

/**
 * Clear persisted application state from localStorage and return a fresh default state.
 */
export function clearAppState() {
  if (typeof globalThis.localStorage !== "undefined") {
    try {
      globalThis.localStorage.removeItem(LS_KEY);
    } catch (err) {
      throw new Error(
        `設定データの消去に失敗しました: ${err?.message || String(err)}`
      );
    }
  }
  return sanitizeAppState(null);
}

/**
 * Export sanitized application state as formatted JSON string.
 */
export function exportAppStateJson(state) {
  const clean = sanitizeAppState(state);
  return JSON.stringify(clean, null, 2);
}

/**
 * Import application state from backup JSON text.
 * Fail-Loud on oversized payload (>1MB), invalid JSON structure, or any invalid mymaps_urls entry.
 */
export function importAppStateJson(jsonText) {
  if (typeof jsonText !== "string") {
    throw new TypeError("設定バックアップJSONは文字列である必要があります");
  }
  if (jsonText.length > MAX_STATE_JSON_BYTES) {
    throw new Error("設定バックアップJSONのサイズが上限(1MB)を超えています");
  }
  if (typeof TextEncoder === "function") {
    const byteLength = new TextEncoder().encode(jsonText).byteLength;
    if (byteLength > MAX_STATE_JSON_BYTES) {
      throw new Error("設定バックアップJSONのサイズが上限(1MB)を超えています");
    }
  }

  const parsed = safeJsonParse(jsonText);
  if (!isPlainObject(parsed)) {
    throw new Error("設定バックアップJSONのルートはオブジェクトである必要があります");
  }

  assertStateEntryLimits(parsed);

  if (parsed.mymaps_urls !== undefined && parsed.mymaps_urls !== null) {
    if (!isPlainObject(parsed.mymaps_urls)) {
      throw new Error("mymaps_urls はオブジェクトである必要があります");
    }
    for (const [cid, rawUrl] of Object.entries(parsed.mymaps_urls)) {
      if (!isValidCharId(cid)) {
        throw new Error(`mymaps_urls のキャラIDが不正です: ${cid}`);
      }
      if (typeof rawUrl !== "string") {
        throw new Error(`mymaps_urls[${cid}] は文字列である必要があります`);
      }
      if (rawUrl.trim() !== "") {
        validateMyMapsUrl(rawUrl);
      }
    }
  }

  if (
    parsed.default_mymaps_url !== undefined &&
    parsed.default_mymaps_url !== null
  ) {
    if (typeof parsed.default_mymaps_url !== "string") {
      throw new Error("default_mymaps_url は文字列である必要があります");
    }
    if (parsed.default_mymaps_url.trim() !== "") {
      validateMyMapsUrl(parsed.default_mymaps_url);
    }
  }

  return sanitizeAppState(parsed);
}

function normalizeCharacterRecord(record) {
  if (!record || typeof record !== "object") {
    return null;
  }
  return {
    id: record.id,
    json: record.json,
    blobs: createSafeDict(record.blobs),
    importedAt: typeof record.importedAt === "number" ? record.importedAt : 0,
  };
}

function wrapDbError(err, fallbackMsg) {
  if (err && err.name === "QuotaExceededError") {
    const quotaErr = new Error(
      "端末のストレージ容量が不足しているため保存できませんでした（QuotaExceededError）"
    );
    quotaErr.name = "QuotaExceededError";
    return quotaErr;
  }
  return new Error(`${fallbackMsg}: ${err?.message || String(err)}`);
}

/**
 * Open (and cache) the IndexedDB connection for yoshitsune_zukan_db.
 */
export function openDb() {
  if (cachedDbPromise) {
    return cachedDbPromise;
  }
  if (typeof globalThis.indexedDB === "undefined") {
    return Promise.reject(
      new Error("この環境は IndexedDB に未対応です")
    );
  }

  cachedDbPromise = new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        cachedDbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        cachedDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedDbPromise = null;
      reject(wrapDbError(req.error, "IndexedDB を開けませんでした"));
    };
    req.onblocked = () => {
      cachedDbPromise = null;
      reject(new Error("IndexedDB が他タブによってブロックされています"));
    };
  });

  return cachedDbPromise;
}

/**
 * Retrieve all stored character records sorted by sort_year ascending (nulls last), then id.
 */
export async function getAllCharacters() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const list = (req.result || [])
        .map(normalizeCharacterRecord)
        .filter((rec) => rec !== null);
      list.sort((a, b) => {
        const ay =
          typeof a.json?.sort_year === "number" ? a.json.sort_year : Infinity;
        const by =
          typeof b.json?.sort_year === "number" ? b.json.sort_year : Infinity;
        if (ay !== by) {
          return ay - by;
        }
        return String(a.id).localeCompare(String(b.id));
      });
      resolve(list);
    };
    req.onerror = () => {
      reject(wrapDbError(req.error, "キャラ一覧の読み込みに失敗しました"));
    };
    tx.onabort = () => {
      reject(wrapDbError(tx.error, "キャラ一覧の読み込みが中断されました"));
    };
  });
}

/**
 * Retrieve a single character record by id, or null if not found.
 */
export async function getCharacter(id) {
  if (!isValidCharId(id)) {
    return null;
  }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => {
      resolve(req.result ? normalizeCharacterRecord(req.result) : null);
    };
    req.onerror = () => {
      reject(wrapDbError(req.error, `キャラ(${id})の読み込みに失敗しました`));
    };
    tx.onabort = () => {
      reject(wrapDbError(tx.error, `キャラ(${id})の読み込みが中断されました`));
    };
  });
}

/**
 * Insert or overwrite a character record in IndexedDB.
 */
export async function putCharacter(record) {
  if (!record || !isValidCharId(record.id) || !isPlainObject(record.json)) {
    throw new Error("保存対象のキャラレコードが不正です");
  }
  const safeBlobs = createSafeDict(record.blobs);
  const toStore = {
    id: record.id,
    json: record.json,
    blobs: safeBlobs,
    importedAt:
      typeof record.importedAt === "number" ? record.importedAt : Date.now(),
  };

  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(toStore);
    tx.oncomplete = () => resolve(toStore);
    tx.onerror = () => {
      reject(wrapDbError(tx.error, `キャラ(${record.id})の保存に失敗しました`));
    };
    tx.onabort = () => {
      reject(wrapDbError(tx.error, `キャラ(${record.id})の保存が中断されました`));
    };
  });
}

/**
 * Delete a single character record by id.
 */
export async function deleteCharacter(id) {
  if (!isValidCharId(id)) {
    return;
  }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      reject(wrapDbError(tx.error, `キャラ(${id})の削除に失敗しました`));
    };
    tx.onabort = () => {
      reject(wrapDbError(tx.error, `キャラ(${id})の削除が中断されました`));
    };
  });
}

/**
 * Remove all character records from IndexedDB.
 */
export async function clearAllCharacters() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      reject(wrapDbError(tx.error, "キャラデータの全消去に失敗しました"));
    };
    tx.onabort = () => {
      reject(wrapDbError(tx.error, "キャラデータの全消去が中断されました"));
    };
  });
}

/**
 * Request persistent storage from the browser if supported.
 */
export async function requestPersistentStorage() {
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.storage &&
      typeof navigator.storage.persist === "function"
    ) {
      const persisted = await navigator.storage.persist();
      return { supported: true, persisted: Boolean(persisted) };
    }
  } catch (_) {
    // Fall through to unsupported/false
  }
  return { supported: false, persisted: false };
}

/**
 * Estimate storage usage and persistence state.
 */
export async function getStorageEstimate() {
  const result = {
    supported: false,
    usageBytes: 0,
    quotaBytes: 0,
    usageMB: 0,
    quotaMB: 0,
    persisted: false,
  };
  try {
    if (typeof navigator === "undefined" || !navigator.storage) {
      return result;
    }
    if (typeof navigator.storage.persisted === "function") {
      result.persisted = Boolean(await navigator.storage.persisted());
    }
    if (typeof navigator.storage.estimate === "function") {
      const est = await navigator.storage.estimate();
      result.supported = true;
      result.usageBytes = typeof est.usage === "number" ? est.usage : 0;
      result.quotaBytes = typeof est.quota === "number" ? est.quota : 0;
      result.usageMB = Math.round((result.usageBytes / (1024 * 1024)) * 100) / 100;
      result.quotaMB = Math.round((result.quotaBytes / (1024 * 1024)) * 100) / 100;
    }
  } catch (_) {
    // Return best-effort defaults
  }
  return result;
}
