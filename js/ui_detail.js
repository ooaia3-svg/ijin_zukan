/**
 * Character Detail Screen UI (vertical, all 9 sections v1.1):
 * - 128px swipe + arrow skin switcher with gear notes & selection persistence
 * - Era tabs (for multi-era characters) & lightweight category filter
 * - Strict Google My Maps URL validation & safe external link
 * - Return-to-battle support when opened via battle HUD [詳細]
 */

import {
  CATEGORY_LABELS,
  createSafeDict,
  isValidMyMapsUrl,
  normalizeCategory,
  validateMyMapsUrl,
} from "./schema.js";

const UNIT_TYPE_LABELS = Object.freeze({
  human: "人（全手）",
  horse: "馬（チョキのみ）",
  dog_cat: "犬猫（グー・パー）",
});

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

function createCategoryBadge(cat) {
  const norm = normalizeCategory(cat);
  const label = CATEGORY_LABELS[norm] || "諸説";
  return createEl("span", {
    className: `badge badge-${norm}`,
    text: label,
  });
}

function createSourceBadge(sourceTag) {
  if (!sourceTag || !sourceTag.trim()) {
    return null;
  }
  return createEl("span", {
    className: "badge badge-source",
    text: sourceTag.trim(),
  });
}

export function mountDetailScreen(container, ctx, params = {}) {
  const charId = params.characterId;
  const fromBattle = Boolean(params.fromBattle);
  const onReturnToBattle =
    typeof params.onReturnToBattle === "function" ? params.onReturnToBattle : null;
  const rawRosterIds = Array.isArray(params.rosterIds)
    ? params.rosterIds.filter((id) => typeof id === "string" && Boolean(ctx.getCharacterById(id)))
    : [];
  const navIds =
    !fromBattle && rawRosterIds.includes(charId)
      ? rawRosterIds
      : !fromBattle
        ? ctx.getRoster().map((r) => r.id)
        : [];
  const currentNavIdx = navIds.indexOf(charId);

  const rec = ctx.getCharacterById(charId);
  const screen = createEl("div", { className: "screen detail-screen" });

  if (!rec) {
    const backBtn = createEl("button", {
      className: "btn btn-sky",
      text: fromBattle ? "← バトルへ戻る" : "← 図鑑へ戻る",
      attrs: { type: "button" },
      on: {
        click: () => {
          if (fromBattle && onReturnToBattle) {
            onReturnToBattle();
          } else {
            ctx.navigateTo("home");
          }
        },
      },
    });
    screen.append(
      createEl(
        "header",
        { className: "top-bar" },
        backBtn,
        createEl("h1", { className: "top-bar-title", text: "キャラ未登録" })
      ),
      createEl(
        "main",
        { className: "screen-body" },
        createEl(
          "div",
          { className: "card empty-state" },
          createEl("div", {
            className: "empty-state-title",
            text: "指定されたキャラデータが見つかりませんでした",
          }),
          backBtn.cloneNode(true)
        )
      )
    );
    const clonedBtn = screen.querySelector(".empty-state .btn");
    if (clonedBtn) {
      clonedBtn.addEventListener("click", () => {
        if (fromBattle && onReturnToBattle) {
          onReturnToBattle();
        } else {
          ctx.navigateTo("home");
        }
      });
    }
    container.appendChild(screen);
    return {
      unmount: () => screen.remove(),
    };
  }

  const c = rec.json;
  const skins = Array.isArray(c.skins) ? c.skins : [];
  const eraTabs = Array.isArray(c.era_tabs) ? c.era_tabs : [];

  // Determine initial skin index from saved selected_skins
  const savedSkinId = ctx.getState().selected_skins[rec.id];
  let skinIndex = Math.max(
    0,
    skins.findIndex((s) => s.id === savedSkinId)
  );

  // Determine initial era tab
  const firstActiveTab = eraTabs.find((t) => t.status === "active");
  let activeEra = eraTabs.length > 0 && firstActiveTab ? firstActiveTab.key : "all";
  let activeCategory = "all"; // "all" | "fact" | "theory" | "fiction"

  // Top Bar
  const backBtn = createEl("button", {
    className: "btn btn-sky",
    text: fromBattle ? "← バトルへ戻る" : "← 戻る",
    attrs: { type: "button" },
    on: {
      click: () => {
        if (fromBattle && onReturnToBattle) {
          onReturnToBattle();
        } else {
          ctx.navigateTo("home");
        }
      },
    },
  });

  const favBtn = createEl("button", {
    className: "fav-btn",
    attrs: { type: "button", "aria-label": "お気に入り切替" },
    on: {
      click: () => {
        ctx.updateState((st) => {
          const favs = new Set(st.favorites);
          let order = [...st.favorite_order];
          if (favs.has(rec.id)) {
            favs.delete(rec.id);
            order = order.filter((id) => id !== rec.id);
          } else {
            favs.add(rec.id);
            if (!order.includes(rec.id)) {
              order.push(rec.id);
            }
          }
          return { ...st, favorites: Array.from(favs), favorite_order: order };
        });
        syncFavUi();
      },
    },
  });

  const muteBtn = createEl("button", {
    className: "btn btn-icon btn-mute",
    attrs: { type: "button", "aria-label": "ミュート切替" },
    on: {
      click: () => {
        ctx.toggleMute();
        syncMuteUi();
      },
    },
  });

  const topBar = createEl(
    "header",
    { className: "top-bar" },
    backBtn,
    createEl("h1", { className: "top-bar-title", text: c.names.ja }),
    createEl("div", { className: "top-bar-actions" }, favBtn, muteBtn)
  );

  // Hero & 128px Skin Switcher
  const skinViewport = createEl("div", {
    className: "skin-viewport",
    attrs: { "aria-label": "キャラ絵プレビュー（左右スワイプで切替）" },
  });
  const skinLabelEl = createEl("div", { className: "skin-label" });
  const skinGearNoteEl = createEl("div", { className: "skin-gear-note" });
  const mountedBadgeEl = createEl("div", {
    className: "mounted-badge is-hidden",
    text: "🐎 騎乗スキン（バトル開始時：ライフ2・移動3）",
  });

  const prevSkinBtn = createEl("button", {
    className: "btn btn-icon",
    text: "◀",
    attrs: { type: "button", "aria-label": "前のキャラ絵" },
    on: { click: () => stepSkin(-1) },
  });

  const nextSkinBtn = createEl("button", {
    className: "btn btn-icon",
    text: "▶",
    attrs: { type: "button", "aria-label": "次のキャラ絵" },
    on: { click: () => stepSkin(1) },
  });

  // Swipe support on skin viewport
  let swipeStartX = null;
  skinViewport.addEventListener("pointerdown", (e) => {
    swipeStartX = e.clientX;
  });
  skinViewport.addEventListener("pointerup", (e) => {
    if (swipeStartX === null) {
      return;
    }
    const dx = e.clientX - swipeStartX;
    swipeStartX = null;
    if (Math.abs(dx) >= 36 && skins.length > 1) {
      stepSkin(dx < 0 ? 1 : -1);
    }
  });
  skinViewport.addEventListener("pointercancel", () => {
    swipeStartX = null;
  });

  function stepSkin(delta) {
    if (skins.length <= 1) {
      return;
    }
    const prevIndex = skinIndex;
    skinIndex = (skinIndex + delta + skins.length) % skins.length;
    const nextSkin = skins[skinIndex];
    if (nextSkin) {
      const res = ctx.updateState((st) => {
        const nextSkins = createSafeDict(st.selected_skins);
        nextSkins[rec.id] = nextSkin.id;
        return { ...st, selected_skins: nextSkins };
      });
      if (!res.ok) {
        skinIndex = prevIndex;
      }
    }
    renderSkin();
  }

  function renderSkin() {
    skinViewport.textContent = "";
    const curSkin = skins[skinIndex] || null;
    const url = curSkin ? ctx.getSpriteUrl(rec, curSkin.id) : ctx.getSpriteUrl(rec);
    if (url) {
      skinViewport.appendChild(
        createEl("img", {
          className: "pixel-sprite detail-sprite",
          attrs: { src: url, alt: `${c.names.ja} ${curSkin?.label_ja || ""}` },
        })
      );
    } else {
      skinViewport.appendChild(
        createEl("div", { className: "sprite-fallback detail-sprite", text: "画像なし" })
      );
    }

    prevSkinBtn.disabled = skins.length <= 1;
    nextSkinBtn.disabled = skins.length <= 1;

    if (curSkin) {
      skinLabelEl.textContent = `キャラ絵 (${skinIndex + 1}/${skins.length}): ${curSkin.label_ja}`;
      skinGearNoteEl.textContent = curSkin.gear_note_ja || "";
      mountedBadgeEl.classList.toggle("is-hidden", !curSkin.is_mounted);
    } else {
      skinLabelEl.textContent = "キャラ絵未登録";
      skinGearNoteEl.textContent = "";
      mountedBadgeEl.classList.add("is-hidden");
    }
  }

  const nameBlock = createEl(
    "div",
    { className: "detail-name-block" },
    createEl("h2", { className: "detail-name", text: c.names.ja }),
    c.names.reading_ja
      ? createEl("div", { className: "detail-reading", text: c.names.reading_ja })
      : null,
    c.catchy_title?.ja
      ? createEl("div", { className: "detail-catchy", text: c.catchy_title.ja })
      : null,
    c.lifespan?.display_ja
      ? createEl("div", {
          className: "detail-lifespan",
          text: c.lifespan.note_ja
            ? `${c.lifespan.display_ja}（${c.lifespan.note_ja}）`
            : c.lifespan.display_ja,
        })
      : null,
    c.names.aliases_ja && c.names.aliases_ja.length > 0
      ? createEl("div", {
          className: "detail-aliases",
          text: `別名・幼名: ${c.names.aliases_ja.join(" / ")}`,
        })
      : null
  );

  const statPills = createEl(
    "div",
    { className: "detail-stat-pills" },
    createEl("span", {
      className: "stat-pill",
      text: `種別: ${UNIT_TYPE_LABELS[c.battle.unit_type] || c.battle.unit_type}`,
    }),
    createEl("span", {
      className: "stat-pill",
      text: `ライフ: ${c.battle.life}`,
    }),
    createEl("span", {
      className: "stat-pill",
      text: `移動力: ${c.battle.move}`,
    })
  );

  const audioRow = createEl(
    "div",
    { className: "detail-audio-row" },
    createEl("button", {
      className: "btn btn-sky",
      text: "▶ サクッと聴く",
      attrs: { type: "button" },
      on: {
        click: () => {
          ctx.playCharacters([rec], "short").catch((err) => {
            ctx.showToast(`再生エラー: ${err?.message || String(err)}`, true);
          });
        },
      },
    }),
    createEl("button", {
      className: "btn btn-gold",
      text: "▶ じっくり聴く",
      attrs: { type: "button" },
      on: {
        click: () => {
          ctx.playCharacters([rec], "full").catch((err) => {
            ctx.showToast(`再生エラー: ${err?.message || String(err)}`, true);
          });
        },
      },
    })
  );

  const heroCard = createEl(
    "section",
    { className: "card detail-hero" },
    createEl("div", { className: "skin-stage" }, prevSkinBtn, skinViewport, nextSkinBtn),
    createEl(
      "div",
      { className: "skin-caption" },
      skinLabelEl,
      skinGearNoteEl,
      mountedBadgeEl
    ),
    nameBlock,
    statPills,
    audioRow,
    c.summary_short?.ja
      ? createEl("p", { className: "detail-summary", text: c.summary_short.ja })
      : null
  );

  // Character prev/next navigation (buttons + horizontal swipe outside skin stage & screen edges)
  function stepCharacter(delta) {
    if (fromBattle || navIds.length <= 1 || currentNavIdx < 0) {
      return;
    }
    const nextIdx = (currentNavIdx + delta + navIds.length) % navIds.length;
    const nextId = navIds[nextIdx];
    if (nextId && nextId !== rec.id) {
      ctx.navigateTo(
        "detail",
        { characterId: nextId, fromBattle: false, rosterIds: navIds },
        { historyMode: "replace" }
      );
    }
  }

  let charNavBar = null;
  if (!fromBattle && navIds.length > 1 && currentNavIdx >= 0) {
    const prevRec = ctx.getCharacterById(
      navIds[(currentNavIdx - 1 + navIds.length) % navIds.length]
    );
    const nextRec = ctx.getCharacterById(navIds[(currentNavIdx + 1) % navIds.length]);
    charNavBar = createEl(
      "nav",
      { className: "detail-char-nav", attrs: { "aria-label": "前後キャラ切替" } },
      createEl("button", {
        className: "btn btn-muted detail-char-nav-btn",
        text: `◀ ${prevRec?.json?.names?.ja || "前へ"}`,
        attrs: { type: "button", "aria-label": "前の偉人へ" },
        on: { click: () => stepCharacter(-1) },
      }),
      createEl("span", {
        className: "detail-char-nav-pos",
        text: `${currentNavIdx + 1} / ${navIds.length}`,
      }),
      createEl("button", {
        className: "btn btn-muted detail-char-nav-btn",
        text: `${nextRec?.json?.names?.ja || "次へ"} ▶`,
        attrs: { type: "button", "aria-label": "次の偉人へ" },
        on: { click: () => stepCharacter(1) },
      })
    );

    let charSwipeStartX = null;
    let charSwipeStartY = null;
    const SWIPE_EXCLUDE_SELECTOR =
      ".skin-stage, .skin-viewport, .era-tabs-bar, .category-filter-bar, input, textarea, select, button, a";

    function beginCharSwipe(clientX, clientY, target) {
      const vw = window.innerWidth || 0;
      // Ignore screen edges (Android edge-back gesture), skin swipe zone, horizontal tab bars, and controls
      if (
        clientX < 32 ||
        (vw > 0 && clientX > vw - 32) ||
        (target && typeof target.closest === "function" && target.closest(SWIPE_EXCLUDE_SELECTOR))
      ) {
        charSwipeStartX = null;
        charSwipeStartY = null;
        return;
      }
      charSwipeStartX = clientX;
      charSwipeStartY = clientY;
    }

    function finishCharSwipe(clientX, clientY) {
      if (charSwipeStartX === null || charSwipeStartY === null) {
        return;
      }
      const dx = clientX - charSwipeStartX;
      const dy = clientY - charSwipeStartY;
      charSwipeStartX = null;
      charSwipeStartY = null;
      if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        stepCharacter(dx < 0 ? 1 : -1);
      }
    }

    // Touch events avoid Android Chrome pointercancel during vertical scroll drift
    screen.addEventListener(
      "touchstart",
      (e) => {
        if (!e.touches || e.touches.length !== 1) {
          charSwipeStartX = null;
          charSwipeStartY = null;
          return;
        }
        const t = e.touches[0];
        beginCharSwipe(t.clientX, t.clientY, e.target);
      },
      { passive: true }
    );
    screen.addEventListener(
      "touchend",
      (e) => {
        if (!e.changedTouches || e.changedTouches.length !== 1) {
          return;
        }
        const t = e.changedTouches[0];
        finishCharSwipe(t.clientX, t.clientY);
      },
      { passive: true }
    );
    screen.addEventListener(
      "touchcancel",
      () => {
        charSwipeStartX = null;
        charSwipeStartY = null;
      },
      { passive: true }
    );

    // Non-touch pointer fallback (mouse / stylus)
    screen.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch") {
        return;
      }
      beginCharSwipe(e.clientX, e.clientY, e.target);
    });
    screen.addEventListener("pointerup", (e) => {
      if (e.pointerType === "touch") {
        return;
      }
      finishCharSwipe(e.clientX, e.clientY);
    });
    screen.addEventListener("pointercancel", (e) => {
      if (e.pointerType === "touch") {
        return;
      }
      charSwipeStartX = null;
      charSwipeStartY = null;
    });
  }

  // My Maps card placed right above Era / Category filters for instant access
  const myMapsSection = createEl(
    "section",
    { className: "card detail-mymaps-card", attrs: { "aria-label": "Googleマイマップ" } },
    buildMyMapsWidget()
  );

  // Era Tabs Bar (if multi-era)
  const eraTabsBar = createEl("div", {
    className: eraTabs.length > 0 ? "era-tabs-bar" : "era-tabs-bar is-hidden",
    attrs: { role: "tablist", "aria-label": "年代タブ" },
  });

  // Category Filter Bar
  const categoryBar = createEl("div", {
    className: "category-filter-bar",
    attrs: { role: "group", "aria-label": "区分フィルタ" },
  });

  const sectionsHost = createEl("div", { className: "detail-sections-host" });

  const body = createEl(
    "main",
    { className: "screen-body" },
    charNavBar,
    heroCard,
    myMapsSection,
    eraTabsBar,
    categoryBar,
    sectionsHost
  );

  screen.append(topBar, body);
  container.appendChild(screen);

  function syncFavUi() {
    const isFav = ctx.getState().favorites.includes(rec.id);
    favBtn.textContent = isFav ? "★" : "☆";
    favBtn.classList.toggle("is-fav", isFav);
    favBtn.setAttribute("aria-pressed", String(isFav));
  }

  function syncMuteUi() {
    const muted = ctx.getState().muted;
    muteBtn.textContent = muted ? "🔇" : "🔊";
    muteBtn.classList.toggle("is-muted", muted);
    muteBtn.setAttribute("aria-pressed", String(muted));
  }

  function renderFilterBars() {
    if (eraTabs.length > 0) {
      eraTabsBar.textContent = "";
      const allBtn = createEl("button", {
        className: activeEra === "all" ? "filter-chip is-active" : "filter-chip",
        text: "全年代",
        attrs: { type: "button", role: "tab", "aria-selected": String(activeEra === "all") },
        on: {
          click: () => {
            activeEra = "all";
            renderFilterBars();
            renderSections();
          },
        },
      });
      eraTabsBar.appendChild(allBtn);

      for (const tab of eraTabs) {
        const isActive = activeEra === tab.key;
        const label =
          tab.status !== "active" ? `${tab.label_ja}（準備中）` : tab.label_ja;
        eraTabsBar.appendChild(
          createEl("button", {
            className: isActive ? "filter-chip is-active" : "filter-chip",
            text: label,
            attrs: { type: "button", role: "tab", "aria-selected": String(isActive) },
            on: {
              click: () => {
                activeEra = tab.key;
                // Auto-jump skin if a skin matches this era_key
                const matchSkinIdx = skins.findIndex((s) => s.era_key === tab.key);
                if (matchSkinIdx >= 0) {
                  skinIndex = matchSkinIdx;
                  renderSkin();
                }
                renderFilterBars();
                renderSections();
              },
            },
          })
        );
      }
    }

    categoryBar.textContent = "";
    const cats = [
      { key: "all", label: "全部", cls: "" },
      { key: "fact", label: "史実", cls: "chip-fact" },
      { key: "theory", label: "諸説", cls: "chip-theory" },
      { key: "fiction", label: "創作", cls: "chip-fiction" },
    ];
    for (const item of cats) {
      const active = activeCategory === item.key;
      categoryBar.appendChild(
        createEl("button", {
          className: `filter-chip ${item.cls}${active ? " is-active" : ""}`.trim(),
          text: item.label,
          attrs: { type: "button", "aria-pressed": String(active) },
          on: {
            click: () => {
              activeCategory = item.key;
              renderFilterBars();
              renderSections();
            },
          },
        })
      );
    }
  }

  function filterItems(list) {
    if (!Array.isArray(list)) {
      return [];
    }
    return list.filter((item) => {
      if (activeEra !== "all" && item.era_key && item.era_key !== activeEra) {
        return false;
      }
      if (activeCategory !== "all" && normalizeCategory(item.category) !== activeCategory) {
        return false;
      }
      return true;
    });
  }

  function buildSectionCard(title, items, renderItem, extraTopNode = null) {
    const card = createEl(
      "section",
      { className: "card detail-section" },
      createEl(
        "h3",
        { className: "section-heading" },
        createEl("span", { text: title }),
        createEl("span", { className: "section-count", text: `${items.length}件` })
      )
    );
    if (extraTopNode) {
      card.appendChild(extraTopNode);
    }
    if (items.length === 0) {
      card.appendChild(
        createEl("div", {
          className: "entry-submeta",
          text: "該当する項目がありません（年代・区分フィルタを変更すると表示される場合があります）。",
        })
      );
      return card;
    }
    const listEl = createEl("div", { className: "entry-list" });
    for (const item of items) {
      listEl.appendChild(renderItem(item));
    }
    card.appendChild(listEl);
    return card;
  }

  function buildMyMapsWidget() {
    const savedOverride = ctx.getState().mymaps_urls[rec.id] || "";
    const ownUrl = savedOverride || c.mymaps_url || "";
    const safeOwnUrl = ownUrl && isValidMyMapsUrl(ownUrl) ? ownUrl : "";

    const linkHolder = createEl("div", { className: "mymaps-actions" });
    const msgEl = createEl("div", { className: "form-msg is-hidden" });

    function refreshLink() {
      linkHolder.textContent = "";
      const state = ctx.getState();
      const curOverride = state.mymaps_urls[rec.id] || "";
      const curCharUrl = c.mymaps_url || "";
      const sharedDefault = state.default_mymaps_url || "";
      const curUrl = curOverride || curCharUrl || sharedDefault;
      const usingShared = !curOverride && !curCharUrl && Boolean(sharedDefault);

      if (curUrl && isValidMyMapsUrl(curUrl)) {
        const validHref = validateMyMapsUrl(curUrl);
        linkHolder.appendChild(
          createEl("a", {
            className: "btn btn-primary",
            text: usingShared ? "🗺️ 共通マイマップを開く" : "🗺️ Googleマイマップを開く",
            attrs: {
              href: validHref,
              target: "_blank",
              rel: "noopener noreferrer",
            },
          })
        );
        if (usingShared) {
          linkHolder.appendChild(
            createEl("span", {
              className: "entry-submeta",
              text: "設定の共通マイマップを使用中（下の欄でキャラ個別上書き可）",
            })
          );
        }
      } else {
        linkHolder.appendChild(
          createEl("span", {
            className: "entry-submeta",
            text: "マイマップURL未登録（設定の「共通マイマップURL」または下の個別欄で登録できます）",
          })
        );
      }
    }

    const urlInput = createEl("input", {
      className: "text-input",
      attrs: {
        type: "url",
        placeholder: "https://www.google.com/maps/d/...",
        value: safeOwnUrl,
        "aria-label": "GoogleマイマップURL",
      },
    });

    const saveUrlBtn = createEl("button", {
      className: "btn btn-sky",
      text: "URL保存",
      attrs: { type: "button" },
      on: {
        click: () => {
          const raw = urlInput.value.trim();
          if (!raw) {
            const res = ctx.updateState((st) => {
              const next = createSafeDict(st.mymaps_urls);
              delete next[rec.id];
              return { ...st, mymaps_urls: next };
            });
            if (!res.ok) {
              msgEl.textContent = `❌ ${res.error?.message || "登録URLのクリアに失敗しました"}`;
              msgEl.className = "form-msg is-error";
              return;
            }
            msgEl.textContent = "登録URLをクリアしました。";
            msgEl.className = "form-msg";
            refreshLink();
            return;
          }
          try {
            const validated = validateMyMapsUrl(raw);
            const res = ctx.updateState((st) => {
              const next = createSafeDict(st.mymaps_urls);
              next[rec.id] = validated;
              return { ...st, mymaps_urls: next };
            });
            if (!res.ok) {
              msgEl.textContent = `❌ ${res.error?.message || "マイマップURLの保存に失敗しました"}`;
              msgEl.className = "form-msg is-error";
              return;
            }
            urlInput.value = validated;
            msgEl.textContent = "✅ マイマップURLを検証・保存しました。";
            msgEl.className = "form-msg";
            refreshLink();
          } catch (err) {
            msgEl.textContent = `❌ ${err?.message || String(err)}`;
            msgEl.className = "form-msg is-error";
          }
        },
      },
    });

    const clearUrlBtn = createEl("button", {
      className: "btn btn-muted",
      text: "クリア",
      attrs: { type: "button" },
      on: {
        click: () => {
          const res = ctx.updateState((st) => {
            const next = createSafeDict(st.mymaps_urls);
            delete next[rec.id];
            return { ...st, mymaps_urls: next };
          });
          if (!res.ok) {
            msgEl.textContent = `❌ ${res.error?.message || "端末保存URLの解除に失敗しました"}`;
            msgEl.className = "form-msg is-error";
            return;
          }
          urlInput.value = "";
          msgEl.textContent = "端末保存URLを解除しました。";
          msgEl.className = "form-msg";
          refreshLink();
        },
      },
    });

    refreshLink();

    return createEl(
      "div",
      { className: "mymaps-box" },
      linkHolder,
      createEl("div", { className: "mymaps-actions" }, urlInput, saveUrlBtn, clearUrlBtn),
      msgEl
    );
  }

  function renderSections() {
    sectionsHost.textContent = "";
    const s = c.sections || {};

    // 1. Profile
    sectionsHost.appendChild(
      buildSectionCard("1. 基本プロフィール", filterItems(s["1_profile"]), (item) =>
        createEl(
          "article",
          { className: "entry-item" },
          createEl(
            "div",
            { className: "entry-header" },
            createCategoryBadge(item.category),
            createSourceBadge(item.source_tag),
            createEl("span", { className: "entry-title", text: item.title_ja })
          ),
          createEl("p", { className: "entry-body", text: item.body_ja })
        )
      )
    );

    // 2. Timeline
    sectionsHost.appendChild(
      buildSectionCard("2. 主な戦い・事件・略歴", filterItems(s["2_timeline"]), (item) =>
        createEl(
          "article",
          { className: "entry-item" },
          createEl(
            "div",
            { className: "entry-header" },
            createEl("span", { className: "entry-title", text: item.year_ja }),
            createCategoryBadge(item.category),
            createSourceBadge(item.source_tag)
          ),
          createEl("p", { className: "entry-body", text: item.body_ja })
        )
      )
    );

    // 3. Anecdotes
    sectionsHost.appendChild(
      buildSectionCard("3. 小話・逸話", filterItems(s["3_anecdotes"]), (item) =>
        createEl(
          "article",
          { className: "entry-item" },
          createEl(
            "div",
            { className: "entry-header" },
            createCategoryBadge(item.category),
            createSourceBadge(item.source_tag),
            createEl("span", { className: "entry-title", text: item.title_ja })
          ),
          createEl("p", { className: "entry-body", text: item.body_ja })
        )
      )
    );

    // 4. Gear & Visuals
    sectionsHost.appendChild(
      buildSectionCard("4. 武具・服装・持ち物", filterItems(s["4_gear_visuals"]), (item) =>
        createEl(
          "article",
          { className: "entry-item" },
          createEl(
            "div",
            { className: "entry-header" },
            createCategoryBadge(item.category),
            createSourceBadge(item.source_tag),
            createEl("span", { className: "entry-title", text: item.item_ja })
          ),
          createEl("p", { className: "entry-body", text: item.body_ja })
        )
      )
    );

    // 5. Companions & Relations
    sectionsHost.appendChild(
      buildSectionCard(
        "5. 愛馬・愛犬・関連人物",
        filterItems(s["5_companions_relations"]),
        (item) =>
          createEl(
            "article",
            { className: "entry-item" },
            createEl(
              "div",
              { className: "entry-header" },
              createCategoryBadge(item.category),
              createSourceBadge(item.source_tag),
              createEl("span", { className: "entry-title", text: item.name_ja }),
              item.candidate_for_character
                ? createEl("span", {
                    className: "badge badge-candidate",
                    text: "独立キャラ候補",
                  })
                : null
            ),
            createEl("p", { className: "entry-body", text: item.relation_ja })
          )
      )
    );

    // 6. Songs & Poems
    sectionsHost.appendChild(
      buildSectionCard("6. ゆかりの歌・句", filterItems(s["6_songs_poems"]), (item) =>
        createEl(
          "article",
          { className: "entry-item" },
          createEl(
            "div",
            { className: "entry-header" },
            createCategoryBadge(item.category),
            createSourceBadge(item.source_tag),
            createEl("span", { className: "entry-title", text: item.title_ja })
          ),
          createEl("p", { className: "entry-body", text: item.body_ja })
        )
      )
    );

    // 7. Traditional Arts
    sectionsHost.appendChild(
      buildSectionCard("7. 伝統芸能", filterItems(s["7_traditional_arts"]), (item) =>
        createEl(
          "article",
          { className: "entry-item" },
          createEl(
            "div",
            { className: "entry-header" },
            createEl("span", { className: "badge badge-genre", text: item.genre_ja }),
            createCategoryBadge(item.category),
            createSourceBadge(item.source_tag),
            createEl("span", { className: "entry-title", text: item.title_ja })
          ),
          createEl("p", { className: "entry-body", text: item.body_ja })
        )
      )
    );

    // 8. Places
    sectionsHost.appendChild(
      buildSectionCard(
        "8. ゆかりの地",
        filterItems(s["8_places"]),
        (item) =>
          createEl(
            "article",
            { className: "entry-item" },
            createEl(
              "div",
              { className: "entry-header" },
              createEl("span", {
                className: "entry-title",
                text: `(${item.order}) ${item.name_ja}`,
              }),
              item.era_ja
                ? createEl("span", { className: "badge badge-source", text: item.era_ja })
                : null,
              createCategoryBadge(item.category),
              createSourceBadge(item.source_tag)
            ),
            item.address_ja
              ? createEl("div", { className: "entry-submeta", text: `所在地: ${item.address_ja}` })
              : null,
            createEl("div", {
              className: "entry-submeta",
              text: `座標: ${Number(item.lat).toFixed(5)}, ${Number(item.lng).toFixed(5)}`,
            }),
            item.note_ja
              ? createEl("p", { className: "entry-body", text: item.note_ja })
              : null
          )
      )
    );

    // 9. Sources Guide (always visible regardless of era/category filter)
    const sources = Array.isArray(s["9_sources_guide"]) ? s["9_sources_guide"] : [];
    sectionsHost.appendChild(
      buildSectionCard("9. 出典（史料ガイド）", sources, (item) =>
        createEl(
          "article",
          { className: "entry-item" },
          createEl(
            "div",
            { className: "entry-header" },
            createEl("span", { className: "badge badge-source", text: item.tag }),
            createEl("span", { className: "entry-title", text: item.full_name_ja })
          ),
          item.period_ja || item.reliability_ja
            ? createEl("div", {
                className: "entry-submeta",
                text: [item.period_ja, item.reliability_ja].filter(Boolean).join(" ・ "),
              })
            : null,
          item.note_ja
            ? createEl("p", { className: "entry-body", text: item.note_ja })
            : null
        )
      )
    );
  }

  syncFavUi();
  syncMuteUi();
  renderSkin();
  renderFilterBars();
  renderSections();

  return {
    onMuteChange: () => syncMuteUi(),
    unmount: () => {
      screen.remove();
    },
  };
}
