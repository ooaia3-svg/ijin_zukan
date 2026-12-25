/**
 * Main PWA Application Orchestrator:
 * - Service Worker registration & persistent storage request
 * - 4-screen routing (home / detail / select / battle) + battle->detail suspend/resume
 * - Leak-free Sprite ObjectURL cache with per-character & full revocation
 * - Centralized AudioPlaylistPlayer, SfxEngine, Modal, Toast, and safe multi-ZIP import
 */

import { AudioPlaylistPlayer } from "./audio_player.js";
import { resolveAudioTracks } from "./schema.js";
import { SfxEngine } from "./sfx.js";
import {
  clearAllCharacters,
  clearAppState,
  getAllCharacters,
  loadAppState,
  putCharacter,
  requestPersistentStorage,
  saveAppState,
} from "./storage.js";
import { mountBattleScreen } from "./ui_battle.js";
import { mountDetailScreen } from "./ui_detail.js";
import { mountHomeScreen } from "./ui_home.js";
import { mountSelectScreen } from "./ui_select.js";
import { parseCharacterZip } from "./zip_reader.js";

const appEl = document.getElementById("app");
const audioEl = document.getElementById("globalAudio");
const modalRootEl = document.getElementById("modalRoot");
const toastRootEl = document.getElementById("toastRoot");

// Dedicated mount layers so battle can be suspended while inspecting detail
const primaryLayer = document.createElement("div");
primaryLayer.className = "screen-layer";
const overlayLayer = document.createElement("div");
overlayLayer.className = "screen-layer is-hidden";
appEl.append(primaryLayer, overlayLayer);

const APP_VERSION = "v1.1.0";
const APP_CACHE_TAG = "r6";
const RESUME_SAVE_INTERVAL_MS = 4000;

let appState = loadAppState();
let roster = [];
let rosterById = new Map();
let currentScreen = null;
let currentHandle = null;
let detailOverlayHandle = null;
let navigationSeq = 0;
let lastAudioNotice = "";
let modalDismissible = true;
let sessionHomeTab = "favorites";
let activeAudioMode = appState.audio_mode;
let lastResumeSaveAt = 0;
let swRegistration = null;

// Centralized Sprite ObjectURL cache to prevent leaks across re-renders
const spriteUrlCache = new Map(); // key: `${charId}::${filePath}` -> objectUrl

function revokeCharSprites(charId) {
  const prefix = `${charId}::`;
  for (const [key, url] of spriteUrlCache.entries()) {
    if (key.startsWith(prefix)) {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {
        // ignore revoke errors
      }
      spriteUrlCache.delete(key);
    }
  }
}

function revokeAllSprites() {
  for (const url of spriteUrlCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch (_) {
      // ignore revoke errors
    }
  }
  spriteUrlCache.clear();
}

function getSelectedSkin(rec) {
  if (!rec || !rec.json) {
    return null;
  }
  const skins = Array.isArray(rec.json.skins) ? rec.json.skins : [];
  if (skins.length === 0) {
    return null;
  }
  const savedId = appState.selected_skins[rec.id];
  if (savedId) {
    const matched = skins.find((s) => s.id === savedId);
    if (matched) {
      return matched;
    }
  }
  return skins[0];
}

function getSpriteUrl(rec, skinId = null) {
  if (!rec || !rec.json || !rec.blobs) {
    return null;
  }
  const skins = Array.isArray(rec.json.skins) ? rec.json.skins : [];
  let filePath = null;

  if (skinId) {
    const matched = skins.find((s) => s.id === skinId);
    if (matched && matched.file && rec.blobs[matched.file]) {
      filePath = matched.file;
    } else if (rec.blobs[skinId]) {
      filePath = skinId;
    }
  }

  if (!filePath) {
    const selected = getSelectedSkin(rec);
    if (selected && selected.file && rec.blobs[selected.file]) {
      filePath = selected.file;
    }
  }

  if (!filePath) {
    const firstPng = Object.keys(rec.blobs).find((k) => k.endsWith(".png"));
    if (firstPng) {
      filePath = firstPng;
    }
  }

  if (!filePath || !rec.blobs[filePath]) {
    return null;
  }

  const cacheKey = `${rec.id}::${filePath}`;
  if (spriteUrlCache.has(cacheKey)) {
    return spriteUrlCache.get(cacheKey);
  }
  const url = URL.createObjectURL(rec.blobs[filePath]);
  spriteUrlCache.set(cacheKey, url);
  return url;
}

function showToast(message, isError = false) {
  if (!toastRootEl) {
    return;
  }
  const item = document.createElement("div");
  item.className = isError ? "toast-item is-error" : "toast-item";
  item.textContent = message;
  toastRootEl.appendChild(item);
  setTimeout(() => {
    item.remove();
  }, 3400);
}

function openModal(contentNode, opts = {}) {
  if (!modalRootEl) {
    return;
  }
  modalDismissible = opts.dismissible !== false;
  modalRootEl.textContent = "";
  modalRootEl.appendChild(contentNode);
  modalRootEl.hidden = false;
}

function closeModal() {
  if (!modalRootEl) {
    return;
  }
  modalRootEl.hidden = true;
  modalRootEl.textContent = "";
  modalDismissible = true;
}

if (modalRootEl) {
  modalRootEl.addEventListener("click", (e) => {
    if (e.target === modalRootEl && modalDismissible) {
      closeModal();
    }
  });
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && modalRootEl && !modalRootEl.hidden && modalDismissible) {
    closeModal();
  }
});

// Audio & SFX engines
const sfx = new SfxEngine({ muted: appState.muted });
const audioPlayer = new AudioPlaylistPlayer(audioEl, {
  playbackRate: appState.playback_rate,
  muted: appState.muted,
  album: "偉人図鑑",
  onStateChange: () => {
    if (currentHandle && typeof currentHandle.onAudioUpdate === "function") {
      currentHandle.onAudioUpdate();
    }
  },
  onTrackChange: () => {
    if (currentHandle && typeof currentHandle.onAudioUpdate === "function") {
      currentHandle.onAudioUpdate();
    }
  },
  onNotice: (msg) => {
    lastAudioNotice = msg || "";
    if (currentHandle && typeof currentHandle.onAudioUpdate === "function") {
      currentHandle.onAudioUpdate();
    }
  },
  onError: (err) => {
    const msg = err?.message || String(err);
    lastAudioNotice = `音声再生エラー: ${msg}`;
    showToast(`音声再生エラー: ${msg}`, true);
    if (currentHandle && typeof currentHandle.onAudioUpdate === "function") {
      currentHandle.onAudioUpdate();
    }
  },
});

function syncEnginesFromState() {
  audioPlayer.setPlaybackRate(appState.playback_rate);
  audioPlayer.setMuted(appState.muted);
  sfx.setMuted(appState.muted);
}

function updateState(mutator) {
  const prevState = appState;
  try {
    const draft = typeof mutator === "function" ? mutator(prevState) : mutator;
    const saved = saveAppState(draft);
    appState = saved;
    syncEnginesFromState();
    return { ok: true, state: appState };
  } catch (err) {
    appState = prevState;
    syncEnginesFromState();
    const error = err instanceof Error ? err : new Error(String(err));
    showToast(error.message || "設定の保存に失敗しました", true);
    return { ok: false, state: appState, error };
  }
}

function replaceState(nextRaw) {
  const prevState = appState;
  try {
    const saved = saveAppState(nextRaw);
    appState = saved;
    syncEnginesFromState();
    return { ok: true, state: appState };
  } catch (err) {
    appState = prevState;
    syncEnginesFromState();
    const error = err instanceof Error ? err : new Error(String(err));
    showToast(error.message || "設定の保存に失敗しました", true);
    return { ok: false, state: appState, error };
  }
}

async function clearAllData() {
  audioPlayer.stop();
  let charactersCleared = false;
  try {
    await clearAllCharacters();
    charactersCleared = true;
    revokeAllSprites();
    const cleared = clearAppState();
    appState = cleared && typeof cleared === "object" ? cleared : loadAppState();
    syncEnginesFromState();
    await reloadRoster();
    return { ok: true, error: null };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const error = charactersCleared
      ? new Error(`キャラデータは削除済みですが、設定データの消去に失敗しました: ${rawMsg}`)
      : err instanceof Error
        ? err
        : new Error(rawMsg);
    try {
      appState = loadAppState();
      syncEnginesFromState();
    } catch (_) {
      // Keep current in-memory state if reload fails
    }
    try {
      await reloadRoster();
    } catch (_) {
      // Preserve original clear error even if secondary reload fails
    }
    return { ok: false, error };
  }
}

function toggleMute() {
  const nextMuted = !appState.muted;
  const res = updateState((st) => ({ ...st, muted: nextMuted }));
  if (currentHandle && typeof currentHandle.onMuteChange === "function") {
    currentHandle.onMuteChange();
  }
  if (detailOverlayHandle && typeof detailOverlayHandle.onMuteChange === "function") {
    detailOverlayHandle.onMuteChange();
  }
  return res.state.muted;
}

async function reloadRoster() {
  try {
    roster = await getAllCharacters();
  } catch (err) {
    roster = [];
    showToast(err?.message || "キャラデータの読み込みに失敗しました", true);
  }
  rosterById = new Map();
  for (const rec of roster) {
    rosterById.set(rec.id, rec);
  }
  return roster;
}

async function importZipFiles(files) {
  const logs = [];
  let okCount = 0;
  let failCount = 0;

  for (const file of files) {
    try {
      const record = await parseCharacterZip(file);
      await putCharacter(record);
      revokeCharSprites(record.id);
      const blobCount = Object.keys(record.blobs || {}).length;
      logs.push(`✅ ${file.name} ➔ ${record.json.names.ja}（素材 ${blobCount}件）`);
      okCount += 1;
    } catch (err) {
      failCount += 1;
      logs.push(`❌ ${file.name}: ${err?.message || String(err)}`);
    }
  }

  await reloadRoster();
  return { okCount, failCount, logs };
}

function persistPlaybackResume(force = false) {
  const pState = audioPlayer.getState();
  if (pState.mode === "idle" || !pState.currentTrack || !pState.currentTrack.characterId) {
    return;
  }
  const now = Date.now();
  if (!force && now - lastResumeSaveAt < RESUME_SAVE_INTERVAL_MS) {
    return;
  }
  lastResumeSaveAt = now;
  const nextResume = {
    character_id: pState.currentTrack.characterId,
    audio_mode: activeAudioMode === "full" ? "full" : "short",
    track_index:
      typeof pState.currentTrack.charTrackIndex === "number"
        ? pState.currentTrack.charTrackIndex
        : 0,
    position_sec: Math.max(0, Math.floor(pState.trackRelativeTime || 0)),
    title: pState.currentTrack.title || "",
    updated_at: now,
  };
  try {
    appState = saveAppState({ ...appState, playback_resume: nextResume });
  } catch (_) {
    // Do not interrupt active playback if localStorage quota is temporarily tight
  }
}

function clearPlaybackResume() {
  if (!appState.playback_resume) {
    return;
  }
  try {
    appState = saveAppState({ ...appState, playback_resume: null });
  } catch (_) {
    // ignore
  }
  if (currentHandle && typeof currentHandle.onAudioUpdate === "function") {
    currentHandle.onAudioUpdate();
  }
}

if (audioEl) {
  audioEl.addEventListener("timeupdate", () => {
    persistPlaybackResume(false);
  });
  audioEl.addEventListener("pause", () => {
    if (!audioEl.ended) {
      persistPlaybackResume(true);
    }
  });
  audioEl.addEventListener("ended", () => {
    const pState = audioPlayer.getState();
    const isPlaylistEnd =
      pState.mode === "mse" ||
      (pState.mode === "ram" && pState.currentIndex >= pState.totalTracks - 1);
    if (isPlaylistEnd) {
      clearPlaybackResume();
    }
  });
}

async function playCharacters(records, audioMode, playOpts = {}) {
  lastAudioNotice = "";
  const mode = audioMode === "full" ? "full" : "short";
  activeAudioMode = mode;
  const tracks = [];

  for (const rec of records) {
    const resolved = resolveAudioTracks(rec.json, mode);
    let charTrackIndex = 0;
    for (const item of resolved) {
      if (rec.blobs && rec.blobs[item.key]) {
        const blobKey = item.key;
        const targetRec = rec;
        tracks.push({
          title: item.title,
          artist: item.artist,
          characterId: item.characterId,
          charTrackIndex,
          getBlob: async () => targetRec.blobs[blobKey] || null,
        });
        charTrackIndex += 1;
      }
    }
  }

  if (tracks.length === 0) {
    const msg =
      mode === "full"
        ? "じっくり版のMP3が見つかりませんでした。"
        : "サクッと版のMP3が見つかりませんでした。";
    lastAudioNotice = msg;
    showToast(msg, true);
    if (currentHandle && typeof currentHandle.onAudioUpdate === "function") {
      currentHandle.onAudioUpdate();
    }
    return false;
  }

  const ok = await audioPlayer.loadAndPlay(tracks, playOpts);
  if (ok) {
    persistPlaybackResume(true);
  }
  return ok;
}

async function resumeLastPlayback() {
  const resume = appState.playback_resume;
  if (!resume || !resume.character_id) {
    showToast("前回の再生位置がありません", true);
    return false;
  }
  const targetRec = rosterById.get(resume.character_id);
  if (!targetRec) {
    clearPlaybackResume();
    showToast("前回の再生キャラが見つかりませんでした", true);
    return false;
  }
  const mode = resume.audio_mode === "full" ? "full" : "short";
  if (appState.audio_mode !== mode) {
    updateState((st) => ({ ...st, audio_mode: mode }));
  }
  const others = roster.filter((r) => r.id !== targetRec.id);
  return await playCharacters([targetRec, ...others], mode, {
    startIndex: resume.track_index || 0,
    startOffsetSec: resume.position_sec || 0,
  });
}

async function triggerAppUpdate() {
  showToast("最新版の更新を確認しています...");
  if (swRegistration && typeof swRegistration.update === "function") {
    try {
      await swRegistration.update();
    } catch (_) {
      // Proceed to reload even if SW update check failed offline
    }
  }
  window.location.reload();
}

let currentParams = {};
let hasDetailOverlayHistory = false;
let skipNextPopstate = false;

function serializeHistoryParams(screen, params) {
  if (!params || typeof params !== "object") {
    return {};
  }
  if (screen === "detail") {
    return {
      characterId: typeof params.characterId === "string" ? params.characterId : "",
      fromBattle: false,
      rosterIds: Array.isArray(params.rosterIds)
        ? params.rosterIds.filter((id) => typeof id === "string")
        : [],
    };
  }
  if (screen === "battle") {
    return {
      allyIds: Array.isArray(params.allyIds) ? [...params.allyIds] : [],
      enemyIds: Array.isArray(params.enemyIds) ? [...params.enemyIds] : [],
      allyMode: params.allyMode,
      enemyMode: params.enemyMode,
      allyLifeBonus: Number(params.allyLifeBonus) || 0,
    };
  }
  return {};
}

function safeHistoryPush(stateObj) {
  try {
    if (window.history && typeof window.history.pushState === "function") {
      window.history.pushState(stateObj, "");
    }
  } catch (_) {
    // Ignore history API restrictions (e.g. opaque origins)
  }
}

function safeHistoryReplace(stateObj) {
  try {
    if (window.history && typeof window.history.replaceState === "function") {
      window.history.replaceState(stateObj, "");
    }
  } catch (_) {
    // Ignore history API restrictions
  }
}

function closeDetailOverlay() {
  if (detailOverlayHandle) {
    detailOverlayHandle.unmount();
    detailOverlayHandle = null;
  }
  overlayLayer.textContent = "";
  overlayLayer.classList.add("is-hidden");
  primaryLayer.classList.remove("is-hidden");
}

function openDetailFromBattle(characterId) {
  if (currentScreen !== "battle" || !currentHandle) {
    navigateTo("detail", { characterId, fromBattle: false });
    return;
  }
  if (typeof currentHandle.pauseForDetail === "function") {
    currentHandle.pauseForDetail();
  }
  closeDetailOverlay();
  primaryLayer.classList.add("is-hidden");
  overlayLayer.classList.remove("is-hidden");
  hasDetailOverlayHistory = true;
  safeHistoryPush({
    screen: "battle_detail_overlay",
    params: { characterId: typeof characterId === "string" ? characterId : "" },
  });
  detailOverlayHandle = mountDetailScreen(overlayLayer, ctx, {
    characterId,
    fromBattle: true,
    onReturnToBattle: () => {
      const hadOverlayHistory = hasDetailOverlayHistory;
      hasDetailOverlayHistory = false;
      closeDetailOverlay();
      if (currentHandle && typeof currentHandle.resumeFromDetail === "function") {
        currentHandle.resumeFromDetail();
      }
      if (
        hadOverlayHistory &&
        window.history &&
        window.history.state &&
        window.history.state.screen === "battle_detail_overlay"
      ) {
        skipNextPopstate = true;
        try {
          window.history.back();
        } catch (_) {
          skipNextPopstate = false;
        }
      }
    },
  });
  window.scrollTo(0, 0);
}

function navigateTo(screenName, params = {}, options = {}) {
  const seq = ++navigationSeq;
  const historyMode = options.historyMode || "push";
  closeModal();
  hasDetailOverlayHistory = false;
  closeDetailOverlay();

  if (currentHandle && typeof currentHandle.unmount === "function") {
    currentHandle.unmount();
  }
  currentHandle = null;
  primaryLayer.textContent = "";

  const targetScreen =
    screenName === "detail" || screenName === "select" || screenName === "battle"
      ? screenName
      : "home";
  currentScreen = targetScreen;
  currentParams = serializeHistoryParams(targetScreen, params);

  let handle = null;
  if (targetScreen === "detail") {
    handle = mountDetailScreen(primaryLayer, ctx, params);
  } else if (targetScreen === "select") {
    handle = mountSelectScreen(primaryLayer, ctx, params);
  } else if (targetScreen === "battle") {
    handle = mountBattleScreen(primaryLayer, ctx, params);
  } else {
    handle = mountHomeScreen(primaryLayer, ctx, params);
  }

  if (seq !== navigationSeq || currentScreen !== targetScreen || handle?.redirected) {
    return;
  }

  currentHandle = handle;
  const historyPayload = { screen: targetScreen, params: currentParams };
  if (historyMode === "push") {
    safeHistoryPush(historyPayload);
  } else if (historyMode === "replace") {
    safeHistoryReplace(historyPayload);
  }
  window.scrollTo(0, 0);
}

// Handle Android Back button / gesture navigation in standalone PWA (H2)
window.addEventListener("popstate", (event) => {
  if (skipNextPopstate) {
    skipNextPopstate = false;
    return;
  }
  if (detailOverlayHandle) {
    hasDetailOverlayHistory = false;
    closeDetailOverlay();
    if (currentHandle && typeof currentHandle.resumeFromDetail === "function") {
      currentHandle.resumeFromDetail();
    }
    return;
  }
  const nextState = event && event.state && typeof event.state === "object" ? event.state : null;
  const targetScreen = nextState && typeof nextState.screen === "string" ? nextState.screen : "home";
  const targetParams = nextState && typeof nextState.params === "object" ? nextState.params : {};

  if (
    currentScreen === "battle" &&
    currentHandle &&
    typeof currentHandle.isActiveBattle === "function" &&
    currentHandle.isActiveBattle() &&
    typeof currentHandle.confirmRetreat === "function"
  ) {
    // Re-push battle state so cancelling retreat keeps user in battle
    safeHistoryPush({ screen: "battle", params: currentParams });
    currentHandle.confirmRetreat(() => {
      navigateTo(targetScreen === "battle" ? "select" : targetScreen, targetParams, {
        historyMode: "replace",
      });
    });
    return;
  }

  navigateTo(targetScreen === "battle_detail_overlay" ? "home" : targetScreen, targetParams, {
    historyMode: "pop",
  });
});

const ctx = {
  getState: () => appState,
  updateState,
  replaceState,
  clearAllData,
  getRoster: () => roster,
  getCharacterById: (id) => rosterById.get(id) || null,
  reloadRoster,
  getSpriteUrl,
  getSelectedSkin,
  revokeCharSprites,
  revokeAllSprites,
  audioPlayer,
  audioElement: audioEl,
  sfx,
  toggleMute,
  openModal,
  closeModal,
  showToast,
  importZipFiles,
  playCharacters,
  resumeLastPlayback,
  getLastAudioNotice: () => lastAudioNotice,
  getSessionHomeTab: () => sessionHomeTab,
  setSessionHomeTab: (tab) => {
    sessionHomeTab = tab === "all" ? "all" : "favorites";
  },
  getAppInfo: () => ({ version: APP_VERSION, cacheTag: APP_CACHE_TAG }),
  triggerAppUpdate,
  navigateTo,
  openDetailFromBattle,
};

// Cleanup on page exit, preserving state during bfcache hibernation (M1)
window.addEventListener("pagehide", (event) => {
  persistPlaybackResume(true);
  if (event && event.persisted) {
    return;
  }
  closeDetailOverlay();
  if (currentHandle && typeof currentHandle.unmount === "function") {
    currentHandle.unmount();
    currentHandle = null;
  }
  audioPlayer.dispose();
  revokeAllSprites();
});

window.addEventListener("pageshow", (event) => {
  if (event && event.persisted && !currentHandle) {
    navigateTo(currentScreen || "home", currentParams || {}, { historyMode: "replace" });
  }
});

// Service Worker registration
if ("serviceWorker" in navigator) {
  navigator.serviceWorker
    .register("./sw.js")
    .then((reg) => {
      swRegistration = reg;
    })
    .catch(() => {
      // Silent fallback when SW registration is unavailable
    });
}

async function bootstrap() {
  await requestPersistentStorage();
  await reloadRoster();
  syncEnginesFromState();
  navigateTo("home", {}, { historyMode: "replace" });
}

bootstrap().catch((err) => {
  showToast(`アプリ初期化エラー: ${err?.message || String(err)}`, true);
});
