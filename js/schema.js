/**
 * Schema validation, safe JSON parsing, and URL/category normalization
 * for character.json v1.1 and application dictionaries.
 */

export const ALLOWED_MYMAPS_HOSTS = Object.freeze([
  "www.google.com",
  "maps.google.com",
  "google.com",
  "www.google.co.jp",
  "maps.app.goo.gl",
  "earth.google.com",
]);

const ALLOWED_MYMAPS_HOST_SET = new Set(ALLOWED_MYMAPS_HOSTS);
const MAPS_PATH_REQUIRED_HOSTS = new Set([
  "google.com",
  "www.google.com",
  "www.google.co.jp",
]);

export const MAX_SECTION_ITEMS = 500;
export const MAX_TEXT_FIELD_LEN = 50000;
export const MAX_MYMAPS_URL_LEN = 4096;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const CHAR_ID_RE = /^[a-z0-9_]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SPRITE_PATH_RE = /^sprites\/(?!\.)[^/\\]+\.png$/;
const AUDIO_PATH_RE = /^audio\/(?!\.)[^/\\]+\.mp3$/;

export const CATEGORY_LABELS = Object.freeze(
  Object.assign(Object.create(null), {
    fact: "史実",
    theory: "諸説",
    fiction: "創作",
  })
);

export const UNIT_TYPE_HANDS = Object.freeze(
  Object.assign(Object.create(null), {
    human: Object.freeze(["rock", "scissors", "paper"]),
    horse: Object.freeze(["scissors"]),
    dog_cat: Object.freeze(["rock", "paper"]),
  })
);

/**
 * Create a prototype-less dictionary to prevent prototype pollution.
 * Optionally copies safe own enumerable entries from an initial object.
 */
export function createSafeDict(initial) {
  const dict = Object.create(null);
  if (initial && typeof initial === "object" && !Array.isArray(initial)) {
    for (const key of Object.keys(initial)) {
      if (!DANGEROUS_KEYS.has(key)) {
        dict[key] = initial[key];
      }
    }
  }
  return dict;
}

/**
 * Parse JSON while stripping __proto__, constructor, and prototype keys.
 */
export function safeJsonParse(text) {
  if (typeof text !== "string") {
    throw new TypeError("JSONパース対象は文字列である必要があります");
  }
  if (text.length > 0 && text.charCodeAt(0) === 0xfeff) {
    throw new SyntaxError("JSONはUTF-8（BOMなし）である必要があります");
  }
  return JSON.parse(text, (key, value) => {
    if (DANGEROUS_KEYS.has(key)) {
      return undefined;
    }
    return value;
  });
}

/**
 * Strictly validate a Google My Maps URL (HTTPS only, empty userinfo, allowed host).
 * Returns the normalized URL string, or throws an Error on violation.
 */
export function validateMyMapsUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw new Error("マイマップURLは文字列である必要があります");
  }
  if (rawUrl.length > MAX_MYMAPS_URL_LEN) {
    throw new Error(
      `マイマップURLが長すぎます（上限${MAX_MYMAPS_URL_LEN}文字）`
    );
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("マイマップURLが空です");
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("マイマップURLに制御文字は使用できません");
  }
  if (/^https:\/\/[^/?#]*@/i.test(trimmed)) {
    throw new Error("マイマップURLに認証情報（userinfo）は含められません");
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error("マイマップURLの形式が不正です");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("マイマップURLは https:// のみ許可されています");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("マイマップURLに認証情報（userinfo）は含められません");
  }
  if (parsed.port !== "") {
    throw new Error("マイマップURLにポート番号指定は許可されていません");
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_MYMAPS_HOST_SET.has(host)) {
    throw new Error(`許可されていないマイマップURLホストです: ${host}`);
  }

  const pathname = parsed.pathname;
  const collapsedPath = pathname.replace(/\/{2,}/g, "/");
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(collapsedPath);
  } catch (_) {
    throw new Error("マイマップURLのパスに不正なエンコードが含まれています");
  }
  const normalizedDecodedPath = decodedPath.replace(/\/{2,}/g, "/");
  if (
    normalizedDecodedPath.split("/").includes("..") ||
    normalizedDecodedPath.includes("%")
  ) {
    let doubleDecoded = normalizedDecodedPath;
    try {
      doubleDecoded = decodeURIComponent(normalizedDecodedPath).replace(/\/{2,}/g, "/");
    } catch (_) {
      throw new Error("マイマップURLのパスに不正な多重エンコードが含まれています");
    }
    const lowerDouble = doubleDecoded.toLowerCase();
    if (
      normalizedDecodedPath.split("/").includes("..") ||
      doubleDecoded.split("/").includes("..") ||
      lowerDouble.startsWith("/url") ||
      lowerDouble.startsWith("/local_url")
    ) {
      throw new Error("マイマップURLに不正なパス表現（.. / 多重エンコードリダイレクト）が含まれています");
    }
  }
  const lowerCollapsed = collapsedPath.toLowerCase();
  const lowerDecoded = normalizedDecodedPath.toLowerCase();
  if (
    lowerCollapsed.startsWith("/url") ||
    lowerCollapsed.startsWith("/local_url") ||
    lowerDecoded.startsWith("/url") ||
    lowerDecoded.startsWith("/local_url")
  ) {
    throw new Error(
      "マイマップURLにリダイレクトパス(/url, /local_url)は許可されていません"
    );
  }

  if (
    host === "maps.google.com" &&
    pathname !== "/" &&
    pathname !== "/maps" &&
    !pathname.startsWith("/maps/")
  ) {
    throw new Error(
      `マイマップURL(${host})のパスは / または /maps または /maps/ で始まる必要があります`
    );
  }
  if (
    MAPS_PATH_REQUIRED_HOSTS.has(host) &&
    pathname !== "/maps" &&
    !pathname.startsWith("/maps/")
  ) {
    throw new Error(
      `マイマップURL(${host})のパスは /maps または /maps/ で始まる必要があります`
    );
  }

  return parsed.href;
}

/**
 * Boolean wrapper around validateMyMapsUrl.
 */
export function isValidMyMapsUrl(rawUrl) {
  try {
    validateMyMapsUrl(rawUrl);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Normalize category values; unknown values safely fall back to "theory".
 */
export function normalizeCategory(cat) {
  if (typeof cat === "string") {
    const normalized = cat.trim().toLowerCase();
    if (
      normalized === "fact" ||
      normalized === "theory" ||
      normalized === "fiction"
    ) {
      return normalized;
    }
  }
  return "theory";
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function enforceTextLimit(value, fieldName) {
  if (value.length > MAX_TEXT_FIELD_LEN) {
    const label = fieldName || "テキストフィールド";
    throw new Error(
      `${label} の文字数が上限(${MAX_TEXT_FIELD_LEN}字)を超えています`
    );
  }
  return value;
}

function asOptionalString(value, fallback = "", fieldName = "") {
  if (typeof value !== "string") {
    return fallback;
  }
  return enforceTextLimit(value, fieldName);
}

function requireString(value, fieldName) {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} は文字列である必要があります`);
  }
  return enforceTextLimit(value, fieldName);
}

function requireNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${fieldName} は空でない文字列である必要があります`);
  }
  return enforceTextLimit(value, fieldName);
}

function asNullableNumber(value, fieldName) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${fieldName} は数値または null である必要があります`);
  }
  return value;
}

function validateSafeRelativeAsset(path, regex, fieldName) {
  if (typeof path !== "string" || path.length === 0) {
    throw new Error(`${fieldName} は空でない相対パスである必要があります`);
  }
  if (
    CONTROL_CHAR_RE.test(path) ||
    path.split("/").includes("..") ||
    path.includes("\\") ||
    path.startsWith("/") ||
    !regex.test(path)
  ) {
    throw new Error(`${fieldName} のパス形式が不正です: ${path}`);
  }
  return path;
}

function validateSectionArray(sections, key, itemValidator) {
  const rawList = sections[key];
  if (rawList === undefined || rawList === null) {
    return [];
  }
  if (!Array.isArray(rawList)) {
    throw new Error(`sections.${key} は配列である必要があります`);
  }
  if (rawList.length > MAX_SECTION_ITEMS) {
    throw new Error(
      `sections.${key} の件数が上限(${MAX_SECTION_ITEMS}件)を超えています`
    );
  }
  return rawList.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`sections.${key}[${idx}] はオブジェクトである必要があります`);
    }
    return itemValidator(item, idx);
  });
}

function validateEraTabs(rawTabs) {
  if (rawTabs === undefined || rawTabs === null) {
    return [];
  }
  if (!Array.isArray(rawTabs)) {
    throw new Error("era_tabs は配列である必要があります");
  }
  if (rawTabs.length > MAX_SECTION_ITEMS) {
    throw new Error(`era_tabs の件数が上限(${MAX_SECTION_ITEMS}件)を超えています`);
  }
  return rawTabs.map((tab, idx) => {
    if (!isPlainObject(tab)) {
      throw new Error(`era_tabs[${idx}] はオブジェクトである必要があります`);
    }
    const key = requireNonEmptyString(tab.key, `era_tabs[${idx}].key`);
    const label_ja = asOptionalString(tab.label_ja, key);
    const status = asOptionalString(tab.status, "active");
    let audio_full = null;
    if (typeof tab.audio_full === "string" && tab.audio_full.trim() !== "") {
      audio_full = validateSafeRelativeAsset(
        tab.audio_full.trim(),
        AUDIO_PATH_RE,
        `era_tabs[${idx}].audio_full`
      );
    } else if (tab.audio_full !== null && tab.audio_full !== undefined && tab.audio_full !== "") {
      throw new Error(`era_tabs[${idx}].audio_full の型が不正です`);
    }
    return { key, label_ja, status, audio_full };
  });
}

function validateSkins(rawSkins) {
  if (rawSkins === undefined || rawSkins === null) {
    return [];
  }
  if (!Array.isArray(rawSkins)) {
    throw new Error("skins は配列である必要があります");
  }
  if (rawSkins.length > MAX_SECTION_ITEMS) {
    throw new Error(`skins の件数が上限(${MAX_SECTION_ITEMS}件)を超えています`);
  }
  return rawSkins.map((skin, idx) => {
    if (!isPlainObject(skin)) {
      throw new Error(`skins[${idx}] はオブジェクトである必要があります`);
    }
    const id = requireNonEmptyString(skin.id, `skins[${idx}].id`);
    const file = validateSafeRelativeAsset(
      skin.file,
      SPRITE_PATH_RE,
      `skins[${idx}].file`
    );
    const dismount_sprite_id =
      typeof skin.dismount_sprite_id === "string" && skin.dismount_sprite_id.trim() !== ""
        ? skin.dismount_sprite_id.trim()
        : null;
    const mount_unit_id =
      typeof skin.mount_unit_id === "string" && skin.mount_unit_id.trim() !== ""
        ? skin.mount_unit_id.trim()
        : null;
    return {
      id,
      era_key: asOptionalString(skin.era_key, ""),
      label_ja: asOptionalString(skin.label_ja, id),
      gear_note_ja: asOptionalString(skin.gear_note_ja, ""),
      file,
      is_mounted: Boolean(skin.is_mounted),
      dismount_sprite_id,
      mount_unit_id,
    };
  });
}

function validateBattle(rawBattle) {
  if (!isPlainObject(rawBattle)) {
    throw new Error("battle はオブジェクトである必要があります");
  }
  const unit_type = rawBattle.unit_type;
  if (
    unit_type !== "human" &&
    unit_type !== "horse" &&
    unit_type !== "dog_cat"
  ) {
    throw new Error(
      `battle.unit_type は human / horse / dog_cat のいずれかである必要があります: ${String(unit_type)}`
    );
  }
  const life = rawBattle.life;
  if (!Number.isInteger(life) || life < 1 || life > 5) {
    throw new Error("battle.life は 1〜5 の整数である必要があります");
  }
  const move = rawBattle.move;
  if (!Number.isInteger(move) || move < 1 || move > 3) {
    throw new Error("battle.move は 1〜3 の整数である必要があります");
  }

  let v2_hooks = null;
  if (isPlainObject(rawBattle.v2_hooks)) {
    if (
      Array.isArray(rawBattle.v2_hooks.miracle_dodge_partners) &&
      rawBattle.v2_hooks.miracle_dodge_partners.length > MAX_SECTION_ITEMS
    ) {
      throw new Error(
        `battle.v2_hooks.miracle_dodge_partners の件数が上限(${MAX_SECTION_ITEMS}件)を超えています`
      );
    }
    if (
      Array.isArray(rawBattle.v2_hooks.quotes) &&
      rawBattle.v2_hooks.quotes.length > MAX_SECTION_ITEMS
    ) {
      throw new Error(
        `battle.v2_hooks.quotes の件数が上限(${MAX_SECTION_ITEMS}件)を超えています`
      );
    }
    const partners = Array.isArray(rawBattle.v2_hooks.miracle_dodge_partners)
      ? rawBattle.v2_hooks.miracle_dodge_partners.filter(
          (p) => typeof p === "string" && CHAR_ID_RE.test(p)
        )
      : [];
    const quotes = Array.isArray(rawBattle.v2_hooks.quotes)
      ? rawBattle.v2_hooks.quotes
          .filter((q) => isPlainObject(q))
          .map((q, idx) => ({
            trigger: asOptionalString(
              q.trigger,
              "",
              `battle.v2_hooks.quotes[${idx}].trigger`
            ),
            ja: asOptionalString(q.ja, "", `battle.v2_hooks.quotes[${idx}].ja`),
            category: normalizeCategory(q.category),
            source_tag: asOptionalString(
              q.source_tag,
              "",
              `battle.v2_hooks.quotes[${idx}].source_tag`
            ),
          }))
      : [];
    v2_hooks = { miracle_dodge_partners: partners, quotes };
  }

  return {
    unit_type,
    allowed_hands: [...UNIT_TYPE_HANDS[unit_type]],
    life,
    move,
    move_reason_ja: asOptionalString(rawBattle.move_reason_ja, ""),
    ...(v2_hooks ? { v2_hooks } : {}),
  };
}

function validateAudio(rawAudio) {
  if (rawAudio === undefined || rawAudio === null) {
    return { ja_short: null, ja_full: null };
  }
  if (!isPlainObject(rawAudio)) {
    throw new Error("audio はオブジェクトである必要があります");
  }
  const parseTrackPath = (val, field) => {
    if (val === undefined || val === null || val === "") {
      return null;
    }
    return validateSafeRelativeAsset(val, AUDIO_PATH_RE, field);
  };
  return {
    ja_short: parseTrackPath(rawAudio.ja_short, "audio.ja_short"),
    ja_full: parseTrackPath(rawAudio.ja_full, "audio.ja_full"),
  };
}

function validateSections(rawSections) {
  if (!isPlainObject(rawSections)) {
    throw new Error("sections はオブジェクトである必要があります");
  }

  return {
    "1_profile": validateSectionArray(rawSections, "1_profile", (item, i) => ({
      era_key: asOptionalString(item.era_key, ""),
      title_ja: requireString(item.title_ja, `sections.1_profile[${i}].title_ja`),
      category: normalizeCategory(item.category),
      source_tag: asOptionalString(item.source_tag, ""),
      body_ja: requireString(item.body_ja, `sections.1_profile[${i}].body_ja`),
    })),
    "2_timeline": validateSectionArray(rawSections, "2_timeline", (item, i) => ({
      era_key: asOptionalString(item.era_key, ""),
      year_ja: requireString(item.year_ja, `sections.2_timeline[${i}].year_ja`),
      category: normalizeCategory(item.category),
      source_tag: asOptionalString(item.source_tag, ""),
      body_ja: requireString(item.body_ja, `sections.2_timeline[${i}].body_ja`),
    })),
    "3_anecdotes": validateSectionArray(rawSections, "3_anecdotes", (item, i) => ({
      era_key: asOptionalString(item.era_key, ""),
      title_ja: requireString(item.title_ja, `sections.3_anecdotes[${i}].title_ja`),
      category: normalizeCategory(item.category),
      source_tag: asOptionalString(item.source_tag, ""),
      body_ja: requireString(item.body_ja, `sections.3_anecdotes[${i}].body_ja`),
    })),
    "4_gear_visuals": validateSectionArray(rawSections, "4_gear_visuals", (item, i) => ({
      era_key: asOptionalString(item.era_key, ""),
      item_ja: requireString(item.item_ja, `sections.4_gear_visuals[${i}].item_ja`),
      category: normalizeCategory(item.category),
      source_tag: asOptionalString(item.source_tag, ""),
      body_ja: requireString(item.body_ja, `sections.4_gear_visuals[${i}].body_ja`),
    })),
    "5_companions_relations": validateSectionArray(
      rawSections,
      "5_companions_relations",
      (item, i) => ({
        era_key: asOptionalString(item.era_key, ""),
        name_ja: requireString(item.name_ja, `sections.5_companions_relations[${i}].name_ja`),
        relation_ja: requireString(
          item.relation_ja,
          `sections.5_companions_relations[${i}].relation_ja`
        ),
        category: normalizeCategory(item.category),
        source_tag: asOptionalString(item.source_tag, ""),
        candidate_for_character: Boolean(item.candidate_for_character),
      })
    ),
    "6_songs_poems": validateSectionArray(rawSections, "6_songs_poems", (item, i) => ({
      era_key: asOptionalString(item.era_key, ""),
      title_ja: requireString(item.title_ja, `sections.6_songs_poems[${i}].title_ja`),
      category: normalizeCategory(item.category),
      source_tag: asOptionalString(item.source_tag, ""),
      body_ja: requireString(item.body_ja, `sections.6_songs_poems[${i}].body_ja`),
    })),
    "7_traditional_arts": validateSectionArray(
      rawSections,
      "7_traditional_arts",
      (item, i) => ({
        era_key: asOptionalString(item.era_key, ""),
        genre_ja: requireString(item.genre_ja, `sections.7_traditional_arts[${i}].genre_ja`),
        title_ja: requireString(item.title_ja, `sections.7_traditional_arts[${i}].title_ja`),
        category: normalizeCategory(item.category),
        source_tag: asOptionalString(item.source_tag, ""),
        body_ja: requireString(item.body_ja, `sections.7_traditional_arts[${i}].body_ja`),
      })
    ),
    "8_places": validateSectionArray(rawSections, "8_places", (item, i) => {
      const order =
        typeof item.order === "number" && Number.isFinite(item.order)
          ? item.order
          : i + 1;
      if (
        typeof item.lat !== "number" ||
        !Number.isFinite(item.lat) ||
        item.lat < -90 ||
        item.lat > 90
      ) {
        throw new Error(`sections.8_places[${i}].lat が不正です`);
      }
      if (
        typeof item.lng !== "number" ||
        !Number.isFinite(item.lng) ||
        item.lng < -180 ||
        item.lng > 180
      ) {
        throw new Error(`sections.8_places[${i}].lng が不正です`);
      }
      return {
        order,
        era_key: asOptionalString(item.era_key, ""),
        era_ja: asOptionalString(item.era_ja, ""),
        name_ja: requireString(item.name_ja, `sections.8_places[${i}].name_ja`),
        address_ja: asOptionalString(item.address_ja, ""),
        lat: item.lat,
        lng: item.lng,
        category: normalizeCategory(item.category),
        source_tag: asOptionalString(item.source_tag, ""),
        note_ja: asOptionalString(item.note_ja, ""),
      };
    }),
    "9_sources_guide": validateSectionArray(
      rawSections,
      "9_sources_guide",
      (item, i) => ({
        tag: requireString(item.tag, `sections.9_sources_guide[${i}].tag`),
        full_name_ja: requireString(
          item.full_name_ja,
          `sections.9_sources_guide[${i}].full_name_ja`
        ),
        period_ja: asOptionalString(item.period_ja, ""),
        reliability_ja: asOptionalString(item.reliability_ja, ""),
        note_ja: asOptionalString(item.note_ja, ""),
      })
    ),
  };
}

/**
 * Validate and normalize a character.json v1.1 object.
 * Throws a descriptive Japanese Error when required fields or constraints fail.
 */
export function validateCharacterJson(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("character.json のルートはオブジェクトである必要があります");
  }
  if (raw.schema_version !== "1.1") {
    throw new Error(
      `未対応の schema_version です（"1.1" のみ対応）: ${String(raw.schema_version)}`
    );
  }
  if (
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    raw.id.length > 64 ||
    !CHAR_ID_RE.test(raw.id) ||
    DANGEROUS_KEYS.has(raw.id)
  ) {
    throw new Error(`id の形式が不正です（半角英小文字スネークケースのみ）: ${String(raw.id)}`);
  }

  if (raw.sort_year === undefined) {
    throw new Error("sort_year は必須です（数値または null）");
  }
  const sort_year = asNullableNumber(raw.sort_year, "sort_year");

  if (!isPlainObject(raw.names)) {
    throw new Error("names はオブジェクトである必要があります");
  }
  const nameJa = requireNonEmptyString(raw.names.ja, "names.ja");
  const rawAliases = Array.isArray(raw.names.aliases_ja)
    ? raw.names.aliases_ja
    : [];
  if (rawAliases.length > MAX_SECTION_ITEMS) {
    throw new Error(
      `names.aliases_ja の件数が上限(${MAX_SECTION_ITEMS}件)を超えています`
    );
  }
  const aliases = rawAliases
    .filter((a) => typeof a === "string")
    .map((a, idx) => enforceTextLimit(a, `names.aliases_ja[${idx}]`));

  const catchyJa = isPlainObject(raw.catchy_title)
    ? asOptionalString(raw.catchy_title.ja, "", "catchy_title.ja")
    : "";

  const lifespanRaw = isPlainObject(raw.lifespan) ? raw.lifespan : {};
  const lifespan = {
    birth_year: asNullableNumber(lifespanRaw.birth_year, "lifespan.birth_year"),
    death_year: asNullableNumber(lifespanRaw.death_year, "lifespan.death_year"),
    display_ja: asOptionalString(lifespanRaw.display_ja, "", "lifespan.display_ja"),
    note_ja: asOptionalString(lifespanRaw.note_ja, "", "lifespan.note_ja"),
  };

  const era_tabs = validateEraTabs(raw.era_tabs);
  const battle = validateBattle(raw.battle);
  const skins = validateSkins(raw.skins);
  const audio = validateAudio(raw.audio);
  const summaryJa = isPlainObject(raw.summary_short)
    ? asOptionalString(raw.summary_short.ja, "", "summary_short.ja")
    : "";
  const sections = validateSections(raw.sections);

  let mymaps_url = "";
  if (raw.mymaps_url !== undefined && raw.mymaps_url !== null) {
    if (typeof raw.mymaps_url !== "string") {
      throw new Error("mymaps_url は文字列である必要があります");
    }
    if (raw.mymaps_url.trim() !== "") {
      mymaps_url = validateMyMapsUrl(raw.mymaps_url);
    }
  }

  return {
    schema_version: "1.1",
    id: raw.id,
    sort_year,
    names: {
      ja: nameJa,
      reading_ja: asOptionalString(raw.names.reading_ja, ""),
      aliases_ja: aliases,
    },
    catchy_title: { ja: catchyJa },
    lifespan,
    era_tabs,
    battle,
    skins,
    audio,
    summary_short: { ja: summaryJa },
    sections,
    mymaps_url,
  };
}

/**
 * Resolve audio tracks for a character according to audioMode ("short" | "full").
 * For "full", active era_tabs with audio_full take precedence in tab order;
 * otherwise falls back to character.audio.ja_full.
 */
export function resolveAudioTracks(character, audioMode = "short") {
  if (!isPlainObject(character)) {
    return [];
  }
  const mode = audioMode === "full" ? "full" : "short";
  const nameJa =
    isPlainObject(character.names) && typeof character.names.ja === "string"
      ? character.names.ja
      : character.id || "";
  const artist =
    isPlainObject(character.catchy_title) &&
    typeof character.catchy_title.ja === "string" &&
    character.catchy_title.ja.trim() !== ""
      ? character.catchy_title.ja
      : "偉人図鑑";
  const characterId = typeof character.id === "string" ? character.id : "";

  if (mode === "short") {
    const key =
      isPlainObject(character.audio) && typeof character.audio.ja_short === "string"
        ? character.audio.ja_short.trim()
        : "";
    if (!key) {
      return [];
    }
    return [
      {
        key,
        title: `${nameJa}（サクッと）`,
        artist,
        characterId,
        eraKey: null,
        audioMode: "short",
      },
    ];
  }

  const tabs = Array.isArray(character.era_tabs) ? character.era_tabs : [];
  const activeTracks = tabs
    .filter(
      (tab) =>
        isPlainObject(tab) &&
        tab.status === "active" &&
        typeof tab.audio_full === "string" &&
        tab.audio_full.trim() !== ""
    )
    .map((tab) => {
      const label =
        typeof tab.label_ja === "string" && tab.label_ja.trim() !== ""
          ? `${nameJa} — ${tab.label_ja.trim()}（じっくり）`
          : `${nameJa}（じっくり）`;
      return {
        key: tab.audio_full.trim(),
        title: label,
        artist,
        characterId,
        eraKey: typeof tab.key === "string" ? tab.key : null,
        audioMode: "full",
      };
    });

  if (activeTracks.length > 0) {
    return activeTracks;
  }

  const fullKey =
    isPlainObject(character.audio) && typeof character.audio.ja_full === "string"
      ? character.audio.ja_full.trim()
      : "";
  if (!fullKey) {
    return [];
  }
  return [
    {
      key: fullKey,
      title: `${nameJa}（じっくり）`,
      artist,
      characterId,
      eraKey: null,
      audioMode: "full",
    },
  ];
}
