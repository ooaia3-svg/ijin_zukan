/**
 * Battle Screen UI (landscape, left-handed HUD + 8x5 flat map):
 * - Left HUD (clamp(188px, 26vw, 224px)): simple stats (omits "全手", multiline results),
 *   equal-width [待機] (left) & [詳細] (right) buttons (min 44px), Janken ✊✌️🖐️ buttons
 * - Right 8x5 grid map with 1.0x / 1.35x zoom toggle & 48px pixel sprites
 * - Jan/Ken/Pon Web Audio rhythm, AI auto-progression, 3-choice result modals,
 *   detail-view suspension/resume, and strict engine.abort() on exit
 */

import {
  BattleEngine,
  GRID_COLS,
  GRID_ROWS,
  JANKEN_TIMINGS_MS,
} from "./battle_engine.js";

const HAND_EMOJI = Object.freeze({
  rock: "✊",
  scissors: "✌️",
  paper: "🖐️",
});

const HAND_NAME = Object.freeze({
  rock: "グー",
  scissors: "チョキ",
  paper: "パー",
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

function buildUnitDescriptors(charIds, ctx) {
  const out = [];
  for (const cid of charIds) {
    const rec = ctx.getCharacterById(cid);
    if (!rec) {
      continue;
    }
    const c = rec.json;
    const skin = ctx.getSelectedSkin(rec);
    out.push({
      characterId: rec.id,
      name: c.names.ja,
      skins: c.skins || [],
      skinId: skin?.id ?? null,
      spriteFile: skin?.file ?? null,
      isMounted: Boolean(skin?.is_mounted),
      dismountSpriteId: skin?.dismount_sprite_id ?? null,
      mountUnitId: skin?.mount_unit_id ?? null,
      unitType: c.battle.unit_type,
      life: c.battle.life,
      move: c.battle.move,
    });
  }
  return out;
}

export function mountBattleScreen(container, ctx, params = {}) {
  const allyIds = Array.isArray(params.allyIds) ? params.allyIds : [];
  const enemyIds = Array.isArray(params.enemyIds) ? params.enemyIds : [];
  const allyMode = params.allyMode || "manual";
  const enemyMode = params.enemyMode || "smart";
  const allyLifeBonus = Math.max(0, Math.trunc(Number(params.allyLifeBonus) || 0));

  const allyDescs = buildUnitDescriptors(allyIds, ctx);
  const enemyDescs = buildUnitDescriptors(enemyIds, ctx);

  if (allyDescs.length === 0 || enemyDescs.length === 0) {
    ctx.showToast("出撃キャラが不足しているため選択画面へ戻ります", true);
    ctx.navigateTo("select");
    return { redirected: true, unmount: () => {} };
  }

  const ZOOM_LEVELS = [
    { key: "normal", label: "🔍 1.0x", cls: "" },
    { key: "compact", label: "🔍 0.8x", cls: "is-compact" },
    { key: "zoomed", label: "🔍 1.35x", cls: "is-zoomed" },
  ];
  const savedZoomKey = ctx.getState().battle_zoom || "normal";
  const initialZoomIdx = ZOOM_LEVELS.findIndex((z) => z.key === savedZoomKey);
  let zoomIdx = initialZoomIdx >= 0 ? initialZoomIdx : 0;
  let inspectedUid = null;
  let resultLog = "戦闘開始！\n移動先マスをタップ";
  let lastHandsDisplay = null; // { attackerUid, defenderUid, attackerHand, defenderHand }
  let aiTimerId = null;
  let endModalTimerId = null;
  let postDuelDelayMs = null;
  let pausedForDetail = false;
  let unmounted = false;
  let endModalShown = false;

  const screen = createEl("div", { className: "battle-screen" });

  // =========================================================
  // LEFT COMPACT HUD (width: clamp(188px, 26vw, 224px))
  // =========================================================
  const turnBadgeEl = createEl("span", { className: "turn-badge", text: "T1" });
  const muteBtn = createEl("button", {
    className: "btn btn-mute hud-mini-btn",
    attrs: { type: "button", "aria-label": "ミュート切替" },
    on: {
      click: () => {
        ctx.toggleMute();
        syncMuteUi();
      },
    },
  });
  const exitBtn = createEl("button", {
    className: "btn btn-muted hud-mini-btn",
    text: "退却",
    attrs: { type: "button", "aria-label": "バトルを終了して戻る" },
    on: {
      click: () => {
        openRetreatConfirmModal(() => {
          engine.abort();
          ctx.navigateTo("select");
        });
      },
    },
  });

  const hudUnitNameEl = createEl("span", { className: "hud-unit-name", text: "-" });
  const hudTeamTagEl = createEl("span", { className: "hud-team-tag", text: "" });
  const hudUnitStatsEl = createEl("div", { className: "hud-unit-stats" });
  const hudUnitHandsEl = createEl("div", { className: "hud-unit-hands is-hidden" });
  const hudResultLogEl = createEl("div", { className: "hud-result-log", text: resultLog });

  const statusBox = createEl(
    "div",
    { className: "hud-status-box" },
    createEl("div", { className: "hud-unit-header" }, hudUnitNameEl, hudTeamTagEl),
    hudUnitStatsEl,
    hudUnitHandsEl,
    hudResultLogEl
  );

  // Equal-width [待機] (left) and [詳細] (right)
  const waitBtn = createEl("button", {
    className: "btn btn-muted hud-action-btn",
    text: "待機",
    attrs: { type: "button" },
    on: {
      click: () => {
        ctx.sfx.unlock();
        const res = engine.waitActiveUnit();
        if (res.ok) {
          ctx.sfx.playSelect();
          resultLog = "待機しました\n次の行動へ";
          render();
        }
      },
    },
  });

  const detailBtn = createEl("button", {
    className: "btn btn-sky hud-action-btn",
    text: "詳細",
    attrs: { type: "button" },
    on: {
      click: () => {
        const snap = engine.getSnapshot();
        if (snap.phase === "janken_anim") {
          return;
        }
        const unit = getInspectedUnit(snap);
        if (!unit) {
          return;
        }
        ctx.openDetailFromBattle(unit.characterId);
      },
    },
  });

  const actionPair = createEl("div", { className: "hud-action-pair" }, waitBtn, detailBtn);

  // Janken Hand Panel
  const jankenBannerEl = createEl("div", {
    className: "janken-banner",
    text: "接敵でジャンケン",
  });

  const handButtons = {};
  const handsRow = createEl("div", { className: "janken-hands-row" });
  for (const hand of ["rock", "scissors", "paper"]) {
    const btn = createEl(
      "button",
      {
        className: "hand-btn",
        attrs: { type: "button", "aria-label": `${HAND_NAME[hand]}を出す` },
        on: {
          click: () => {
            ctx.sfx.unlock();
            const res = engine.submitHand(hand);
            if (!res.ok && res.reason === "disallowed_hand") {
              ctx.showToast("この種別では出せない手です", true);
            }
          },
        },
      },
      createEl("span", { className: "hand-btn-emoji", text: HAND_EMOJI[hand] }),
      createEl("span", { className: "hand-btn-label", text: HAND_NAME[hand] })
    );
    handButtons[hand] = btn;
    handsRow.appendChild(btn);
  }

  const jankenPanel = createEl(
    "div",
    { className: "hud-janken-panel" },
    jankenBannerEl,
    handsRow
  );

  const hud = createEl(
    "aside",
    { className: "battle-hud", attrs: { "aria-label": "バトル操作パネル" } },
    createEl(
      "div",
      { className: "hud-top-row" },
      turnBadgeEl,
      createEl("div", { className: "hud-mini-actions" }, muteBtn, exitBtn)
    ),
    statusBox,
    actionPair,
    jankenPanel
  );

  // =========================================================
  // RIGHT 8x5 FLAT MAP AREA
  // =========================================================
  const phasePillEl = createEl("div", {
    className: "battle-phase-pill",
    text: "準備中...",
  });
  const initialZoom = ZOOM_LEVELS[zoomIdx];
  const zoomBtn = createEl("button", {
    className: "btn btn-sky battle-zoom-btn",
    text: initialZoom.label,
    attrs: { type: "button", "aria-label": "マップ倍率切替" },
    on: {
      click: () => {
        zoomIdx = (zoomIdx + 1) % ZOOM_LEVELS.length;
        const level = ZOOM_LEVELS[zoomIdx];
        zoomBtn.textContent = level.label;
        mapGridEl.classList.toggle("is-compact", level.cls === "is-compact");
        mapGridEl.classList.toggle("is-zoomed", level.cls === "is-zoomed");
        if (typeof ctx.updateState === "function") {
          ctx.updateState((st) => ({ ...st, battle_zoom: level.key }));
        }
      },
    },
  });

  const mapGridEl = createEl("div", {
    className: initialZoom.cls ? `battle-grid ${initialZoom.cls}` : "battle-grid",
    attrs: { role: "grid", "aria-label": "8掛ける5バトルマップ" },
  });

  const mapArea = createEl(
    "main",
    { className: "battle-map-area" },
    createEl("div", { className: "battle-map-bar" }, phasePillEl, zoomBtn),
    createEl("div", { className: "battle-map-viewport" }, mapGridEl)
  );

  screen.append(hud, mapArea);
  container.appendChild(screen);

  // =========================================================
  // BATTLE ENGINE INSTANCE
  // =========================================================
  const engine = new BattleEngine({
    allies: allyDescs,
    enemies: enemyDescs,
    allyMode,
    enemyMode,
    allyLifeBonus,
    timings: JANKEN_TIMINGS_MS,
    onBattleEvent: (ev) => handleBattleEvent(ev),
    onStateChange: () => {
      if (unmounted) {
        return;
      }
      render();
      scheduleAiIfNeeded();
    },
  });

  function clearAiTimer() {
    if (aiTimerId !== null) {
      clearTimeout(aiTimerId);
      aiTimerId = null;
    }
  }

  function clearEndModalTimer() {
    if (endModalTimerId !== null) {
      clearTimeout(endModalTimerId);
      endModalTimerId = null;
    }
  }

  function findUnitInSnap(snap, uid) {
    if (!uid || !snap) {
      return null;
    }
    return snap.units.find((u) => u.uid === uid) || null;
  }

  function getInspectedUnit(snap) {
    const inspected = findUnitInSnap(snap, inspectedUid);
    if (inspected && inspected.alive) {
      return inspected;
    }
    const active = findUnitInSnap(snap, snap.activeUid);
    if (active && active.alive) {
      return active;
    }
    return snap.units.find((u) => u.alive) || null;
  }

  function resolveUnitSpriteUrl(unit) {
    const rec = ctx.getCharacterById(unit.characterId);
    if (!rec) {
      return null;
    }
    if (unit.skinId) {
      const bySkin = ctx.getSpriteUrl(rec, unit.skinId);
      if (bySkin) {
        return bySkin;
      }
    }
    if (unit.spriteFile && rec.blobs && rec.blobs[unit.spriteFile]) {
      return ctx.getSpriteUrl(rec, unit.skinId);
    }
    return ctx.getSpriteUrl(rec);
  }

  function handleBattleEvent(ev) {
    if (unmounted) {
      return;
    }
    const snap = engine.getSnapshot();

    if (ev.type === "unit_turn_start") {
      const u = findUnitInSnap(snap, ev.uid);
      if (u) {
        inspectedUid = u.uid;
        lastHandsDisplay = null;
      }
      return;
    }

    if (ev.type === "unit_moved") {
      ctx.sfx.playMove();
      return;
    }

    if (ev.type === "janken_stage") {
      ctx.sfx.playJankenBeat(ev.stage);
      if (ev.stage === "pon") {
        lastHandsDisplay = {
          attackerUid: ev.attackerUid,
          defenderUid: ev.defenderUid,
          attackerHand: ev.attackerHand,
          defenderHand: ev.defenderHand,
        };
      }
      return;
    }

    if (ev.type === "janken_reveal") {
      const atk = findUnitInSnap(snap, ev.attackerUid);
      const def = findUnitInSnap(snap, ev.defenderUid);
      const atkName = atk?.name || "攻め手";
      const defName = def?.name || "受け手";
      const handsLine = `${HAND_EMOJI[ev.attackerHand]} vs ${HAND_EMOJI[ev.defenderHand]}`;

      lastHandsDisplay = {
        attackerUid: ev.attackerUid,
        defenderUid: ev.defenderUid,
        attackerHand: ev.attackerHand,
        defenderHand: ev.defenderHand,
      };

      if (ev.result === "draw") {
        ctx.sfx.playDraw();
        const nextStreak = (ev.drawStreak || 0) + 1;
        resultLog = `${handsLine}\nあいこ！(${nextStreak}/5)`;
        postDuelDelayMs = 200;
      } else {
        const winner = ev.result === "win" ? atk : def;
        if (winner?.team === "ally") {
          ctx.sfx.playWin();
        } else {
          ctx.sfx.playLose();
        }
        resultLog = `${handsLine}\n${winner?.name || ""}の勝ち！`;
        postDuelDelayMs = 100;
      }
      return;
    }

    if (ev.type === "unit_dismounted") {
      const u = findUnitInSnap(snap, ev.uid);
      resultLog = `${resultLog}\n🐎 ${u?.name || ""} 落馬！`;
      return;
    }

    if (ev.type === "unit_retreated") {
      const u = findUnitInSnap(snap, ev.uid);
      resultLog = ev.blocked
        ? `5回あいこ！\n${u?.name || ""} 退路なし`
        : `5回あいこ！\n${u?.name || ""} 1歩後退`;
      postDuelDelayMs = 200;
      return;
    }

    if (ev.type === "battle_ended") {
      clearAiTimer();
      clearEndModalTimer();
      if (ev.outcome === "victory") {
        ctx.sfx.playVictory();
        resultLog = "敵を撃破！\n勝利！！";
      } else if (ev.outcome === "defeat") {
        ctx.sfx.playDefeat();
        resultLog = "味方全滅…\n無念の敗北";
      } else if (ev.outcome === "ryuko_aiutsu") {
        ctx.sfx.playDraw();
        resultLog = "竜虎相搏つ！！\n決着つかず";
      }
      if (!endModalShown && !pausedForDetail && !unmounted) {
        endModalTimerId = setTimeout(() => {
          endModalTimerId = null;
          if (!unmounted && !pausedForDetail && !endModalShown) {
            endModalShown = true;
            openBattleEndModal(ev.outcome);
          }
        }, 380);
      }
    }
  }

  function scheduleAiIfNeeded() {
    clearAiTimer();
    if (unmounted || pausedForDetail) {
      return;
    }
    const snap = engine.getSnapshot();
    if (
      snap.phase === "ended" ||
      snap.phase === "aborted" ||
      snap.phase === "idle" ||
      snap.phase === "janken_anim" ||
      snap.inputLocked
    ) {
      return;
    }

    let needsAi = false;
    if (snap.phase === "select_hand" && snap.janken) {
      needsAi = snap.janken.humanControlledUid === null;
    } else if (snap.phase === "select_move" || snap.phase === "select_target") {
      const active = findUnitInSnap(snap, snap.activeUid);
      if (active) {
        needsAi = active.team === "enemy" || snap.allyMode !== "manual";
      }
    }

    if (!needsAi) {
      postDuelDelayMs = null;
      return;
    }

    const baseDelay = snap.allyMode !== "manual" ? 280 : 420;
    const delay = postDuelDelayMs !== null ? postDuelDelayMs : baseDelay;
    postDuelDelayMs = null;

    aiTimerId = setTimeout(() => {
      aiTimerId = null;
      if (unmounted || pausedForDetail) {
        return;
      }
      engine.stepAiTurn();
    }, delay);
  }

  function syncMuteUi() {
    const muted = ctx.getState().muted;
    muteBtn.textContent = muted ? "🔇" : "🔊";
    muteBtn.classList.toggle("is-muted", muted);
  }

  function renderHud(snap) {
    turnBadgeEl.textContent = `T${snap.turnNumber}`;
    const unit = getInspectedUnit(snap);
    if (unit) {
      hudUnitNameEl.textContent = unit.name;
      hudTeamTagEl.textContent = unit.team === "ally" ? "味方" : "敵";
      hudTeamTagEl.className =
        unit.team === "ally"
          ? "hud-team-tag hud-team-ally"
          : "hud-team-tag hud-team-enemy";

      hudUnitStatsEl.textContent = "";
      hudUnitStatsEl.append(
        createEl("span", { text: `♥ ${unit.life}/${unit.maxLife}` }),
        createEl("span", { text: `移 ${unit.move}` }),
        unit.mounted ? createEl("span", { text: "🐎騎乗" }) : null
      );

      // Omit "全手" for human units; only show restricted hands
      if (unit.unitType === "horse") {
        hudUnitHandsEl.textContent = "手: ✌️のみ";
        hudUnitHandsEl.classList.remove("is-hidden");
      } else if (unit.unitType === "dog_cat") {
        hudUnitHandsEl.textContent = "手: ✊・🖐️";
        hudUnitHandsEl.classList.remove("is-hidden");
      } else {
        hudUnitHandsEl.textContent = "";
        hudUnitHandsEl.classList.add("is-hidden");
      }
    } else {
      hudUnitNameEl.textContent = "-";
      hudTeamTagEl.textContent = "";
      hudUnitStatsEl.textContent = "";
      hudUnitHandsEl.classList.add("is-hidden");
    }

    hudResultLogEl.textContent = resultLog;

    const active = findUnitInSnap(snap, snap.activeUid);
    const isHumanTurn =
      Boolean(active) &&
      active.team === "ally" &&
      snap.allyMode === "manual" &&
      !snap.inputLocked;

    waitBtn.disabled =
      !isHumanTurn ||
      (snap.phase !== "select_move" && snap.phase !== "select_target");
    detailBtn.disabled = !unit || snap.phase === "janken_anim";

    // Janken panel
    const jk = snap.janken;
    const canPickHand =
      snap.phase === "select_hand" &&
      Boolean(jk) &&
      jk.humanControlledUid !== null &&
      !snap.inputLocked;

    let allowedHands = [];
    if (canPickHand) {
      const controlled = findUnitInSnap(snap, jk.humanControlledUid);
      allowedHands = controlled ? controlled.allowedHands : [];
    }

    if (snap.phase === "janken_anim" && jk) {
      if (jk.stage === "jan") {
        jankenBannerEl.textContent = "ジャン…";
      } else if (jk.stage === "ken") {
        jankenBannerEl.textContent = "ケン…";
      } else if (jk.stage === "pon") {
        jankenBannerEl.textContent = `ポン！ ${HAND_EMOJI[jk.attackerHand] || ""} vs ${HAND_EMOJI[jk.defenderHand] || ""}`;
      } else {
        jankenBannerEl.textContent = "勝負！";
      }
    } else if (canPickHand && jk) {
      const drawNote = jk.drawStreak > 0 ? `\nあいこ ${jk.drawStreak}/5` : "";
      jankenBannerEl.textContent = `手を選択！${drawNote}`;
    } else if (snap.phase === "select_hand" && jk) {
      jankenBannerEl.textContent = "AI ジャンケン中…";
    } else {
      jankenBannerEl.textContent = "接敵でジャンケン";
    }

    for (const hand of ["rock", "scissors", "paper"]) {
      handButtons[hand].disabled = !canPickHand || !allowedHands.includes(hand);
    }

    // Phase pill text
    if (snap.phase === "ended") {
      phasePillEl.textContent =
        snap.outcome === "victory"
          ? "🏆 勝利！"
          : snap.outcome === "ryuko_aiutsu"
            ? "🐉🐯 竜虎相搏つ！！"
            : "💀 全滅…";
    } else if (snap.phase === "janken_anim") {
      phasePillEl.textContent = "ジャンケン勝負！";
    } else if (snap.phase === "select_hand") {
      phasePillEl.textContent = canPickHand
        ? "左の ✊✌️🖐️ から手を選択"
        : "AI が手を選択中…";
    } else if (snap.phase === "select_target") {
      phasePillEl.textContent = isHumanTurn
        ? "赤枠の隣接敵をタップして勝負"
        : "AI が対象を選択中…";
    } else if (snap.phase === "select_move") {
      phasePillEl.textContent = isHumanTurn
        ? `${active?.name || ""} の移動先（青枠）をタップ`
        : `${active?.name || ""}（AI）が移動中…`;
    } else {
      phasePillEl.textContent = "待機中";
    }
  }

  function renderMap(snap) {
    mapGridEl.textContent = "";

    const active = findUnitInSnap(snap, snap.activeUid);
    const isHumanMove =
      snap.phase === "select_move" &&
      Boolean(active) &&
      active.team === "ally" &&
      snap.allyMode === "manual" &&
      !snap.inputLocked;
    const isHumanTarget =
      snap.phase === "select_target" &&
      Boolean(active) &&
      active.team === "ally" &&
      snap.allyMode === "manual" &&
      !snap.inputLocked;

    const reachableSet = new Set();
    if (isHumanMove) {
      for (const cell of engine.getReachableCellsForActive()) {
        reachableSet.add(`${cell.col},${cell.row}`);
      }
    }

    const targetUidSet = new Set(isHumanTarget ? snap.targetCandidates : []);
    const unitByPos = new Map();
    for (const u of snap.units) {
      if (u.alive) {
        unitByPos.set(`${u.col},${u.row}`, u);
      }
    }

    const handsSource =
      snap.janken && snap.janken.handsVisible
        ? snap.janken
        : lastHandsDisplay;

    for (let row = 0; row < GRID_ROWS; row += 1) {
      for (let col = 0; col < GRID_COLS; col += 1) {
        const key = `${col},${row}`;
        const unit = unitByPos.get(key) || null;
        const isReachable = reachableSet.has(key);
        const isTarget = Boolean(unit && targetUidSet.has(unit.uid));
        const isActiveCell = Boolean(unit && unit.uid === snap.activeUid);
        const isInspected = Boolean(unit && unit.uid === inspectedUid);

        const cls = ["map-cell"];
        if ((col + row) % 2 === 1) {
          cls.push("is-alt");
        }
        if (isReachable) {
          cls.push("is-reachable");
        }
        if (isTarget) {
          cls.push("is-target");
        }
        if (isActiveCell) {
          cls.push("is-active-unit");
        }
        if (isInspected) {
          cls.push("is-inspected");
        }

        const cellBtn = createEl("button", {
          className: cls.join(" "),
          attrs: {
            type: "button",
            "aria-label": unit
              ? `列${col + 1}行${row + 1} ${unit.name}`
              : `列${col + 1}行${row + 1}`,
          },
          on: {
            click: () => handleCellClick(col, row, unit, isReachable, isTarget),
          },
        });

        if (unit) {
          const token = createEl("div", {
            className: `unit-token ${unit.team === "ally" ? "is-ally" : "is-enemy"}`,
          });

          const spriteUrl = resolveUnitSpriteUrl(unit);
          if (spriteUrl) {
            token.appendChild(
              createEl("img", {
                className: "pixel-sprite unit-sprite",
                attrs: { src: spriteUrl, alt: unit.name },
              })
            );
          } else {
            token.appendChild(
              createEl("div", {
                className: "sprite-fallback unit-sprite",
                text: unit.name.slice(0, 2),
              })
            );
          }

          if (unit.mounted) {
            token.appendChild(
              createEl("span", { className: "unit-mount-mark", text: "🐎" })
            );
          }
          token.appendChild(
            createEl("span", { className: "unit-hp-badge", text: `♥${unit.life}` })
          );
          token.appendChild(createEl("span", { className: "unit-team-bar" }));

          if (handsSource) {
            let handEmoji = "";
            if (handsSource.attackerUid === unit.uid && handsSource.attackerHand) {
              handEmoji = HAND_EMOJI[handsSource.attackerHand] || "";
            } else if (handsSource.defenderUid === unit.uid && handsSource.defenderHand) {
              handEmoji = HAND_EMOJI[handsSource.defenderHand] || "";
            }
            if (handEmoji) {
              token.appendChild(
                createEl("span", { className: "unit-hand-bubble", text: handEmoji })
              );
            }
          }

          cellBtn.appendChild(token);
        }

        mapGridEl.appendChild(cellBtn);
      }
    }
  }

  function handleCellClick(col, row, unit, isReachable, isTarget) {
    ctx.sfx.unlock();
    if (isTarget && unit) {
      ctx.sfx.playSelect();
      engine.selectTarget(unit.uid);
      return;
    }
    if (isReachable) {
      engine.moveActiveUnit(col, row);
      return;
    }
    if (unit) {
      inspectedUid = unit.uid;
      ctx.sfx.playSelect();
      render();
    }
  }

  function openRetreatConfirmModal(onConfirm, onCancel) {
    const snap = engine.getSnapshot();
    if (snap.phase === "ended" || unmounted) {
      if (typeof onConfirm === "function") {
        onConfirm();
      }
      return;
    }
    const confirmBtn = createEl("button", {
      className: "btn btn-danger",
      text: "退却する",
      attrs: { type: "button" },
      on: {
        click: () => {
          ctx.closeModal();
          if (typeof onConfirm === "function") {
            onConfirm();
          }
        },
      },
    });
    const cancelBtn = createEl("button", {
      className: "btn btn-muted",
      text: "戦いを続ける",
      attrs: { type: "button" },
      on: {
        click: () => {
          ctx.closeModal();
          if (typeof onCancel === "function") {
            onCancel();
          }
        },
      },
    });
    const card = createEl(
      "div",
      {
        className: "modal-card",
        attrs: { role: "dialog", "aria-modal": "true", "aria-label": "退却の確認" },
      },
      createEl(
        "div",
        { className: "modal-header" },
        createEl("h2", { className: "modal-title", text: "バトルから退却しますか？" })
      ),
      createEl("p", {
        className: "entry-body",
        text: "現在のバトル進行は終了し、前の画面へ戻ります。",
      }),
      createEl("div", { className: "modal-btn-stack" }, confirmBtn, cancelBtn)
    );
    ctx.openModal(card, { dismissible: false });
  }

  function openBattleEndModal(outcome) {
    let title = "バトル終了";
    let subtitle = "";
    const actions = [];

    if (outcome === "victory") {
      title = "🏆 勝利！！";
      subtitle = "敵陣営を打ち破りました！";
      actions.push(
        createEl("button", {
          className: "btn btn-primary",
          text: "⚔️ 再戦",
          attrs: { type: "button" },
          on: {
            click: () => {
              ctx.closeModal();
              ctx.navigateTo(
                "battle",
                {
                  allyIds: [...allyIds],
                  enemyIds: [...enemyIds],
                  allyMode,
                  enemyMode,
                  allyLifeBonus: 0,
                },
                { historyMode: "replace" }
              );
            },
          },
        }),
        createEl("button", {
          className: "btn btn-gold",
          text: "👥 キャラ選択へ",
          attrs: { type: "button" },
          on: {
            click: () => {
              ctx.closeModal();
              ctx.navigateTo("select");
            },
          },
        }),
        createEl("button", {
          className: "btn btn-sky",
          text: "📚 ホームへ",
          attrs: { type: "button" },
          on: {
            click: () => {
              ctx.closeModal();
              ctx.navigateTo("home");
            },
          },
        })
      );
    } else {
      if (outcome === "ryuko_aiutsu") {
        title = "🐉🐯 竜虎相搏つ！！";
        subtitle = "残存キャラが馬のみとなり、5回あいこで決着つかず！";
      } else {
        title = "💀 全滅…";
        subtitle = "味方陣営が力尽きました。";
      }
      const nextBonus = allyLifeBonus + 1;
      actions.push(
        createEl("button", {
          className: "btn btn-primary",
          text: "⚔️ 再戦",
          attrs: { type: "button" },
          on: {
            click: () => {
              ctx.closeModal();
              ctx.navigateTo(
                "battle",
                {
                  allyIds: [...allyIds],
                  enemyIds: [...enemyIds],
                  allyMode,
                  enemyMode,
                  allyLifeBonus: 0,
                },
                { historyMode: "replace" }
              );
            },
          },
        }),
        createEl("button", {
          className: "btn btn-gold",
          text: `💪 全味方ライフ+${nextBonus}で再戦`,
          attrs: { type: "button" },
          on: {
            click: () => {
              ctx.closeModal();
              ctx.navigateTo(
                "battle",
                {
                  allyIds: [...allyIds],
                  enemyIds: [...enemyIds],
                  allyMode,
                  enemyMode,
                  allyLifeBonus: nextBonus,
                },
                { historyMode: "replace" }
              );
            },
          },
        }),
        createEl("button", {
          className: "btn btn-sky",
          text: "📚 終わる（ホームへ）",
          attrs: { type: "button" },
          on: {
            click: () => {
              ctx.closeModal();
              ctx.navigateTo("home");
            },
          },
        })
      );
    }

    const card = createEl(
      "div",
      {
        className: "modal-card",
        attrs: { role: "dialog", "aria-modal": "true", "aria-label": title },
      },
      createEl(
        "div",
        { className: "modal-header" },
        createEl("h2", { className: "modal-title", text: title })
      ),
      subtitle ? createEl("p", { className: "entry-body", text: subtitle }) : null,
      createEl("div", { className: "modal-btn-stack" }, ...actions)
    );
    ctx.openModal(card, { dismissible: false });
  }

  function render() {
    if (unmounted) {
      return;
    }
    const snap = engine.getSnapshot();
    renderHud(snap);
    renderMap(snap);
  }

  syncMuteUi();
  engine.start();
  render();
  scheduleAiIfNeeded();

  return {
    onMuteChange: () => syncMuteUi(),
    isActiveBattle: () => !unmounted && engine.getSnapshot().phase !== "ended",
    confirmRetreat: (onConfirm, onCancel) => {
      openRetreatConfirmModal(() => {
        engine.abort();
        if (typeof onConfirm === "function") {
          onConfirm();
        }
      }, onCancel);
    },
    pauseForDetail: () => {
      pausedForDetail = true;
      clearAiTimer();
      clearEndModalTimer();
    },
    resumeFromDetail: () => {
      pausedForDetail = false;
      syncMuteUi();
      render();
      const snap = engine.getSnapshot();
      if (snap.phase === "ended" && !endModalShown) {
        clearEndModalTimer();
        endModalShown = true;
        openBattleEndModal(snap.outcome);
      } else {
        scheduleAiIfNeeded();
      }
    },
    unmount: () => {
      unmounted = true;
      clearAiTimer();
      clearEndModalTimer();
      engine.abort();
      engine.destroy();
      screen.remove();
    },
  };
}
