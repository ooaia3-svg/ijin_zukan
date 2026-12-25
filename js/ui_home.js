/**
 * Home Screen UI: Top bar, single-MSE continuous audio player bar,
 * Favorites (default) / All roster tabs, sorting, and Settings modal.
 */

import { validateMyMapsUrl } from "./schema.js";
import {
  exportAppStateJson,
  getStorageEstimate,
  importAppStateJson,
  requestPersistentStorage,
} from "./storage.js";

const MAX_BACKUP_JSON_BYTES = 1024 * 1024;

function createEl(tag, opts = {}, ...children) {
  const node = document.createElement(tag);
  if (opts.className) {
    node.className = opts.className;
  }
  if (opts.text !== undefined) {
    node.textContent = opts.text;
  }
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      if (v !== undefined && v !== null) {
        node.setAttribute(k, String(v));
      }
    }
  }
  if (opts.on) {
    for (const [ev, fn] of Object.entries(opts.on)) {
      node.addEventListener(ev, fn);
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) {
      continue;
    }
    if (typeof child === "string") {
      node.appendChild(document.createTextNode(child));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) {
    return "0:00";
  }
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

function getSortedList(records, sortKey, favoriteOrder) {
  const list = [...records];
  const favIndex = new Map();
  if (Array.isArray(favoriteOrder)) {
    favoriteOrder.forEach((id, idx) => favIndex.set(id, idx));
  }

  if (sortKey === "name") {
    list.sort((a, b) =>
      String(a.json?.names?.reading_ja || a.json?.names?.ja || a.id).localeCompare(
        String(b.json?.names?.reading_ja || b.json?.names?.ja || b.id),
        "ja"
      )
    );
  } else if (sortKey === "imported") {
    list.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
  } else if (sortKey === "fav_order") {
    list.sort((a, b) => {
      const ia = favIndex.has(a.id) ? favIndex.get(a.id) : Infinity;
      const ib = favIndex.has(b.id) ? favIndex.get(b.id) : Infinity;
      if (ia !== ib) {
        return ia - ib;
      }
      return String(a.id).localeCompare(String(b.id));
    });
  } else {
    // Default: sort_year ascending (nulls last), then id
    list.sort((a, b) => {
      const ay = typeof a.json?.sort_year === "number" ? a.json.sort_year : Infinity;
      const by = typeof b.json?.sort_year === "number" ? b.json.sort_year : Infinity;
      if (ay !== by) {
        return ay - by;
      }
      return String(a.id).localeCompare(String(b.id));
    });
  }
  return list;
}

export function mountHomeScreen(container, ctx, params = {}) {
  let activeTab =
    params.tab === "all" || params.tab === "favorites"
      ? params.tab
      : typeof ctx.getSessionHomeTab === "function"
        ? ctx.getSessionHomeTab()
        : "favorites";
  let sortKey = ctx.getState().sort_key || "sort_year";
  let isSeeking = false;
  let unmounted = false;

  const screen = createEl("div", { className: "screen home-screen" });

  // Hidden quick ZIP input for 0-character onboarding CTA
  const quickZipInput = createEl("input", {
    className: "visually-hidden",
    attrs: {
      type: "file",
      accept: ".zip,application/zip",
      multiple: "",
      "aria-label": "キャラZIPファイルを選択",
    },
  });

  // Top Bar
  const muteBtn = createEl("button", {
    className: "btn btn-icon btn-mute",
    attrs: { type: "button", "aria-label": "ミュート切替", title: "ミュート切替" },
    on: {
      click: () => {
        ctx.toggleMute();
        syncMuteUi();
      },
    },
  });

  const gameStartBtn = createEl("button", {
    className: "btn btn-primary btn-game-start",
    text: "⚔️ GAME START",
    attrs: { type: "button" },
    on: {
      click: () => {
        ctx.sfx.unlock();
        ctx.sfx.playSelect();
        ctx.navigateTo("select");
      },
    },
  });

  const settingsBtn = createEl("button", {
    className: "btn btn-icon",
    text: "⚙️",
    attrs: { type: "button", "aria-label": "設定を開く", title: "設定" },
    on: {
      click: () => openSettingsModal(),
    },
  });

  const topBar = createEl(
    "header",
    { className: "top-bar" },
    createEl(
      "div",
      { className: "top-bar-brand" },
      createEl("img", {
        className: "top-bar-logo",
        attrs: { src: "./icons/icon-192.png", alt: "アイコン" },
      }),
      createEl("h1", {
        className: "top-bar-title",
        text: "偉人図鑑",
      })
    ),
    createEl(
      "div",
      { className: "top-bar-actions" },
      gameStartBtn,
      muteBtn,
      settingsBtn
    )
  );

  // Audio Player Bar
  const shortModeBtn = createEl("button", {
    className: "mode-pill",
    text: "サクッと版",
    attrs: { type: "button" },
    on: {
      click: () => switchAudioMode("short"),
    },
  });
  const fullModeBtn = createEl("button", {
    className: "mode-pill",
    text: "じっくり版",
    attrs: { type: "button" },
    on: {
      click: () => switchAudioMode("full"),
    },
  });
  const engineBadge = createEl("span", {
    className: "player-engine-badge",
    text: "待機中",
  });

  const trackTitleEl = createEl("div", {
    className: "player-track-title",
    text: "未再生（ワンポチで連続再生できます）",
  });
  const trackMetaEl = createEl("div", {
    className: "player-track-meta",
    text: "表示中リストを画面オフでも連続再生します",
  });
  const noticeEl = createEl("div", {
    className: "player-notice is-hidden",
  });

  const prevBtn = createEl("button", {
    className: "btn btn-icon",
    text: "⏮",
    attrs: { type: "button", "aria-label": "前のトラック" },
    on: {
      click: () => {
        ctx.audioPlayer.prev().catch((err) => {
          ctx.showToast(`曲戻しエラー: ${err?.message || String(err)}`, true);
        });
      },
    },
  });

  const playMainBtn = createEl("button", {
    className: "btn btn-primary btn-play-main",
    text: "▶ 連続再生",
    attrs: { type: "button" },
    on: {
      click: () => handleMainPlayClick(),
    },
  });

  const nextBtn = createEl("button", {
    className: "btn btn-icon",
    text: "⏭",
    attrs: { type: "button", "aria-label": "次のトラック" },
    on: {
      click: () => {
        ctx.audioPlayer.next().catch((err) => {
          ctx.showToast(`曲送りエラー: ${err?.message || String(err)}`, true);
        });
      },
    },
  });

  const stopBtn = createEl("button", {
    className: "btn btn-icon btn-muted",
    text: "⏹",
    attrs: { type: "button", "aria-label": "停止" },
    on: {
      click: () => {
        ctx.audioPlayer.stop();
        syncAudioUi();
      },
    },
  });

  const curTimeEl = createEl("span", { className: "player-time", text: "0:00" });
  const durTimeEl = createEl("span", { className: "player-time", text: "0:00" });
  const seekSlider = createEl("input", {
    className: "range-slider",
    attrs: {
      type: "range",
      min: "0",
      max: "100",
      step: "0.5",
      value: "0",
      "aria-label": "再生位置",
    },
    on: {
      pointerdown: () => {
        isSeeking = true;
      },
      pointerup: () => {
        isSeeking = false;
      },
      input: () => {
        curTimeEl.textContent = formatTime(Number(seekSlider.value));
      },
      change: () => {
        isSeeking = false;
        const audio = ctx.audioElement;
        if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
          audio.currentTime = Math.min(audio.duration, Math.max(0, Number(seekSlider.value)));
        }
      },
    },
  });

  const rateLabelEl = createEl("span", {
    className: "speed-label",
    text: "速度 1.35x",
  });
  const rateSlider = createEl("input", {
    className: "range-slider",
    attrs: {
      type: "range",
      min: "1.0",
      max: "1.6",
      step: "0.05",
      value: String(ctx.getState().playback_rate),
      "aria-label": "再生速度",
    },
    on: {
      input: () => {
        const val = Math.round(Number(rateSlider.value) * 100) / 100;
        rateLabelEl.textContent = `速度 ${val.toFixed(2)}x`;
        ctx.audioPlayer.setPlaybackRate(val);
      },
      change: () => {
        const val = Math.round(Number(rateSlider.value) * 100) / 100;
        const res = ctx.updateState((st) => ({ ...st, playback_rate: val }));
        if (!res.ok) {
          syncModeUi();
          return;
        }
        ctx.audioPlayer.setPlaybackRate(val);
      },
    },
  });

  const resumeBtn = createEl("button", {
    className: "btn btn-gold btn-resume is-hidden",
    text: "▶ 続きから再生",
    attrs: { type: "button", "aria-label": "前回の続きから再生" },
    on: {
      click: async () => {
        if (typeof ctx.resumeLastPlayback === "function") {
          await ctx.resumeLastPlayback();
          syncAudioUi();
        }
      },
    },
  });

  const sleepSelect = createEl(
    "select",
    {
      className: "sort-select sleep-select",
      attrs: { "aria-label": "スリープタイマー" },
      on: {
        change: () => {
          if (typeof ctx.audioPlayer.setSleepTimer === "function") {
            ctx.audioPlayer.setSleepTimer(sleepSelect.value);
            syncAudioUi();
          }
        },
      },
    },
    createEl("option", { text: "🌙 スリープ: OFF", attrs: { value: "off" } }),
    createEl("option", { text: "🌙 15分後に停止", attrs: { value: "15m" } }),
    createEl("option", { text: "🌙 30分後に停止", attrs: { value: "30m" } }),
    createEl("option", { text: "🌙 この曲で終了", attrs: { value: "track_end" } })
  );

  const sleepStatusBadge = createEl("span", {
    className: "player-engine-badge sleep-badge is-hidden",
    text: "",
  });

  const playerCard = createEl(
    "section",
    { className: "card player-card", attrs: { "aria-label": "音声プレイヤー" } },
    createEl(
      "div",
      { className: "player-top-row" },
      createEl("div", { className: "player-mode-group" }, shortModeBtn, fullModeBtn),
      engineBadge
    ),
    createEl("div", { className: "player-now-playing" }, trackTitleEl, trackMetaEl),
    noticeEl,
    createEl(
      "div",
      { className: "player-controls-row" },
      prevBtn,
      playMainBtn,
      nextBtn,
      stopBtn
    ),
    resumeBtn,
    createEl("div", { className: "player-progress-row" }, curTimeEl, seekSlider, durTimeEl),
    createEl("div", { className: "player-speed-row" }, rateLabelEl, rateSlider),
    createEl("div", { className: "player-sleep-row" }, sleepSelect, sleepStatusBadge)
  );

  // Tabs & Sort Toolbar (Left: All, Right: Favorites [default])
  const allTabBtn = createEl("button", {
    className: "tab-btn",
    text: "すべて",
    attrs: { type: "button" },
    on: {
      click: () => {
        activeTab = "all";
        if (typeof ctx.setSessionHomeTab === "function") {
          ctx.setSessionHomeTab(activeTab);
        }
        renderRoster();
      },
    },
  });

  const favTabBtn = createEl("button", {
    className: "tab-btn",
    text: "★ お気に入り",
    attrs: { type: "button" },
    on: {
      click: () => {
        activeTab = "favorites";
        if (typeof ctx.setSessionHomeTab === "function") {
          ctx.setSessionHomeTab(activeTab);
        }
        renderRoster();
      },
    },
  });

  const sortSelect = createEl(
    "select",
    {
      className: "sort-select",
      attrs: { "aria-label": "並び替え" },
      on: {
        change: () => {
          sortKey = sortSelect.value;
          if (typeof ctx.updateState === "function") {
            ctx.updateState((st) => ({ ...st, sort_key: sortKey }));
          }
          renderRoster();
        },
      },
    },
    createEl("option", { text: "年代順", attrs: { value: "sort_year" } }),
    createEl("option", { text: "名前順", attrs: { value: "name" } }),
    createEl("option", { text: "登録順", attrs: { value: "imported" } }),
    createEl("option", { text: "お気に入り順", attrs: { value: "fav_order" } })
  );
  sortSelect.value = sortKey;

  const toolbar = createEl(
    "section",
    { className: "roster-toolbar" },
    createEl("div", { className: "roster-tabs" }, allTabBtn, favTabBtn),
    sortSelect
  );

  const rosterContainer = createEl("section", {
    className: "roster-section",
    attrs: { "aria-label": "キャラ一覧" },
  });

  const body = createEl(
    "main",
    { className: "screen-body" },
    playerCard,
    toolbar,
    rosterContainer,
    quickZipInput
  );

  screen.append(topBar, body);
  container.appendChild(screen);

  quickZipInput.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (!files.length) {
      return;
    }
    const res = await ctx.importZipFiles(files);
    if (res.failCount > 0) {
      ctx.showToast(
        `取り込み完了: 成功${res.okCount}件 / 失敗${res.failCount}件（設定画面で詳細確認可）`,
        true
      );
    } else {
      ctx.showToast(`${res.okCount}件のキャラZIPを取り込みました`);
    }
    if (res.okCount > 0 && ctx.getState().favorites.length === 0) {
      // Keep favorites tab default unless user taps switch; re-render reflects new count
    }
    renderRoster();
  });

  function getDisplayedRecords() {
    const all = ctx.getRoster();
    const state = ctx.getState();
    const favSet = new Set(state.favorites);
    const filtered =
      activeTab === "favorites" ? all.filter((r) => favSet.has(r.id)) : all;
    return getSortedList(filtered, sortKey, state.favorite_order);
  }

  function syncMuteUi() {
    const muted = ctx.getState().muted;
    muteBtn.textContent = muted ? "🔇" : "🔊";
    muteBtn.classList.toggle("is-muted", muted);
    muteBtn.setAttribute("aria-pressed", String(muted));
  }

  function syncModeUi() {
    const mode = ctx.getState().audio_mode;
    shortModeBtn.classList.toggle("is-active", mode === "short");
    fullModeBtn.classList.toggle("is-active", mode === "full");
    const liveRate =
      typeof ctx.audioPlayer.getPlaybackRate === "function"
        ? ctx.audioPlayer.getPlaybackRate()
        : ctx.getState().playback_rate;
    const rate = Number.isFinite(liveRate) ? liveRate : ctx.getState().playback_rate;
    const clampedSlider = Math.min(1.6, Math.max(1.0, rate));
    rateSlider.value = String(clampedSlider);
    rateLabelEl.textContent = `速度 ${rate.toFixed(2)}x`;
  }

  function switchAudioMode(mode) {
    const prev = ctx.getState().audio_mode;
    if (prev === mode) {
      return;
    }
    const res = ctx.updateState((st) => ({ ...st, audio_mode: mode }));
    syncModeUi();
    if (!res.ok) {
      return;
    }
    // If currently playing, reload current displayed list in the new mode
    const pState = ctx.audioPlayer.getState();
    if (pState.mode !== "idle") {
      const list = getDisplayedRecords();
      const target = list.length > 0 ? list : ctx.getRoster();
      if (target.length > 0) {
        ctx.playCharacters(target, mode).catch((err) => {
          ctx.showToast(`再生切替エラー: ${err?.message || String(err)}`, true);
        });
      }
    }
  }

  async function handleMainPlayClick() {
    const pState = ctx.audioPlayer.getState();
    if (pState.isLoading) {
      return;
    }
    if (pState.mode !== "idle") {
      try {
        await ctx.audioPlayer.togglePlay();
      } catch (err) {
        ctx.showToast(`再生操作エラー: ${err?.message || String(err)}`, true);
      }
      syncAudioUi();
      return;
    }

    const displayed = getDisplayedRecords();
    const sourceList = displayed.length > 0 ? displayed : ctx.getRoster();
    if (sourceList.length === 0) {
      ctx.showToast("先にキャラZIPを取り込んでください", true);
      return;
    }
    const mode = ctx.getState().audio_mode;
    await ctx.playCharacters(sourceList, mode);
    syncAudioUi();
  }

  function syncAudioUi() {
    if (unmounted) {
      return;
    }
    syncModeUi();
    const pState = ctx.audioPlayer.getState();

    if (pState.isLoading) {
      engineBadge.textContent = "準備中...";
      playMainBtn.textContent = "⏳ 読み込み中...";
      playMainBtn.disabled = true;
    } else {
      playMainBtn.disabled = false;
      if (pState.mode === "mse") {
        engineBadge.textContent = "MSE連続";
      } else if (pState.mode === "ram") {
        engineBadge.textContent = "RAM先読み";
      } else {
        engineBadge.textContent = "待機中";
      }

      if (pState.isPlaying) {
        playMainBtn.textContent = "⏸ 一時停止";
      } else if (pState.mode !== "idle") {
        playMainBtn.textContent = "▶ 再開";
      } else {
        playMainBtn.textContent = "▶ 連続再生";
      }
    }

    if (pState.currentTrack) {
      trackTitleEl.textContent = pState.currentTrack.title;
      trackMetaEl.textContent = `${pState.currentIndex + 1} / ${pState.totalTracks} 曲目 ・ ${pState.currentTrack.artist}`;
    } else if (pState.isLoading) {
      trackTitleEl.textContent = "連続音声ストリームを準備しています...";
      trackMetaEl.textContent = "そのままお待ちください";
    } else {
      trackTitleEl.textContent = "未再生（ワンポチで連続再生できます）";
      trackMetaEl.textContent = "表示中のリストを画面オフでも連続再生します";
    }

    prevBtn.disabled = pState.mode === "idle" || pState.currentIndex <= 0;
    nextBtn.disabled =
      pState.mode === "idle" || pState.currentIndex >= pState.totalTracks - 1;
    stopBtn.disabled = pState.mode === "idle" && !pState.isLoading;

    const notice = pState.notice || ctx.getLastAudioNotice();
    if (notice) {
      noticeEl.textContent = notice;
      noticeEl.classList.remove("is-hidden");
    } else {
      noticeEl.textContent = "";
      noticeEl.classList.add("is-hidden");
    }

    // Resume button shown when idle and saved resume targets an installed character
    const resume = ctx.getState().playback_resume;
    const resumeRec =
      resume && resume.character_id
        ? ctx.getCharacterById(resume.character_id)
        : null;
    if (pState.mode === "idle" && !pState.isLoading && resume && resumeRec) {
      const modeLabel = resume.audio_mode === "full" ? "じっくり" : "サクッと";
      const posLabel = formatTime(resume.position_sec || 0);
      resumeBtn.textContent = `▶ 続きから（${resumeRec.json.names.ja}・${modeLabel} ${posLabel}）`;
      resumeBtn.classList.remove("is-hidden");
    } else {
      resumeBtn.classList.add("is-hidden");
    }

    // Sleep timer sync
    const sleep = pState.sleepTimer || { mode: "off", remainingSec: 0 };
    if (sleepSelect.value !== sleep.mode) {
      sleepSelect.value = sleep.mode;
    }
    if (sleep.mode === "15m" || sleep.mode === "30m") {
      sleepStatusBadge.textContent = `残り ${formatTime(sleep.remainingSec)}`;
      sleepStatusBadge.classList.remove("is-hidden");
    } else if (sleep.mode === "track_end") {
      sleepStatusBadge.textContent = "この曲で停止予約";
      sleepStatusBadge.classList.remove("is-hidden");
    } else {
      sleepStatusBadge.textContent = "";
      sleepStatusBadge.classList.add("is-hidden");
    }

    syncProgressUi();
  }

  function syncProgressUi() {
    if (unmounted || isSeeking) {
      return;
    }
    const audio = ctx.audioElement;
    if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) {
      seekSlider.max = "100";
      seekSlider.value = "0";
      curTimeEl.textContent = "0:00";
      durTimeEl.textContent = "0:00";
      return;
    }
    seekSlider.max = String(audio.duration);
    seekSlider.value = String(Math.min(audio.duration, audio.currentTime || 0));
    curTimeEl.textContent = formatTime(audio.currentTime || 0);
    durTimeEl.textContent = formatTime(audio.duration);
    const sleep =
      typeof ctx.audioPlayer.getSleepTimerState === "function"
        ? ctx.audioPlayer.getSleepTimerState()
        : null;
    if (sleep && (sleep.mode === "15m" || sleep.mode === "30m")) {
      sleepStatusBadge.textContent = `残り ${formatTime(sleep.remainingSec)}`;
    }
  }

  function toggleFavorite(charId) {
    ctx.updateState((st) => {
      const favs = new Set(st.favorites);
      let order = [...st.favorite_order];
      if (favs.has(charId)) {
        favs.delete(charId);
        order = order.filter((id) => id !== charId);
      } else {
        favs.add(charId);
        if (!order.includes(charId)) {
          order.push(charId);
        }
      }
      return {
        ...st,
        favorites: Array.from(favs),
        favorite_order: order,
      };
    });
    renderRoster();
  }

  function renderRoster() {
    if (unmounted) {
      return;
    }
    const all = ctx.getRoster();
    const state = ctx.getState();
    const favSet = new Set(state.favorites);
    const favCount = all.filter((r) => favSet.has(r.id)).length;

    allTabBtn.textContent = `すべて (${all.length})`;
    favTabBtn.textContent = `★ お気に入り (${favCount})`;
    allTabBtn.classList.toggle("is-active", activeTab === "all");
    favTabBtn.classList.toggle("is-active", activeTab === "favorites");

    rosterContainer.textContent = "";

    // Empty case 1: 0 characters imported
    if (all.length === 0) {
      const emptyCard = createEl(
        "div",
        { className: "card empty-state" },
        createEl("div", {
          className: "empty-state-title",
          text: "まだ偉人キャラが登録されていません",
        }),
        createEl("p", {
          className: "empty-state-desc",
          text: "Google Drive 等に保存したキャラZIP（複数選択OK）を取り込むと、音声図鑑＆ジャンケンSRPGが端末内完結で楽しめます。",
        }),
        createEl("button", {
          className: "btn btn-primary",
          text: "📦 ZIPを取り込む",
          attrs: { type: "button" },
          on: {
            click: () => quickZipInput.click(),
          },
        })
      );
      rosterContainer.appendChild(emptyCard);
      return;
    }

    const displayed = getDisplayedRecords();

    // Empty case 2: Characters exist, but Favorites tab has 0 items
    if (displayed.length === 0 && activeTab === "favorites") {
      const emptyFavCard = createEl(
        "div",
        { className: "card empty-state" },
        createEl("div", {
          className: "empty-state-title",
          text: "★ お気に入りがまだ0件です",
        }),
        createEl("p", {
          className: "empty-state-desc",
          text: "各キャラの「☆」ボタンでお気に入り登録すると、ここに並んでワンポチ連続再生できます。",
        }),
        createEl("button", {
          className: "btn btn-gold",
          text: `📚 「すべて (${all.length})」を表示する`,
          attrs: { type: "button" },
          on: {
            click: () => {
              activeTab = "all";
              if (typeof ctx.setSessionHomeTab === "function") {
                ctx.setSessionHomeTab(activeTab);
              }
              renderRoster();
            },
          },
        })
      );
      rosterContainer.appendChild(emptyFavCard);
      return;
    }

    const grid = createEl("div", { className: "roster-grid" });

    for (const rec of displayed) {
      const c = rec.json;
      const isFav = favSet.has(rec.id);
      const spriteUrl = ctx.getSpriteUrl(rec);

      const spriteBox = createEl("div", { className: "char-card-sprite-box" });
      if (spriteUrl) {
        spriteBox.appendChild(
          createEl("img", {
            className: "pixel-sprite char-card-sprite",
            attrs: { src: spriteUrl, alt: c.names.ja },
          })
        );
      } else {
        spriteBox.appendChild(
          createEl("div", { className: "sprite-fallback char-card-sprite", text: "NO IMG" })
        );
      }

      const nameRow = createEl(
        "div",
        { className: "char-card-name-row" },
        createEl("span", { className: "char-card-name", text: c.names.ja }),
        c.names.reading_ja
          ? createEl("span", { className: "char-card-reading", text: c.names.reading_ja })
          : null
      );

      const catchyEl = c.catchy_title?.ja
        ? createEl("div", { className: "char-card-catchy", text: c.catchy_title.ja })
        : null;

      const metaParts = [];
      if (c.lifespan?.display_ja) {
        metaParts.push(c.lifespan.display_ja);
      }
      const mp3Count = Object.keys(rec.blobs || {}).filter((k) => k.endsWith(".mp3")).length;
      metaParts.push(`音声${mp3Count}本`);
      const metaEl = createEl("div", {
        className: "char-card-meta",
        text: metaParts.join(" ・ "),
      });

      const mainBtn = createEl(
        "button",
        {
          className: "char-card-main",
          attrs: { type: "button" },
          on: {
            click: () => {
              const rosterIds = displayed.map((item) => item.id);
              ctx.navigateTo("detail", {
                characterId: rec.id,
                fromBattle: false,
                rosterIds,
              });
            },
          },
        },
        spriteBox,
        createEl("div", { className: "char-card-info" }, nameRow, catchyEl, metaEl)
      );

      const favBtn = createEl("button", {
        className: isFav ? "fav-btn is-fav" : "fav-btn",
        text: isFav ? "★" : "☆",
        attrs: {
          type: "button",
          "aria-label": isFav ? `${c.names.ja}をお気に入り解除` : `${c.names.ja}をお気に入り登録`,
          "aria-pressed": String(isFav),
        },
        on: {
          click: () => toggleFavorite(rec.id),
        },
      });

      const playCharBtn = createEl("button", {
        className: "btn btn-icon btn-sky",
        text: "▶",
        attrs: {
          type: "button",
          "aria-label": `${c.names.ja}の音声を再生`,
          title: "このキャラを再生",
        },
        on: {
          click: () => {
            const mode = ctx.getState().audio_mode;
            ctx.playCharacters([rec], mode).catch((err) => {
              ctx.showToast(`再生エラー: ${err?.message || String(err)}`, true);
            });
          },
        },
      });

      const card = createEl(
        "article",
        { className: "char-card" },
        mainBtn,
        createEl("div", { className: "char-card-actions" }, favBtn, playCharBtn)
      );
      grid.appendChild(card);
    }

    rosterContainer.appendChild(grid);
  }

  function openSettingsModal() {
    const zipLogEl = createEl("div", {
      className: "status-log is-hidden",
    });
    const sharedMapsMsgEl = createEl("div", {
      className: "form-msg is-hidden",
    });
    const backupLogEl = createEl("div", {
      className: "status-log is-hidden",
    });
    const storageLogEl = createEl("div", {
      className: "status-log",
      text: "ストレージ情報を取得中...",
    });
    const clearLogEl = createEl("div", {
      className: "status-log is-hidden",
    });

    const sharedMapsInput = createEl("input", {
      className: "text-input",
      attrs: {
        type: "url",
        placeholder: "https://www.google.com/maps/d/...",
        value: ctx.getState().default_mymaps_url || "",
        "aria-label": "共通GoogleマイマップURL",
      },
    });

    const saveSharedMapsBtn = createEl("button", {
      className: "btn btn-sky",
      text: "保存",
      attrs: { type: "button" },
      on: {
        click: () => {
          const raw = sharedMapsInput.value.trim();
          if (!raw) {
            const res = ctx.updateState((st) => ({ ...st, default_mymaps_url: "" }));
            if (!res.ok) {
              sharedMapsMsgEl.textContent = `❌ ${res.error?.message || "共通URLのクリアに失敗しました"}`;
              sharedMapsMsgEl.className = "form-msg is-error";
              return;
            }
            sharedMapsMsgEl.textContent = "共通マイマップURLをクリアしました。";
            sharedMapsMsgEl.className = "form-msg";
            return;
          }
          try {
            const validated = validateMyMapsUrl(raw);
            const res = ctx.updateState((st) => ({
              ...st,
              default_mymaps_url: validated,
            }));
            if (!res.ok) {
              sharedMapsMsgEl.textContent = `❌ ${res.error?.message || "共通URLの保存に失敗しました"}`;
              sharedMapsMsgEl.className = "form-msg is-error";
              return;
            }
            sharedMapsInput.value = validated;
            sharedMapsMsgEl.textContent = "✅ 共通マイマップURLを検証・保存しました。";
            sharedMapsMsgEl.className = "form-msg";
          } catch (err) {
            sharedMapsMsgEl.textContent = `❌ ${err?.message || String(err)}`;
            sharedMapsMsgEl.className = "form-msg is-error";
          }
        },
      },
    });

    const clearSharedMapsBtn = createEl("button", {
      className: "btn btn-muted",
      text: "クリア",
      attrs: { type: "button" },
      on: {
        click: () => {
          const res = ctx.updateState((st) => ({ ...st, default_mymaps_url: "" }));
          if (!res.ok) {
            sharedMapsMsgEl.textContent = `❌ ${res.error?.message || "共通URLの解除に失敗しました"}`;
            sharedMapsMsgEl.className = "form-msg is-error";
            return;
          }
          sharedMapsInput.value = "";
          sharedMapsMsgEl.textContent = "共通マイマップURLを解除しました。";
          sharedMapsMsgEl.className = "form-msg";
        },
      },
    });

    const appInfo =
      typeof ctx.getAppInfo === "function"
        ? ctx.getAppInfo()
        : { version: "v1.1.0", cacheTag: "r6" };
    const appUpdateBtn = createEl("button", {
      className: "btn btn-gold",
      text: "🔄 最新版へ更新",
      attrs: { type: "button" },
      on: {
        click: async () => {
          appUpdateBtn.disabled = true;
          if (typeof ctx.triggerAppUpdate === "function") {
            await ctx.triggerAppUpdate();
          } else {
            window.location.reload();
          }
        },
      },
    });

    const modalZipInput = createEl("input", {
      className: "visually-hidden",
      attrs: {
        type: "file",
        accept: ".zip,application/zip",
        multiple: "",
      },
    });
    modalZipInput.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = "";
      if (!files.length) {
        return;
      }
      zipLogEl.classList.remove("is-hidden");
      zipLogEl.textContent = "ZIPを展開・検証しています...";
      const res = await ctx.importZipFiles(files);
      zipLogEl.textContent = res.logs.join("\n");
      renderRoster();
      refreshStorageInModal();
    });

    const backupFileInput = createEl("input", {
      className: "visually-hidden",
      attrs: {
        type: "file",
        accept: ".json,application/json",
      },
    });
    backupFileInput.addEventListener("change", async (e) => {
      const file = (e.target.files || [])[0];
      e.target.value = "";
      if (!file) {
        return;
      }
      backupLogEl.classList.remove("is-hidden");
      try {
        if (typeof file.size === "number" && file.size > MAX_BACKUP_JSON_BYTES) {
          throw new Error("設定バックアップJSONのファイルサイズが上限（1MB）を超えています");
        }
        const text = await file.text();
        const imported = importAppStateJson(text);
        const res = ctx.replaceState(imported);
        sortKey = res.state.sort_key || "sort_year";
        sortSelect.value = sortKey;
        sharedMapsInput.value = res.state.default_mymaps_url || "";
        syncMuteUi();
        syncAudioUi();
        renderRoster();
        if (!res.ok) {
          backupLogEl.textContent = `❌ 保存エラー: ${res.error?.message || "設定の保存に失敗しました"}`;
          return;
        }
        backupLogEl.textContent = "✅ 設定バックアップJSONを読み込みました。";
      } catch (err) {
        backupLogEl.textContent = `❌ 読み込みエラー: ${err?.message || String(err)}`;
      }
    });

    const persistBtn = createEl("button", {
      className: "btn btn-sky",
      text: "永続ストレージを要求",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const res = await requestPersistentStorage();
          ctx.showToast(
            res.persisted
              ? "永続化ストレージが有効になりました"
              : "ブラウザにより通常キャッシュのまま維持されました"
          );
          refreshStorageInModal();
        },
      },
    });

    // 2-stage clear all data
    const clearStage2Box = createEl("div", {
      className: "danger-confirm-box is-hidden",
    });

    const clearStage1Btn = createEl("button", {
      className: "btn btn-danger",
      text: "🗑️ 端末データを全消去...",
      attrs: { type: "button" },
      on: {
        click: () => {
          clearStage2Box.classList.remove("is-hidden");
          clearStage1Btn.classList.add("is-hidden");
        },
      },
    });

    const confirmClearBtn = createEl("button", {
      className: "btn btn-primary",
      text: "本当に全消去を実行",
      attrs: { type: "button" },
      on: {
        click: async () => {
          confirmClearBtn.disabled = true;
          clearLogEl.classList.add("is-hidden");
          clearLogEl.textContent = "";
          let res;
          try {
            res = await ctx.clearAllData();
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            res = { ok: false, error };
          }
          syncMuteUi();
          syncAudioUi();
          renderRoster();
          if (res && res.ok) {
            ctx.closeModal();
            ctx.showToast("端末内の全データを消去しました");
          } else {
            confirmClearBtn.disabled = false;
            const msg = res?.error?.message || "端末データの消去に失敗しました";
            clearLogEl.textContent = `❌ 全消去エラー: ${msg}`;
            clearLogEl.classList.remove("is-hidden");
            refreshStorageInModal();
            ctx.showToast(`全消去エラー: ${msg}`, true);
          }
        },
      },
    });

    clearStage2Box.append(
      createEl("div", {
        className: "danger-confirm-text",
        text: "確認（第2段階）：取り込んだ全キャラデータ（IndexedDB）およびお気に入り・設定（localStorage）を完全に消去します。よろしいですか？",
      }),
      createEl(
        "div",
        { className: "modal-btn-row" },
        createEl("button", {
          className: "btn btn-muted",
          text: "キャンセル",
          attrs: { type: "button" },
          on: {
            click: () => {
              clearStage2Box.classList.add("is-hidden");
              clearStage1Btn.classList.remove("is-hidden");
            },
          },
        }),
        confirmClearBtn
      )
    );

    const modalCard = createEl(
      "div",
      { className: "modal-card", attrs: { role: "dialog", "aria-modal": "true", "aria-label": "設定" } },
      createEl(
        "div",
        { className: "modal-header" },
        createEl("h2", { className: "modal-title", text: "⚙️ 設定・データ管理" }),
        createEl("button", {
          className: "btn btn-icon",
          text: "✕",
          attrs: { type: "button", "aria-label": "閉じる" },
          on: { click: () => ctx.closeModal() },
        })
      ),
      createEl(
        "div",
        { className: "modal-section" },
        createEl("div", { className: "modal-section-title", text: "1. キャラZIP取り込み（複数選択OK・同ID上書き更新）" }),
        createEl(
          "div",
          { className: "modal-btn-row" },
          createEl("button", {
            className: "btn btn-primary",
            text: "📦 ZIPファイルを選択",
            attrs: { type: "button" },
            on: { click: () => modalZipInput.click() },
          })
        ),
        modalZipInput,
        zipLogEl
      ),
      createEl(
        "div",
        { className: "modal-section" },
        createEl("div", {
          className: "modal-section-title",
          text: "2. 共通 Google マイマップ URL（全キャラ既定）",
        }),
        createEl("div", {
          className: "entry-submeta",
          text: "全キャラのピンを重ねて管理する共通マイマップURLを登録すると、未設定キャラの詳細画面に自動表示されます（キャラ詳細で個別上書きも可）。",
        }),
        createEl(
          "div",
          { className: "mymaps-actions" },
          sharedMapsInput,
          saveSharedMapsBtn,
          clearSharedMapsBtn
        ),
        sharedMapsMsgEl
      ),
      createEl(
        "div",
        { className: "modal-section" },
        createEl("div", { className: "modal-section-title", text: "3. 設定バックアップ（お気に入り・配置・マイマップURL）" }),
        createEl(
          "div",
          { className: "modal-btn-row" },
          createEl("button", {
            className: "btn btn-gold",
            text: "📤 設定をJSON書き出し",
            attrs: { type: "button" },
            on: {
              click: () => {
                const jsonStr = exportAppStateJson(ctx.getState());
                const blob = new Blob([jsonStr], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = createEl("a", {
                  attrs: { href: url, download: "yoshitsune_zukan_backup.json" },
                });
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                backupLogEl.classList.remove("is-hidden");
                backupLogEl.textContent = "✅ 設定バックアップJSONを書き出しました。";
              },
            },
          }),
          createEl("button", {
            className: "btn btn-sky",
            text: "📥 設定JSONを読み込み",
            attrs: { type: "button" },
            on: { click: () => backupFileInput.click() },
          })
        ),
        backupFileInput,
        backupLogEl
      ),
      createEl(
        "div",
        { className: "modal-section" },
        createEl("div", { className: "modal-section-title", text: "4. 端末ストレージ状態" }),
        storageLogEl,
        createEl("div", { className: "modal-btn-row" }, persistBtn)
      ),
      createEl(
        "div",
        { className: "modal-section" },
        createEl("div", { className: "modal-section-title", text: "5. アプリ情報・更新" }),
        createEl(
          "div",
          { className: "app-version-row" },
          createEl("span", {
            className: "app-version-label",
            text: `偉人図鑑 ${appInfo.version} (cache: ${appInfo.cacheTag})`,
          }),
          appUpdateBtn
        )
      ),
      createEl(
        "div",
        { className: "modal-section" },
        createEl("div", { className: "modal-section-title", text: "6. 端末データ全消去（2段階確認）" }),
        clearStage1Btn,
        clearStage2Box,
        clearLogEl
      )
    );

    async function refreshStorageInModal() {
      const est = await getStorageEstimate();
      const mseSupported =
        typeof globalThis.MediaSource !== "undefined" &&
        typeof globalThis.MediaSource.isTypeSupported === "function" &&
        globalThis.MediaSource.isTypeSupported("audio/mpeg");
      const lines = [
        `登録キャラ数: ${ctx.getRoster().length} 体`,
        `永続ストレージ: ${est.persisted ? "有効（消えにくい）" : "通常キャッシュ"}`,
        est.supported
          ? `使用容量: ${est.usageMB.toFixed(2)} MB / 上限目安 ${est.quotaMB.toFixed(0)} MB`
          : "使用容量: 取得未対応ブラウザ",
        `MSE(audio/mpeg)連続再生: ${mseSupported ? "対応" : "非対応（RAM先読みフォールバック）"}`,
      ];
      storageLogEl.textContent = lines.join("\n");
    }

    ctx.openModal(modalCard);
    refreshStorageInModal();
  }

  const onTimeUpdate = () => syncProgressUi();
  const onDurationChange = () => syncProgressUi();
  if (ctx.audioElement) {
    ctx.audioElement.addEventListener("timeupdate", onTimeUpdate);
    ctx.audioElement.addEventListener("durationchange", onDurationChange);
    ctx.audioElement.addEventListener("loadedmetadata", onDurationChange);
  }

  syncMuteUi();
  syncAudioUi();
  renderRoster();

  return {
    onAudioUpdate: () => syncAudioUi(),
    onMuteChange: () => syncMuteUi(),
    unmount: () => {
      unmounted = true;
      if (ctx.audioElement) {
        ctx.audioElement.removeEventListener("timeupdate", onTimeUpdate);
        ctx.audioElement.removeEventListener("durationchange", onDurationChange);
        ctx.audioElement.removeEventListener("loadedmetadata", onDurationChange);
      }
      screen.remove();
    },
  };
}
