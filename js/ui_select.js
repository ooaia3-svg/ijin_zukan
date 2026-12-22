/**
 * Character Select Screen UI (landscape optimized):
 * - Top bar: 出撃メンバー選択 | 🔥 戦じゃあ！ | 📚 図鑑へ戻る
 * - Sticky top faction cards (max-height: 44vh) with active-button mode toggles
 *   and 5-slot single horizontal rows (repeat(5, minmax(0, 1fr)))
 * - Bottom character roster grid with duplicate placement & last_formation persistence
 */

const UNIT_TYPE_SHORT = Object.freeze({
  human: "人",
  horse: "馬",
  dog_cat: "犬猫",
});

const MAX_UNITS_PER_TEAM = 5;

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

export function mountSelectScreen(container, ctx) {
  const roster = ctx.getRoster();
  const validIds = new Set(roster.map((r) => r.id));

  const saved = ctx.getState()?.last_formation || {};
  let allyIds = (saved.ally || []).filter((id) => validIds.has(id)).slice(0, MAX_UNITS_PER_TEAM);
  let enemyIds = (saved.enemy || []).filter((id) => validIds.has(id)).slice(0, MAX_UNITS_PER_TEAM);
  let allyMode = saved.ally_mode || "manual";
  let enemyMode = saved.enemy_mode || "smart";
  let activeFaction = allyIds.length === 0 ? "ally" : enemyIds.length === 0 ? "enemy" : "ally";

  const screen = createEl("div", { className: "screen select-screen" });

  // Top Bar: 出撃メンバー選択 | 🔥 戦じゃあ！ | 📚 図鑑へ戻る
  const battleStartBtn = createEl("button", {
    className: "btn btn-primary",
    text: "🔥 戦じゃあ！",
    attrs: { type: "button" },
    on: {
      click: () => {
        if (allyIds.length === 0 || enemyIds.length === 0) {
          ctx.showToast("味方・敵それぞれ1体以上を選んでください", true);
          return;
        }
        ctx.sfx.unlock();
        ctx.sfx.playSelect();
        if (!persistFormation()) {
          return;
        }
        ctx.navigateTo("battle", {
          allyIds: [...allyIds],
          enemyIds: [...enemyIds],
          allyMode,
          enemyMode,
          allyLifeBonus: 0,
        });
      },
    },
  });

  const backHomeBtn = createEl("button", {
    className: "btn btn-sky",
    text: "📚 図鑑へ戻る",
    attrs: { type: "button" },
    on: {
      click: () => {
        persistFormation();
        ctx.navigateTo("home");
      },
    },
  });

  const topBar = createEl(
    "header",
    { className: "top-bar" },
    createEl("h1", { className: "top-bar-title", text: "出撃メンバー選択" }),
    createEl("div", { className: "top-bar-actions" }, battleStartBtn, backHomeBtn)
  );

  // Sticky Factions Wrapper
  const stickyWrap = createEl("section", {
    className: "select-sticky-wrap",
    attrs: { "aria-label": "出撃陣営" },
  });
  const factionsRow = createEl("div", { className: "factions-row" });
  stickyWrap.appendChild(factionsRow);

  // Bottom Character Roster Area
  const hintLabel = createEl("div", { className: "select-hint-bar" });
  const rosterGridWrap = createEl("div", { className: "select-roster-host" });
  const rosterArea = createEl(
    "main",
    { className: "select-roster-area" },
    hintLabel,
    rosterGridWrap
  );

  screen.append(topBar, stickyWrap, rosterArea);
  container.appendChild(screen);

  function restoreFormationFromState() {
    const latest = ctx.getState()?.last_formation || {};
    allyIds = (latest.ally || []).filter((id) => validIds.has(id)).slice(0, MAX_UNITS_PER_TEAM);
    enemyIds = (latest.enemy || []).filter((id) => validIds.has(id)).slice(0, MAX_UNITS_PER_TEAM);
    allyMode = latest.ally_mode || "manual";
    enemyMode = latest.enemy_mode || "smart";
  }

  function persistFormation() {
    const res = ctx.updateState((st) => ({
      ...st,
      last_formation: {
        ally: [...allyIds],
        enemy: [...enemyIds],
        ally_mode: allyMode,
        enemy_mode: enemyMode,
      },
    }));
    if (!res || !res.ok) {
      restoreFormationFromState();
      renderAll();
      return false;
    }
    return true;
  }

  function addUnitToActive(charId) {
    ctx.sfx.unlock();
    if (activeFaction === "ally") {
      if (allyIds.length >= MAX_UNITS_PER_TEAM) {
        ctx.showToast("味方は最大5体までです（スロットをタップして解除）", true);
        return;
      }
      allyIds.push(charId);
    } else {
      if (enemyIds.length >= MAX_UNITS_PER_TEAM) {
        ctx.showToast("敵は最大5体までです（スロットをタップして解除）", true);
        return;
      }
      enemyIds.push(charId);
    }
    ctx.sfx.playSelect();
    persistFormation();
    renderAll();
  }

  function removeUnitFrom(team, index) {
    ctx.sfx.unlock();
    if (team === "ally") {
      allyIds.splice(index, 1);
    } else {
      enemyIds.splice(index, 1);
    }
    ctx.sfx.playSelect();
    persistFormation();
    renderAll();
  }

  function buildFactionCard(team) {
    const isAlly = team === "ally";
    const isActive = activeFaction === team;
    const ids = isAlly ? allyIds : enemyIds;
    const currentMode = isAlly ? allyMode : enemyMode;

    const cardCls = [
      "faction-card",
      isActive ? (isAlly ? "is-active-ally" : "is-active-enemy") : "",
    ]
      .filter(Boolean)
      .join(" ");

    const card = createEl("div", {
      className: cardCls,
      on: {
        click: () => {
          if (activeFaction !== team) {
            activeFaction = team;
            renderFactions();
            renderHint();
          }
        },
      },
    });

    const titleEl = createEl(
      "div",
      { className: `faction-title ${isAlly ? "faction-title-ally" : "faction-title-enemy"}` },
      createEl("span", { text: `${isAlly ? "味方" : "敵"} (${ids.length}/5)` }),
      isActive
        ? createEl("span", { className: "active-target-pill", text: "追加先" })
        : null
    );

    const modes = isAlly
      ? [
          { key: "manual", label: "手動" },
          { key: "smart", label: "名将" },
          { key: "not_smart", label: "修羅" },
        ]
      : [
          { key: "smart", label: "名将" },
          { key: "not_smart", label: "修羅" },
        ];

    const modeGroup = createEl("div", { className: "mode-btn-group" });
    for (const m of modes) {
      const btn = createEl("button", {
        className: currentMode === m.key ? "mode-btn is-active" : "mode-btn",
        text: m.label,
        attrs: { type: "button", "aria-pressed": String(currentMode === m.key) },
        on: {
          click: (e) => {
            e.stopPropagation();
            if (isAlly) {
              allyMode = m.key;
            } else {
              enemyMode = m.key;
            }
            ctx.sfx.unlock();
            ctx.sfx.playSelect();
            persistFormation();
            renderFactions();
          },
        },
      });
      modeGroup.appendChild(btn);
    }

    const slotsRow = createEl("div", { className: "faction-slots" });
    for (let i = 0; i < MAX_UNITS_PER_TEAM; i += 1) {
      const cid = ids[i] || null;
      const rec = cid ? ctx.getCharacterById(cid) : null;
      if (rec) {
        const spriteUrl = ctx.getSpriteUrl(rec);
        const slotBtn = createEl(
          "button",
          {
            className: "slot-btn is-filled",
            attrs: {
              type: "button",
              "aria-label": `${rec.json.names.ja}を${isAlly ? "味方" : "敵"}から外す`,
              title: "タップで解除",
            },
            on: {
              click: (e) => {
                e.stopPropagation();
                removeUnitFrom(team, i);
              },
            },
          },
          spriteUrl
            ? createEl("img", {
                className: "pixel-sprite slot-sprite",
                attrs: { src: spriteUrl, alt: rec.json.names.ja },
              })
            : createEl("div", { className: "sprite-fallback slot-sprite", text: "IMG" }),
          createEl("span", { className: "slot-name", text: rec.json.names.ja })
        );
        slotsRow.appendChild(slotBtn);
      } else {
        const emptySlot = createEl(
          "button",
          {
            className: "slot-btn",
            attrs: {
              type: "button",
              "aria-label": `${isAlly ? "味方" : "敵"}の空きスロット`,
            },
            on: {
              click: (e) => {
                e.stopPropagation();
                activeFaction = team;
                renderFactions();
                renderHint();
              },
            },
          },
          createEl("span", { className: "slot-empty-plus", text: "+" })
        );
        slotsRow.appendChild(emptySlot);
      }
    }

    card.append(createEl("div", { className: "faction-header" }, titleEl, modeGroup), slotsRow);
    return card;
  }

  function renderFactions() {
    factionsRow.textContent = "";
    factionsRow.append(buildFactionCard("ally"), buildFactionCard("enemy"));
    battleStartBtn.disabled = allyIds.length === 0 || enemyIds.length === 0;
  }

  function renderHint() {
    hintLabel.textContent = "";
    const targetName = activeFaction === "ally" ? "味方陣営" : "敵陣営";
    hintLabel.append(
      createEl("span", {
        text: `下のキャラをタップして「${targetName}」へ追加（重複配置OK・スロットタップで解除）`,
      })
    );
  }

  function renderRosterGrid() {
    rosterGridWrap.textContent = "";
    if (roster.length === 0) {
      rosterGridWrap.appendChild(
        createEl(
          "div",
          { className: "card empty-state" },
          createEl("div", {
            className: "empty-state-title",
            text: "出撃できるキャラがありません",
          }),
          createEl("p", {
            className: "empty-state-desc",
            text: "図鑑ホーム画面からキャラZIPを取り込んでから出撃してください。",
          }),
          createEl("button", {
            className: "btn btn-primary",
            text: "📚 図鑑へ戻る",
            attrs: { type: "button" },
            on: { click: () => ctx.navigateTo("home") },
          })
        )
      );
      return;
    }

    const grid = createEl("div", { className: "select-grid" });
    for (const rec of roster) {
      const c = rec.json;
      const skin = ctx.getSelectedSkin(rec);
      const spriteUrl = ctx.getSpriteUrl(rec);
      const isMounted = Boolean(skin?.is_mounted);
      const typeLabel = UNIT_TYPE_SHORT[c.battle.unit_type] || c.battle.unit_type;
      const subText = isMounted
        ? "🐎 騎乗 (♥2 移3)"
        : `${typeLabel} (♥${c.battle.life} 移${c.battle.move})`;

      const btn = createEl(
        "button",
        {
          className: "select-char-btn",
          attrs: { type: "button" },
          on: { click: () => addUnitToActive(rec.id) },
        },
        spriteUrl
          ? createEl("img", {
              className: "pixel-sprite select-char-sprite",
              attrs: { src: spriteUrl, alt: c.names.ja },
            })
          : createEl("div", { className: "sprite-fallback select-char-sprite", text: "NO IMG" }),
        createEl("span", { className: "select-char-name", text: c.names.ja }),
        createEl("span", { className: "select-char-sub", text: subText })
      );
      grid.appendChild(btn);
    }
    rosterGridWrap.appendChild(grid);
  }

  function renderAll() {
    renderFactions();
    renderHint();
  }

  renderAll();
  renderRosterGrid();

  return {
    unmount: () => {
      screen.remove();
    },
  };
}
