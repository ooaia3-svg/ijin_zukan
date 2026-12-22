/**
 * Pure SRPG Janken Battle Engine (v1)
 * DOM-independent ES Module. No external dependencies.
 */

export const GRID_COLS = 8;
export const GRID_ROWS = 5;

export const HANDS = Object.freeze(["rock", "scissors", "paper"]);

export const UNIT_ALLOWED_HANDS = Object.freeze({
  human: Object.freeze(["rock", "scissors", "paper"]),
  horse: Object.freeze(["scissors"]),
  dog_cat: Object.freeze(["rock", "paper"]),
});

export const INITIAL_ROWS_BY_COUNT = Object.freeze({
  1: Object.freeze([2]),
  2: Object.freeze([1, 3]),
  3: Object.freeze([1, 2, 3]),
  4: Object.freeze([0, 1, 3, 4]),
  5: Object.freeze([0, 1, 2, 3, 4]),
});

export const MAX_DRAW_STREAK = 5;

export const JANKEN_TIMINGS_MS = Object.freeze({
  jan: 100,
  ken: 100,
  pon: 200,
  reveal: 0,
});

const CARDINAL_DIRS = Object.freeze([
  Object.freeze({ dc: 0, dr: -1 }),
  Object.freeze({ dc: 1, dr: 0 }),
  Object.freeze({ dc: 0, dr: 1 }),
  Object.freeze({ dc: -1, dr: 0 }),
]);

const VALID_UNIT_TYPES = new Set(["human", "horse", "dog_cat"]);
const VALID_HAND_SET = new Set(HANDS);

function isAlive(unit) {
  return Boolean(unit) && unit.alive !== false && Number(unit.life) > 0;
}

function getUnitType(unit) {
  const raw = unit?.unitType ?? unit?.unit_type ?? unit?.battle?.unit_type ?? "human";
  return VALID_UNIT_TYPES.has(raw) ? raw : "human";
}

function getUnitUid(unit) {
  return unit?.uid ?? unit?.id ?? "";
}

function getAllowedHandsForUnit(unit) {
  const explicit = unit?.allowedHands ?? unit?.allowed_hands;
  if (Array.isArray(explicit) && explicit.length > 0) {
    const filtered = explicit.filter((h) => VALID_HAND_SET.has(h));
    if (filtered.length > 0) {
      return filtered;
    }
  }
  const type = getUnitType(unit);
  return [...(UNIT_ALLOWED_HANDS[type] ?? UNIT_ALLOWED_HANDS.human)];
}

function randomIndex(length, rng) {
  if (length <= 1) {
    return 0;
  }
  const fn = typeof rng === "function" ? rng : Math.random;
  const val = Number(fn());
  const clamped = Number.isFinite(val) ? Math.min(0.999999999999, Math.max(0, val)) : 0;
  return Math.floor(clamped * length);
}

function shuffleArray(items, rng) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1, rng);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function inGrid(col, row) {
  return (
    Number.isInteger(col) &&
    Number.isInteger(row) &&
    col >= 0 &&
    col < GRID_COLS &&
    row >= 0 &&
    row < GRID_ROWS
  );
}

function manhattan(c1, r1, c2, r2) {
  return Math.abs(c1 - c2) + Math.abs(r1 - r2);
}

/**
 * Judges Janken from handA's perspective.
 * @param {"rock"|"scissors"|"paper"} handA
 * @param {"rock"|"scissors"|"paper"} handB
 * @returns {"win"|"lose"|"draw"}
 */
export function judgeJanken(handA, handB) {
  if (!VALID_HAND_SET.has(handA) || !VALID_HAND_SET.has(handB)) {
    throw new RangeError(`Invalid janken hand: ${String(handA)} vs ${String(handB)}`);
  }
  if (handA === handB) {
    return "draw";
  }
  if (
    (handA === "rock" && handB === "scissors") ||
    (handA === "scissors" && handB === "paper") ||
    (handA === "paper" && handB === "rock")
  ) {
    return "win";
  }
  return "lose";
}

/**
 * Chooses an AI hand for attacker against defender.
 * - smart (名将): vs horse -> rock (if allowed), vs dog_cat -> paper (if allowed)
 * - not_smart (修羅): uniform random among allowed hands
 */
export function chooseAiHand(attacker, defender, aiMode = "smart", rng = Math.random) {
  const allowed = getAllowedHandsForUnit(attacker);
  if (allowed.length === 1) {
    return allowed[0];
  }

  if (aiMode === "smart") {
    const defType = getUnitType(defender);
    if (defType === "horse") {
      if (allowed.includes("rock")) {
        return "rock";
      }
      if (allowed.includes("scissors")) {
        return "scissors";
      }
    } else if (defType === "dog_cat") {
      if (allowed.includes("paper")) {
        return "paper";
      }
      if (allowed.includes("rock")) {
        return "rock";
      }
    }
  }

  return allowed[randomIndex(allowed.length, rng)];
}

/**
 * Builds proportional interleaved turn queue using (idx + 0.5) / count.
 * Alive allies and alive enemies are each shuffled independently.
 * @returns {string[]} Array of unit uids
 */
export function buildTurnQueue(units, rng = Math.random) {
  if (!Array.isArray(units)) {
    return [];
  }
  const aliveAllies = shuffleArray(
    units.filter((u) => isAlive(u) && u.team === "ally"),
    rng
  );
  const aliveEnemies = shuffleArray(
    units.filter((u) => isAlive(u) && u.team === "enemy"),
    rng
  );

  const aCount = aliveAllies.length;
  const eCount = aliveEnemies.length;
  const queue = [];
  let aIdx = 0;
  let eIdx = 0;

  while (aIdx < aCount || eIdx < eCount) {
    if (aIdx >= aCount) {
      queue.push(getUnitUid(aliveEnemies[eIdx]));
      eIdx += 1;
    } else if (eIdx >= eCount) {
      queue.push(getUnitUid(aliveAllies[aIdx]));
      aIdx += 1;
    } else {
      const aRatio = (aIdx + 0.5) / aCount;
      const eRatio = (eIdx + 0.5) / eCount;
      if (aRatio <= eRatio) {
        queue.push(getUnitUid(aliveAllies[aIdx]));
        aIdx += 1;
      } else {
        queue.push(getUnitUid(aliveEnemies[eIdx]));
        eIdx += 1;
      }
    }
  }

  return queue;
}

/**
 * Computes reachable destination cells within unit.move steps (4-way BFS).
 * - Can pass through allied units, cannot stop on any other unit.
 * - Cannot pass through or stop on enemy units.
 * - Includes the unit's current cell (dist = 0).
 * @returns {Array<{col: number, row: number, dist: number}>}
 */
export function getReachableCells(units, unit) {
  if (!isAlive(unit) || !inGrid(unit.col, unit.row)) {
    return [];
  }

  const maxMove = Math.max(0, Number(unit.move) || 0);
  const selfUid = getUnitUid(unit);

  const occupantByKey = new Map();
  if (Array.isArray(units)) {
    for (const u of units) {
      if (!isAlive(u)) {
        continue;
      }
      if (getUnitUid(u) === selfUid) {
        continue;
      }
      occupantByKey.set(`${u.col},${u.row}`, u);
    }
  }

  const startKey = `${unit.col},${unit.row}`;
  const visitedDist = new Map([[startKey, 0]]);
  const queue = [{ col: unit.col, row: unit.row, dist: 0 }];
  const reachable = [{ col: unit.col, row: unit.row, dist: 0 }];

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head];
    head += 1;

    if (cur.dist >= maxMove) {
      continue;
    }

    for (const { dc, dr } of CARDINAL_DIRS) {
      const nc = cur.col + dc;
      const nr = cur.row + dr;
      if (!inGrid(nc, nr)) {
        continue;
      }

      const key = `${nc},${nr}`;
      const nextDist = cur.dist + 1;
      const prevDist = visitedDist.get(key);
      if (prevDist !== undefined && prevDist <= nextDist) {
        continue;
      }

      const occupant = occupantByKey.get(key);
      if (occupant && occupant.team !== unit.team) {
        // Enemy blocks passage and stopping
        continue;
      }

      visitedDist.set(key, nextDist);
      queue.push({ col: nc, row: nr, dist: nextDist });

      if (!occupant) {
        reachable.push({ col: nc, row: nr, dist: nextDist });
      }
    }
  }

  reachable.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));
  return reachable;
}

/**
 * Returns alive enemy units orthogonally adjacent (Manhattan distance === 1) to unit.
 */
export function getAdjacentEnemies(units, unit) {
  if (!isAlive(unit) || !Array.isArray(units)) {
    return [];
  }
  return units.filter(
    (other) =>
      isAlive(other) &&
      other.team !== unit.team &&
      manhattan(unit.col, unit.row, other.col, other.row) === 1
  );
}

/**
 * Computes the 1-step retreat cell for attacker after 5 consecutive draws.
 * Priority: empty adjacent cell furthest from defender (directly away first),
 * fallback to other empty adjacent cell, or null if all 4 directions are blocked.
 * @returns {{col: number, row: number} | null}
 */
export function computeRetreatCell(units, attacker, defender) {
  if (!isAlive(attacker) || !defender || !inGrid(attacker.col, attacker.row)) {
    return null;
  }

  const attackerUid = getUnitUid(attacker);
  const occupied = new Set();
  if (Array.isArray(units)) {
    for (const u of units) {
      if (isAlive(u) && getUnitUid(u) !== attackerUid) {
        occupied.add(`${u.col},${u.row}`);
      }
    }
  }

  const candidates = [];
  for (const { dc, dr } of CARDINAL_DIRS) {
    const nc = attacker.col + dc;
    const nr = attacker.row + dr;
    if (!inGrid(nc, nr)) {
      continue;
    }
    if (occupied.has(`${nc},${nr}`)) {
      continue;
    }
    const distSq = (nc - defender.col) ** 2 + (nr - defender.row) ** 2;
    candidates.push({ col: nc, row: nr, distSq });
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => {
    // 1. Further from defender first (directly opposite = 4 > perpendicular = 2)
    if (b.distSq !== a.distSq) {
      return b.distSq - a.distSq;
    }
    // 2. Prefer retreating toward own backline
    if (attacker.team === "ally" && a.col !== b.col) {
      return a.col - b.col;
    }
    if (attacker.team === "enemy" && a.col !== b.col) {
      return b.col - a.col;
    }
    // 3. Closer to vertical center row (2)
    const aCenter = Math.abs(a.row - 2);
    const bCenter = Math.abs(b.row - 2);
    if (aCenter !== bCenter) {
      return aCenter - bCenter;
    }
    // 4. Deterministic fallback
    return a.row !== b.row ? a.row - b.row : a.col - b.col;
  });

  return { col: candidates[0].col, row: candidates[0].row };
}

/**
 * Evaluates current battle outcome.
 * @param {Array<object>} units
 * @param {{afterFiveDraws?: boolean, drawStreak?: number}} [opts]
 * @returns {"ongoing"|"victory"|"defeat"|"ryuko_aiutsu"}
 */
export function checkBattleOutcome(units, opts = {}) {
  const list = Array.isArray(units) ? units : [];
  const aliveAllies = list.filter((u) => isAlive(u) && u.team === "ally");
  const aliveEnemies = list.filter((u) => isAlive(u) && u.team === "enemy");

  if (aliveAllies.length === 0) {
    return "defeat";
  }
  if (aliveEnemies.length === 0) {
    return "victory";
  }

  const isAfterFiveDraws =
    opts?.afterFiveDraws === true ||
    opts?.afterMaxDraws === true ||
    Number(opts?.drawStreak) >= MAX_DRAW_STREAK;

  if (isAfterFiveDraws) {
    const allAliveHorses =
      aliveAllies.every((u) => getUnitType(u) === "horse") &&
      aliveEnemies.every((u) => getUnitType(u) === "horse");
    if (allAliveHorses) {
      return "ryuko_aiutsu";
    }
  }

  return "ongoing";
}

function defaultScheduleFn(callback, delayMs, signal) {
  if (signal?.aborted) {
    return () => {};
  }
  let fired = false;
  const onAbort = () => {
    if (!fired) {
      fired = true;
      clearTimeout(timerId);
    }
  };
  const timerId = setTimeout(() => {
    if (fired || signal?.aborted) {
      return;
    }
    fired = true;
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    callback();
  }, Math.max(0, Number(delayMs) || 0));

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  return () => {
    if (!fired) {
      fired = true;
      clearTimeout(timerId);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };
}

function normalizeSkinList(skins) {
  if (!Array.isArray(skins)) {
    return [];
  }
  return skins
    .filter((s) => s && typeof s === "object")
    .map((s) => ({
      id: typeof s.id === "string" ? s.id : "",
      file: typeof s.file === "string" ? s.file : null,
      is_mounted: Boolean(s.is_mounted),
      dismount_sprite_id: typeof s.dismount_sprite_id === "string" ? s.dismount_sprite_id : null,
      mount_unit_id: typeof s.mount_unit_id === "string" ? s.mount_unit_id : null,
    }));
}

function createUnitInstance(desc, team, index, defaultCol, defaultRow, lifeBonus) {
  if (!desc || typeof desc !== "object") {
    throw new TypeError(`Invalid unit descriptor at ${team}[${index}]`);
  }

  const uid =
    typeof desc.uid === "string" && desc.uid.length > 0 ? desc.uid : `${team}_${index}`;
  const characterId = String(desc.characterId ?? desc.character_id ?? desc.id ?? uid);
  const name = String(desc.name ?? desc.names?.ja ?? characterId);
  const skins = normalizeSkinList(desc.skins);

  const requestedSkinId = desc.skinId ?? desc.skin_id ?? desc.skin?.id ?? null;
  const matchedSkin =
    desc.skin && typeof desc.skin === "object"
      ? desc.skin
      : requestedSkinId
        ? skins.find((s) => s.id === requestedSkinId) ?? null
        : skins[0] ?? null;

  const skinId = requestedSkinId ?? matchedSkin?.id ?? null;
  const spriteFile = desc.spriteFile ?? desc.sprite_file ?? matchedSkin?.file ?? null;
  const isMounted = Boolean(
    desc.isMounted ?? desc.is_mounted ?? matchedSkin?.is_mounted ?? false
  );
  const dismountSpriteId =
    desc.dismountSpriteId ??
    desc.dismount_sprite_id ??
    matchedSkin?.dismount_sprite_id ??
    null;
  const mountUnitId =
    desc.mountUnitId ?? desc.mount_unit_id ?? matchedSkin?.mount_unit_id ?? null;

  const rawUnitType = desc.unitType ?? desc.unit_type ?? desc.battle?.unit_type ?? "human";
  const baseUnitType = VALID_UNIT_TYPES.has(rawUnitType) ? rawUnitType : "human";
  const baseLife = Math.max(1, Math.trunc(Number(desc.life ?? desc.battle?.life ?? 1) || 1));
  const baseMove = Math.max(1, Math.trunc(Number(desc.move ?? desc.battle?.move ?? 2) || 2));
  const bonus = team === "ally" ? Math.max(0, Math.trunc(Number(lifeBonus) || 0)) : 0;

  const unitType = isMounted ? "human" : baseUnitType;
  const life = (isMounted ? 2 : baseLife) + bonus;
  const move = isMounted ? 3 : baseMove;

  const col =
    Number.isInteger(desc.col) && desc.col >= 0 && desc.col < GRID_COLS
      ? desc.col
      : defaultCol;
  const row =
    Number.isInteger(desc.row) && desc.row >= 0 && desc.row < GRID_ROWS
      ? desc.row
      : defaultRow;

  return {
    uid,
    characterId,
    name,
    team,
    unitType,
    unit_type: unitType,
    allowedHands: [...UNIT_ALLOWED_HANDS[unitType]],
    life,
    maxLife: life,
    baseLife,
    move,
    baseMove,
    col,
    row,
    alive: true,
    mounted: isMounted,
    skinId,
    spriteFile,
    dismountSpriteId,
    mountUnitId,
    _skins: skins,
  };
}

function cloneUnitPublic(unit) {
  if (!unit) {
    return null;
  }
  return {
    uid: unit.uid,
    characterId: unit.characterId,
    name: unit.name,
    team: unit.team,
    unitType: unit.unitType,
    unit_type: unit.unitType,
    allowedHands: [...unit.allowedHands],
    life: unit.life,
    maxLife: unit.maxLife,
    baseLife: unit.baseLife,
    move: unit.move,
    baseMove: unit.baseMove,
    col: unit.col,
    row: unit.row,
    alive: unit.alive,
    mounted: unit.mounted,
    skinId: unit.skinId,
    spriteFile: unit.spriteFile,
    dismountSpriteId: unit.dismountSpriteId,
    mountUnitId: unit.mountUnitId,
  };
}

export class BattleEngine {
  constructor(config = {}) {
    if (!config || typeof config !== "object") {
      throw new TypeError("BattleEngine config must be an object");
    }

    const allies = Array.isArray(config.allies) ? config.allies : [];
    const enemies = Array.isArray(config.enemies) ? config.enemies : [];
    if (allies.length < 1 || allies.length > 5) {
      throw new RangeError(`allies count must be 1..5, got ${allies.length}`);
    }
    if (enemies.length < 1 || enemies.length > 5) {
      throw new RangeError(`enemies count must be 1..5, got ${enemies.length}`);
    }

    this.allyMode =
      config.allyMode === "smart" || config.allyMode === "not_smart"
        ? config.allyMode
        : "manual";
    this.enemyMode = config.enemyMode === "not_smart" ? "not_smart" : "smart";

    this._rng = typeof config.rng === "function" ? config.rng : Math.random;
    this._scheduleFn =
      typeof config.scheduleFn === "function" ? config.scheduleFn : defaultScheduleFn;
    this._timings = {
      jan: config.timings?.jan ?? JANKEN_TIMINGS_MS.jan,
      ken: config.timings?.ken ?? JANKEN_TIMINGS_MS.ken,
      pon: config.timings?.pon ?? JANKEN_TIMINGS_MS.pon,
      reveal: config.timings?.reveal ?? JANKEN_TIMINGS_MS.reveal,
    };
    this._autoTimings = config.autoTimings
      ? {
          jan: config.autoTimings.jan ?? this._timings.jan,
          ken: config.autoTimings.ken ?? this._timings.ken,
          pon: config.autoTimings.pon ?? this._timings.pon,
          reveal: config.autoTimings.reveal ?? this._timings.reveal,
        }
      : null;

    this._onBeforeDamage =
      typeof config.onBeforeDamage === "function" ? config.onBeforeDamage : null;
    this._onBattleEvent =
      typeof config.onBattleEvent === "function" ? config.onBattleEvent : null;
    this._onStateChange =
      typeof config.onStateChange === "function" ? config.onStateChange : null;

    const lifeBonus = Math.max(0, Math.trunc(Number(config.allyLifeBonus) || 0));
    const allyRows = INITIAL_ROWS_BY_COUNT[allies.length];
    const enemyRows = INITIAL_ROWS_BY_COUNT[enemies.length];

    this.units = [
      ...allies.map((desc, idx) =>
        createUnitInstance(desc, "ally", idx, 0, allyRows[idx], lifeBonus)
      ),
      ...enemies.map((desc, idx) =>
        createUnitInstance(desc, "enemy", idx, GRID_COLS - 1, enemyRows[idx], 0)
      ),
    ];

    this.phase = "idle";
    this.outcome = "ongoing";
    this.turnNumber = 0;
    this.turnQueue = [];
    this.queueIndex = 0;
    this.activeUid = null;
    this.targetCandidates = [];
    this.janken = null;

    this._actionToken = 0;
    this._inputLocked = false;
    this._aborted = false;
    this._destroyed = false;
    this._abortController = new AbortController();
    this._pendingCancels = new Set();
  }

  _findUnit(uid) {
    return this.units.find((u) => u.uid === uid) ?? null;
  }

  _getAiModeForTeam(team) {
    if (team === "enemy") {
      return this.enemyMode;
    }
    return this.allyMode === "not_smart" ? "not_smart" : "smart";
  }

  _isTeamAiControlled(team) {
    if (team === "enemy") {
      return true;
    }
    return this.allyMode !== "manual";
  }

  _emitEvent(type, payload = {}) {
    if (this._destroyed || typeof this._onBattleEvent !== "function") {
      return;
    }
    this._onBattleEvent({
      type,
      turnNumber: this.turnNumber,
      ...payload,
    });
  }

  _notifyState() {
    if (this._destroyed || typeof this._onStateChange !== "function") {
      return;
    }
    this._onStateChange(this.getSnapshot());
  }

  _clearPendingTimers() {
    for (const cancel of this._pendingCancels) {
      try {
        if (typeof cancel === "function") {
          cancel();
        }
      } catch {
        // Ignore cancel cleanup errors
      }
    }
    this._pendingCancels.clear();
  }

  _schedule(fn, delayMs, token) {
    const signal = this._abortController.signal;
    if (signal.aborted || this._aborted || token !== this._actionToken) {
      return;
    }
    let cancelHandle = null;
    const wrapped = () => {
      if (cancelHandle) {
        this._pendingCancels.delete(cancelHandle);
      }
      if (signal.aborted || this._aborted || this._destroyed || token !== this._actionToken) {
        return;
      }
      fn();
    };
    const ret = this._scheduleFn(wrapped, delayMs, signal);
    if (typeof ret === "function") {
      cancelHandle = ret;
      this._pendingCancels.add(cancelHandle);
    }
  }

  start() {
    if (this._destroyed) {
      throw new Error("Cannot start a destroyed BattleEngine");
    }
    this._clearPendingTimers();
    this._abortController.abort();
    this._abortController = new AbortController();
    this._aborted = false;
    this._inputLocked = false;
    this._actionToken += 1;

    this.outcome = "ongoing";
    this.turnNumber = 1;
    this.turnQueue = buildTurnQueue(this.units, this._rng);
    this.queueIndex = 0;
    this.activeUid = null;
    this.targetCandidates = [];
    this.janken = null;

    this._emitEvent("battle_start", {
      queue: [...this.turnQueue],
      units: this.units.map(cloneUnitPublic),
    });
    this._emitEvent("turn_start", {
      queue: [...this.turnQueue],
    });

    this._advanceToNextUnit();
    return this.getSnapshot();
  }

  abort() {
    if (this._aborted) {
      return;
    }
    this._actionToken += 1;
    this._aborted = true;
    this._inputLocked = false;
    this.phase = "aborted";
    this._abortController.abort();
    this._clearPendingTimers();
    this._emitEvent("battle_aborted", {});
    this._notifyState();
  }

  destroy() {
    this.abort();
    this._destroyed = true;
    this._onBeforeDamage = null;
    this._onBattleEvent = null;
    this._onStateChange = null;
  }

  getSnapshot() {
    return {
      phase: this.phase,
      outcome: this.outcome,
      turnNumber: this.turnNumber,
      activeUid: this.activeUid,
      turnQueue: [...this.turnQueue],
      queueIndex: this.queueIndex,
      allyMode: this.allyMode,
      enemyMode: this.enemyMode,
      inputLocked: this._inputLocked,
      actionToken: this._actionToken,
      targetCandidates: [...this.targetCandidates],
      units: this.units.map(cloneUnitPublic),
      janken: this.janken ? { ...this.janken } : null,
    };
  }

  getActiveUnit() {
    return cloneUnitPublic(this._findUnit(this.activeUid));
  }

  getReachableCellsForActive() {
    if (this.phase !== "select_move" || this._inputLocked || this._aborted) {
      return [];
    }
    const active = this._findUnit(this.activeUid);
    if (!active) {
      return [];
    }
    return getReachableCells(this.units, active);
  }

  _finishBattle(outcome) {
    this.outcome = outcome;
    this.phase = "ended";
    this._inputLocked = false;
    this.activeUid = null;
    this.targetCandidates = [];
    this._emitEvent("battle_ended", {
      outcome,
      units: this.units.map(cloneUnitPublic),
    });
    this._notifyState();
  }

  _advanceToNextUnit() {
    const immediateOutcome = checkBattleOutcome(this.units);
    if (immediateOutcome !== "ongoing") {
      this._finishBattle(immediateOutcome);
      return;
    }

    let safetyRounds = 0;
    while (safetyRounds < 3) {
      while (this.queueIndex < this.turnQueue.length) {
        const uid = this.turnQueue[this.queueIndex];
        this.queueIndex += 1;
        const unit = this._findUnit(uid);
        if (isAlive(unit)) {
          this.activeUid = unit.uid;
          this.phase = "select_move";
          this.targetCandidates = [];
          this.janken = null;
          this._emitEvent("unit_turn_start", {
            uid: unit.uid,
            team: unit.team,
          });
          this._notifyState();
          return;
        }
        this._emitEvent("unit_turn_skipped", { uid });
      }

      // Queue exhausted -> start next turn
      this.turnNumber += 1;
      this.turnQueue = buildTurnQueue(this.units, this._rng);
      this.queueIndex = 0;
      safetyRounds += 1;
      this._emitEvent("turn_start", {
        queue: [...this.turnQueue],
      });
    }
  }

  _completeUnitTurn() {
    this.targetCandidates = [];
    this.janken = null;
    this._advanceToNextUnit();
  }

  _startJanken(attacker, defender) {
    const humanControlledUid =
      this.allyMode === "manual"
        ? attacker.team === "ally"
          ? attacker.uid
          : defender.uid
        : null;

    this.janken = {
      attackerUid: attacker.uid,
      defenderUid: defender.uid,
      humanControlledUid,
      drawStreak: 0,
      stage: "select",
      attackerHand: null,
      defenderHand: null,
      handsVisible: false,
      lastRoundResult: null,
    };
    this.phase = "select_hand";
    this.targetCandidates = [];

    this._emitEvent("janken_start", {
      attackerUid: attacker.uid,
      defenderUid: defender.uid,
      humanControlledUid,
      drawStreak: 0,
    });
    this._notifyState();
  }

  moveActiveUnit(col, row) {
    if (this._aborted || this.phase === "ended") {
      return { ok: false, reason: "battle_not_active" };
    }
    if (this._inputLocked) {
      return { ok: false, reason: "input_locked" };
    }
    if (this.phase !== "select_move") {
      return { ok: false, reason: "invalid_phase" };
    }

    const active = this._findUnit(this.activeUid);
    if (!isAlive(active)) {
      return { ok: false, reason: "no_active_unit" };
    }

    const reachable = getReachableCells(this.units, active);
    const canReach = reachable.some((c) => c.col === col && c.row === row);
    if (!canReach) {
      return { ok: false, reason: "unreachable" };
    }

    const from = { col: active.col, row: active.row };
    active.col = col;
    active.row = row;

    this._emitEvent("unit_moved", {
      uid: active.uid,
      from,
      to: { col, row },
    });

    const adjEnemies = getAdjacentEnemies(this.units, active);
    if (adjEnemies.length === 0) {
      this._completeUnitTurn();
    } else if (adjEnemies.length === 1) {
      this._startJanken(active, adjEnemies[0]);
    } else {
      this.phase = "select_target";
      this.targetCandidates = adjEnemies.map((u) => u.uid);
      this._emitEvent("target_selection_required", {
        attackerUid: active.uid,
        candidates: [...this.targetCandidates],
      });
      this._notifyState();
    }

    return { ok: true, phase: this.phase, snapshot: this.getSnapshot() };
  }

  waitActiveUnit() {
    if (this._aborted || this.phase === "ended") {
      return { ok: false, reason: "battle_not_active" };
    }
    if (this._inputLocked) {
      return { ok: false, reason: "input_locked" };
    }
    if (this.phase !== "select_move" && this.phase !== "select_target") {
      return { ok: false, reason: "invalid_phase" };
    }

    const active = this._findUnit(this.activeUid);
    if (!isAlive(active)) {
      return { ok: false, reason: "no_active_unit" };
    }

    this._emitEvent("unit_waited", { uid: active.uid });
    this._completeUnitTurn();
    return { ok: true, phase: this.phase, snapshot: this.getSnapshot() };
  }

  selectTarget(targetUid) {
    if (this._aborted || this.phase === "ended") {
      return { ok: false, reason: "battle_not_active" };
    }
    if (this._inputLocked) {
      return { ok: false, reason: "input_locked" };
    }
    if (this.phase !== "select_target") {
      return { ok: false, reason: "invalid_phase" };
    }
    if (!this.targetCandidates.includes(targetUid)) {
      return { ok: false, reason: "invalid_target" };
    }

    const attacker = this._findUnit(this.activeUid);
    const defender = this._findUnit(targetUid);
    if (!isAlive(attacker) || !isAlive(defender)) {
      return { ok: false, reason: "invalid_target" };
    }

    this._startJanken(attacker, defender);
    return { ok: true, phase: this.phase, snapshot: this.getSnapshot() };
  }

  submitHand(hand) {
    if (this._aborted || this.phase === "ended") {
      return { ok: false, reason: "battle_not_active" };
    }
    if (this._inputLocked) {
      return { ok: false, reason: "input_locked" };
    }
    if (this.phase !== "select_hand" || !this.janken) {
      return { ok: false, reason: "invalid_phase" };
    }
    if (!VALID_HAND_SET.has(hand)) {
      return { ok: false, reason: "invalid_hand" };
    }

    const attacker = this._findUnit(this.janken.attackerUid);
    const defender = this._findUnit(this.janken.defenderUid);
    if (!isAlive(attacker) || !isAlive(defender)) {
      return { ok: false, reason: "invalid_units" };
    }

    const controlled =
      this.janken.humanControlledUid
        ? this._findUnit(this.janken.humanControlledUid)
        : attacker;

    const allowed = getAllowedHandsForUnit(controlled);
    if (!allowed.includes(hand)) {
      return { ok: false, reason: "disallowed_hand" };
    }

    let attackerHand;
    let defenderHand;
    if (controlled.uid === attacker.uid) {
      attackerHand = hand;
      defenderHand = chooseAiHand(
        defender,
        attacker,
        this._getAiModeForTeam(defender.team),
        this._rng
      );
    } else {
      defenderHand = hand;
      attackerHand = chooseAiHand(
        attacker,
        defender,
        this._getAiModeForTeam(attacker.team),
        this._rng
      );
    }

    const token = this._runJankenSequence(attackerHand, defenderHand);
    return { ok: true, token, phase: this.phase, snapshot: this.getSnapshot() };
  }

  _runJankenSequence(attackerHand, defenderHand) {
    this._clearPendingTimers();
    this._actionToken += 1;
    const token = this._actionToken;
    this._inputLocked = true;
    this.phase = "janken_anim";

    const isFullAuto = this.allyMode !== "manual";
    const timings = isFullAuto && this._autoTimings ? this._autoTimings : this._timings;

    this.janken = {
      ...this.janken,
      stage: "jan",
      attackerHand: null,
      defenderHand: null,
      handsVisible: false,
    };
    this._emitEvent("janken_stage", {
      stage: "jan",
      token,
      attackerUid: this.janken.attackerUid,
      defenderUid: this.janken.defenderUid,
      drawStreak: this.janken.drawStreak,
    });
    this._notifyState();

    this._schedule(() => {
      if (!this.janken) {
        return;
      }
      this.janken = { ...this.janken, stage: "ken" };
      this._emitEvent("janken_stage", {
        stage: "ken",
        token,
        attackerUid: this.janken.attackerUid,
        defenderUid: this.janken.defenderUid,
        drawStreak: this.janken.drawStreak,
      });
      this._notifyState();

      this._schedule(() => {
        if (!this.janken) {
          return;
        }
        this.janken = {
          ...this.janken,
          stage: "pon",
          attackerHand,
          defenderHand,
          handsVisible: true,
        };
        this._emitEvent("janken_stage", {
          stage: "pon",
          token,
          attackerUid: this.janken.attackerUid,
          defenderUid: this.janken.defenderUid,
          attackerHand,
          defenderHand,
          drawStreak: this.janken.drawStreak,
        });
        this._notifyState();

        this._schedule(() => {
          this._resolveJankenRound(attackerHand, defenderHand, token);
        }, timings.pon, token);
      }, timings.ken, token);
    }, timings.jan, token);

    return token;
  }

  _resolveJankenRound(attackerHand, defenderHand, token) {
    if (this._aborted || this._destroyed || token !== this._actionToken || !this.janken) {
      return;
    }

    this._inputLocked = false;
    const attacker = this._findUnit(this.janken.attackerUid);
    const defender = this._findUnit(this.janken.defenderUid);
    if (!isAlive(attacker) || !isAlive(defender)) {
      this._completeUnitTurn();
      return;
    }

    const result = judgeJanken(attackerHand, defenderHand);
    this.janken = {
      ...this.janken,
      stage: "reveal",
      attackerHand,
      defenderHand,
      handsVisible: true,
      lastRoundResult: result,
    };

    this._emitEvent("janken_reveal", {
      token,
      attackerUid: attacker.uid,
      defenderUid: defender.uid,
      attackerHand,
      defenderHand,
      result,
      drawStreak: this.janken.drawStreak,
    });

    if (result === "draw") {
      const nextStreak = this.janken.drawStreak + 1;
      this.janken = { ...this.janken, drawStreak: nextStreak };

      if (nextStreak < MAX_DRAW_STREAK) {
        this.phase = "select_hand";
        this.janken = { ...this.janken, stage: "select" };
        this._emitEvent("janken_draw", {
          attackerUid: attacker.uid,
          defenderUid: defender.uid,
          drawStreak: nextStreak,
          isMaxDraws: false,
        });
        this._notifyState();
        return;
      }

      // 5 consecutive draws -> attacker retreats 1 step (or stays if 4-way blocked)
      const from = { col: attacker.col, row: attacker.row };
      const retreatCell = computeRetreatCell(this.units, attacker, defender);
      if (retreatCell) {
        attacker.col = retreatCell.col;
        attacker.row = retreatCell.row;
      }

      this._emitEvent("unit_retreated", {
        uid: attacker.uid,
        from,
        to: retreatCell ?? from,
        blocked: retreatCell === null,
      });
      this._emitEvent("janken_draw", {
        attackerUid: attacker.uid,
        defenderUid: defender.uid,
        drawStreak: nextStreak,
        isMaxDraws: true,
        retreatedTo: retreatCell,
      });

      const outcome = checkBattleOutcome(this.units, { afterFiveDraws: true });
      if (outcome !== "ongoing") {
        this._finishBattle(outcome);
        return;
      }

      this._completeUnitTurn();
      return;
    }

    const winner = result === "win" ? attacker : defender;
    const loser = result === "win" ? defender : attacker;

    let hookDecision = { cancelDamage: false };
    if (typeof this._onBeforeDamage === "function") {
      const res = this._onBeforeDamage({
        winnerUid: winner.uid,
        loserUid: loser.uid,
        winner: cloneUnitPublic(winner),
        loser: cloneUnitPublic(loser),
        attackerUid: attacker.uid,
        defenderUid: defender.uid,
        attackerHand,
        defenderHand,
        damage: 1,
        turnNumber: this.turnNumber,
      });
      if (res && typeof res === "object") {
        hookDecision = res;
      }
    }

    if (hookDecision.cancelDamage === true) {
      this._emitEvent("damage_cancelled", {
        winnerUid: winner.uid,
        loserUid: loser.uid,
        reason: hookDecision.reason ?? null,
      });
      this._completeUnitTurn();
      return;
    }

    loser.life = Math.max(0, loser.life - 1);
    let dismounted = false;
    let defeated = false;

    if (loser.life <= 0) {
      loser.alive = false;
      defeated = true;
    } else if (loser.mounted) {
      loser.mounted = false;
      loser.move = loser.baseMove;
      if (loser.dismountSpriteId) {
        loser.skinId = loser.dismountSpriteId;
        const dismountSkin = loser._skins.find((s) => s.id === loser.dismountSpriteId);
        if (dismountSkin?.file) {
          loser.spriteFile = dismountSkin.file;
        }
      }
      dismounted = true;
    }

    this._emitEvent("damage_applied", {
      winnerUid: winner.uid,
      loserUid: loser.uid,
      remainingLife: loser.life,
      dismounted,
      defeated,
    });

    if (dismounted) {
      this._emitEvent("unit_dismounted", {
        uid: loser.uid,
        skinId: loser.skinId,
        spriteFile: loser.spriteFile,
        move: loser.move,
        life: loser.life,
      });
    }

    if (defeated) {
      this._emitEvent("unit_defeated", {
        uid: loser.uid,
        byUid: winner.uid,
      });
    }

    const outcome = checkBattleOutcome(this.units);
    if (outcome !== "ongoing") {
      this._finishBattle(outcome);
      return;
    }

    this._completeUnitTurn();
  }

  _scoreTargetForSmartAi(attacker, target) {
    let score = 0;
    const allowed = getAllowedHandsForUnit(attacker);
    if (target.unitType === "horse" && allowed.includes("rock")) {
      score += 100;
    } else if (target.unitType === "dog_cat" && allowed.includes("paper")) {
      score += 50;
    }
    // Prefer finishing lower-life enemies
    score += Math.max(0, 10 - target.life) * 5;
    return score;
  }

  _pickAiTarget(attacker, candidateUids) {
    const mode = this._getAiModeForTeam(attacker.team);
    const candidates = candidateUids
      .map((uid) => this._findUnit(uid))
      .filter((u) => isAlive(u));
    if (candidates.length === 0) {
      return null;
    }
    if (mode !== "smart") {
      return candidates[randomIndex(candidates.length, this._rng)].uid;
    }

    let bestScore = -Infinity;
    let bestList = [];
    for (const target of candidates) {
      const s = this._scoreTargetForSmartAi(attacker, target);
      if (s > bestScore) {
        bestScore = s;
        bestList = [target];
      } else if (s === bestScore) {
        bestList.push(target);
      }
    }
    return bestList[randomIndex(bestList.length, this._rng)].uid;
  }

  _pickAiDestination(active) {
    const reachable = getReachableCells(this.units, active);
    if (reachable.length === 0) {
      return { col: active.col, row: active.row };
    }
    const enemies = this.units.filter((u) => isAlive(u) && u.team !== active.team);
    if (enemies.length === 0) {
      return reachable[0];
    }

    const mode = this._getAiModeForTeam(active.team);
    const attackingCells = [];
    for (const cell of reachable) {
      const adj = enemies.filter((e) => manhattan(cell.col, cell.row, e.col, e.row) === 1);
      if (adj.length > 0) {
        const bestTargetScore = Math.max(
          ...adj.map((e) => this._scoreTargetForSmartAi(active, e))
        );
        attackingCells.push({ cell, bestTargetScore });
      }
    }

    if (attackingCells.length > 0) {
      if (mode !== "smart") {
        return attackingCells[randomIndex(attackingCells.length, this._rng)].cell;
      }
      let bestScore = -Infinity;
      let bestCells = [];
      for (const item of attackingCells) {
        if (item.bestTargetScore > bestScore) {
          bestScore = item.bestTargetScore;
          bestCells = [item.cell];
        } else if (item.bestTargetScore === bestScore) {
          bestCells.push(item.cell);
        }
      }
      return bestCells[randomIndex(bestCells.length, this._rng)];
    }

    // Cannot engage this turn: advance toward nearest enemy
    let minDist = Infinity;
    let closestCells = [];
    for (const cell of reachable) {
      const d = Math.min(...enemies.map((e) => manhattan(cell.col, cell.row, e.col, e.row)));
      if (d < minDist) {
        minDist = d;
        closestCells = [cell];
      } else if (d === minDist) {
        closestCells.push(cell);
      }
    }
    return closestCells[randomIndex(closestCells.length, this._rng)];
  }

  stepAiTurn() {
    if (this._aborted || this.phase === "ended" || this.phase === "idle") {
      return { ok: false, reason: "battle_not_active" };
    }
    if (this._inputLocked || this.phase === "janken_anim") {
      return { ok: false, reason: "input_locked" };
    }

    if (this.phase === "select_hand" && this.janken) {
      if (this.janken.humanControlledUid !== null) {
        return { ok: false, reason: "awaiting_human_hand" };
      }
      const attacker = this._findUnit(this.janken.attackerUid);
      const defender = this._findUnit(this.janken.defenderUid);
      if (!isAlive(attacker) || !isAlive(defender)) {
        this._completeUnitTurn();
        return { ok: true, action: "skip_invalid_janken", snapshot: this.getSnapshot() };
      }
      const attackerHand = chooseAiHand(
        attacker,
        defender,
        this._getAiModeForTeam(attacker.team),
        this._rng
      );
      const defenderHand = chooseAiHand(
        defender,
        attacker,
        this._getAiModeForTeam(defender.team),
        this._rng
      );
      const token = this._runJankenSequence(attackerHand, defenderHand);
      return { ok: true, action: "ai_janken", token, snapshot: this.getSnapshot() };
    }

    const active = this._findUnit(this.activeUid);
    if (!isAlive(active)) {
      return { ok: false, reason: "no_active_unit" };
    }
    if (!this._isTeamAiControlled(active.team)) {
      return { ok: false, reason: "awaiting_human_action" };
    }

    if (this.phase === "select_target") {
      const targetUid = this._pickAiTarget(active, this.targetCandidates);
      if (!targetUid) {
        return this.waitActiveUnit();
      }
      const res = this.selectTarget(targetUid);
      return { ...res, action: "ai_select_target", targetUid };
    }

    if (this.phase === "select_move") {
      const dest = this._pickAiDestination(active);
      const moveRes = this.moveActiveUnit(dest.col, dest.row);
      if (!moveRes.ok) {
        return moveRes;
      }
      if (this.phase === "select_target") {
        const targetUid = this._pickAiTarget(active, this.targetCandidates);
        if (targetUid) {
          this.selectTarget(targetUid);
        }
      }
      return {
        ok: true,
        action: "ai_move",
        to: { col: dest.col, row: dest.row },
        phase: this.phase,
        snapshot: this.getSnapshot(),
      };
    }

    return { ok: false, reason: "invalid_phase" };
  }
}
