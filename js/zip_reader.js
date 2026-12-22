/**
 * Zero-dependency streaming ZIP reader with strict security guards:
 * - File size, entry count, per-entry and total uncompressed size caps
 * - Streaming DecompressionStream('deflate-raw') with immediate reader.cancel()
 * - Rejection of encryption, ZIP64, duplicates, path traversal, and disallowed files
 */

import {
  createSafeDict,
  safeJsonParse,
  validateCharacterJson,
} from "./schema.js";

export const MAX_ZIP_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 100;
export const MAX_ENTRY_UNCOMPRESSED_BYTES = 30 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 80 * 1024 * 1024;
export const MAX_CHARACTER_JSON_BYTES = 5 * 1024 * 1024;

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_CD_HEADER = 0x02014b50;
const SIG_LOCAL_HEADER = 0x04034b50;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ALLOWED_DIR_ENTRIES = new Set(["sprites/", "audio/"]);
const ALLOWED_ROOT_FILES = new Set(["character.json", "places.kml"]);
const ALLOWED_SPRITE_RE = /^sprites\/(?!\.)[^/\\]+\.png$/;
const ALLOWED_AUDIO_RE = /^audio\/(?!\.)[^/\\]+\.mp3$/;
const MAX_ENTRY_PATH_LEN = 255;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Validate a ZIP entry path against the strict allowlist.
 * Returns the validated path string; throws an Error on any violation.
 */
export function validateZipEntryPath(name) {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("ZIPエントリ名が空または不正です");
  }
  if (name.length > MAX_ENTRY_PATH_LEN) {
    throw new Error(`ZIPエントリ名が長すぎます: ${name.slice(0, 64)}`);
  }
  if (CONTROL_CHAR_RE.test(name)) {
    throw new Error("ZIPエントリ名に制御文字が含まれています");
  }
  if (name.includes("\\")) {
    throw new Error(`ZIPエントリ名にバックスラッシュは許可されていません: ${name}`);
  }
  if (name.startsWith("/")) {
    throw new Error(`ZIPエントリ名に先頭スラッシュは許可されていません: ${name}`);
  }
  if (name.split("/").includes("..")) {
    throw new Error(`ZIPエントリ名にパストラバーサル(..)が含まれています: ${name}`);
  }
  if (name.includes("//")) {
    throw new Error(`ZIPエントリ名に空パスセグメントが含まれています: ${name}`);
  }

  if (ALLOWED_DIR_ENTRIES.has(name)) {
    return name;
  }
  if (name.endsWith("/")) {
    throw new Error(`許可されていないディレクトリエントリです: ${name}`);
  }
  if (ALLOWED_ROOT_FILES.has(name)) {
    return name;
  }
  if (ALLOWED_SPRITE_RE.test(name) || ALLOWED_AUDIO_RE.test(name)) {
    return name;
  }

  throw new Error(`許可されていないファイルがZIPに含まれています: ${name}`);
}

function hasZip64ExtraField(bytes, start, length) {
  let pos = start;
  const end = start + length;
  while (pos + 4 <= end) {
    const headerId = bytes[pos] | (bytes[pos + 1] << 8);
    const dataSize = bytes[pos + 2] | (bytes[pos + 3] << 8);
    if (headerId === 0x0001) {
      return true;
    }
    pos += 4 + dataSize;
  }
  return false;
}

async function toUint8Array(fileOrBuffer, maxZipBytes) {
  if (fileOrBuffer instanceof Uint8Array) {
    if (fileOrBuffer.byteLength > maxZipBytes) {
      throw new Error(
        `ZIPファイルサイズが上限(${Math.round(maxZipBytes / (1024 * 1024))}MB)を超えています`
      );
    }
    return fileOrBuffer;
  }
  if (ArrayBuffer.isView(fileOrBuffer)) {
    if (fileOrBuffer.byteLength > maxZipBytes) {
      throw new Error(
        `ZIPファイルサイズが上限(${Math.round(maxZipBytes / (1024 * 1024))}MB)を超えています`
      );
    }
    return new Uint8Array(
      fileOrBuffer.buffer,
      fileOrBuffer.byteOffset,
      fileOrBuffer.byteLength
    );
  }
  if (fileOrBuffer instanceof ArrayBuffer) {
    if (fileOrBuffer.byteLength > maxZipBytes) {
      throw new Error(
        `ZIPファイルサイズが上限(${Math.round(maxZipBytes / (1024 * 1024))}MB)を超えています`
      );
    }
    return new Uint8Array(fileOrBuffer);
  }
  if (
    fileOrBuffer &&
    typeof fileOrBuffer === "object" &&
    typeof fileOrBuffer.arrayBuffer === "function"
  ) {
    if (typeof fileOrBuffer.size === "number" && fileOrBuffer.size > maxZipBytes) {
      throw new Error(
        `ZIPファイルサイズが上限(${Math.round(maxZipBytes / (1024 * 1024))}MB)を超えています`
      );
    }
    const ab = await fileOrBuffer.arrayBuffer();
    if (ab.byteLength > maxZipBytes) {
      throw new Error(
        `ZIPファイルサイズが上限(${Math.round(maxZipBytes / (1024 * 1024))}MB)を超えています`
      );
    }
    return new Uint8Array(ab);
  }
  throw new TypeError("ZIP入力は File / Blob / ArrayBuffer / Uint8Array である必要があります");
}

async function inflateRawWithLimit(compSlice, entryName, maxEntryBytes, remainingTotalBytes) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("このブラウザは DecompressionStream に未対応です");
  }
  const ds = new DecompressionStream("deflate-raw");
  const readable = new Blob([compSlice]).stream().pipeThrough(ds);
  const reader = readable.getReader();
  const chunks = [];
  let entryBytes = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      entryBytes += value.byteLength;
      if (entryBytes > maxEntryBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `単一ファイルの展開サイズが上限を超過しました（Zip Bomb防御）: ${entryName}`
        );
      }
      if (entryBytes > remainingTotalBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          "ZIP全体の合計展開サイズが上限を超過しました（Zip Bomb防御）"
        );
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch (_) {
      // ignore lock release errors after cancel
    }
  }

  const out = new Uint8Array(entryBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Unzip a character package with strict validation and streaming Zip Bomb guards.
 * Returns an Object.create(null) dictionary mapping relative path -> Uint8Array.
 */
export async function unzipCharacterPackage(fileOrBuffer, opts = {}) {
  const maxZipBytes =
    typeof opts.maxZipBytes === "number" && opts.maxZipBytes > 0
      ? opts.maxZipBytes
      : MAX_ZIP_FILE_BYTES;
  const maxEntries =
    typeof opts.maxEntries === "number" && opts.maxEntries > 0
      ? opts.maxEntries
      : MAX_ZIP_ENTRIES;
  const maxEntryBytes =
    typeof opts.maxEntryBytes === "number" && opts.maxEntryBytes > 0
      ? opts.maxEntryBytes
      : MAX_ENTRY_UNCOMPRESSED_BYTES;
  const maxTotalBytes =
    typeof opts.maxTotalBytes === "number" && opts.maxTotalBytes > 0
      ? opts.maxTotalBytes
      : MAX_TOTAL_UNCOMPRESSED_BYTES;

  const bytes = await toUint8Array(fileOrBuffer, maxZipBytes);
  if (bytes.byteLength < 22) {
    throw new Error("ZIP形式として認識できません（ファイルが小さすぎます）");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD) with exact comment length match
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("ZIP形式として認識できません（EOCDヘッダが見つかりません）");
  }

  if (
    eocdOffset >= 20 &&
    view.getUint32(eocdOffset - 20, true) === SIG_ZIP64_LOCATOR
  ) {
    throw new Error("ZIP64形式は非対応です");
  }

  const diskNum = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("ZIP64形式は非対応です");
  }
  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error("分割ZIP（マルチディスク）は非対応です");
  }
  if (totalEntries === 0) {
    throw new Error("ZIPファイルが空です");
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP内エントリ数が上限(${maxEntries}件)を超えています`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("ZIPセントラルディレクトリの範囲が破損しています");
  }

  const cdEnd = cdOffset + cdSize;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files = createSafeDict();
  const seenPaths = new Set();

  let cdCursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cdCursor + 46 > cdEnd) {
      throw new Error("ZIPセントラルディレクトリが途中で切れています");
    }
    if (view.getUint32(cdCursor, true) !== SIG_CD_HEADER) {
      throw new Error("ZIPセントラルディレクトリヘッダが破損しています");
    }

    const gpFlag = view.getUint16(cdCursor + 8, true);
    const method = view.getUint16(cdCursor + 10, true);
    const expectedCrc32 = view.getUint32(cdCursor + 16, true);
    const compSize = view.getUint32(cdCursor + 20, true);
    const uncompSize = view.getUint32(cdCursor + 24, true);
    const nameLen = view.getUint16(cdCursor + 28, true);
    const extraLen = view.getUint16(cdCursor + 30, true);
    const commentLen = view.getUint16(cdCursor + 32, true);
    const localHeaderOff = view.getUint32(cdCursor + 42, true);

    const nextCursor = cdCursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw new Error("ZIPセントラルディレクトリ項目が範囲外です");
    }

    if ((gpFlag & 0x0001) !== 0 || (gpFlag & 0x0040) !== 0) {
      throw new Error("暗号化ZIPは取り込めません");
    }
    if ((gpFlag & 0x0008) !== 0) {
      throw new Error("データ記述子(GP bit 3)付きZIPは非対応です");
    }
    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localHeaderOff === 0xffffffff ||
      hasZip64ExtraField(bytes, cdCursor + 46 + nameLen, extraLen)
    ) {
      throw new Error("ZIP64エントリは非対応です");
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`未対応のZIP圧縮方式です: ${method}`);
    }

    let entryName;
    try {
      entryName = decoder.decode(
        bytes.subarray(cdCursor + 46, cdCursor + 46 + nameLen)
      );
    } catch (_) {
      throw new Error("ZIPエントリ名が不正なUTF-8バイト列です");
    }

    cdCursor = nextCursor;

    const validPath = validateZipEntryPath(entryName);
    if (seenPaths.has(validPath)) {
      throw new Error(`重複エントリが検出されました: ${validPath}`);
    }
    seenPaths.add(validPath);

    // Harmless directory entries ("sprites/", "audio/") are safely skipped
    if (ALLOWED_DIR_ENTRIES.has(validPath)) {
      continue;
    }

    if (uncompSize > maxEntryBytes) {
      throw new Error(
        `単一ファイルの展開サイズが上限を超過しています: ${validPath}`
      );
    }
    if (totalUncompressed + uncompSize > maxTotalBytes) {
      throw new Error("ZIP全体の合計展開サイズが上限を超過しています");
    }

    if (localHeaderOff + 30 > cdOffset) {
      throw new Error(`ローカルヘッダ位置が範囲外です: ${validPath}`);
    }
    if (view.getUint32(localHeaderOff, true) !== SIG_LOCAL_HEADER) {
      throw new Error(`ローカルヘッダが破損しています: ${validPath}`);
    }

    const localGpFlag = view.getUint16(localHeaderOff + 6, true);
    const localMethod = view.getUint16(localHeaderOff + 8, true);
    const localCrc32 = view.getUint32(localHeaderOff + 14, true);
    const localCompSize = view.getUint32(localHeaderOff + 18, true);
    const localUncompSize = view.getUint32(localHeaderOff + 22, true);
    if ((localGpFlag & 0x0001) !== 0 || (localGpFlag & 0x0040) !== 0) {
      throw new Error("暗号化ZIPは取り込めません");
    }
    if ((localGpFlag & 0x0008) !== 0) {
      throw new Error("データ記述子(GP bit 3)付きZIPは非対応です");
    }
    if (localMethod !== method) {
      throw new Error(`圧縮方式のヘッダ不整合が検出されました: ${validPath}`);
    }
    if (localCompSize !== compSize) {
      throw new Error(`圧縮サイズのヘッダ不整合が検出されました: ${validPath}`);
    }
    if (localUncompSize !== uncompSize) {
      throw new Error(`展開サイズのヘッダ不整合が検出されました: ${validPath}`);
    }
    if (localCrc32 !== expectedCrc32) {
      throw new Error(`CRC-32のヘッダ不整合が検出されました: ${validPath}`);
    }

    const lNameLen = view.getUint16(localHeaderOff + 26, true);
    const lExtraLen = view.getUint16(localHeaderOff + 28, true);
    const dataStart = localHeaderOff + 30 + lNameLen + lExtraLen;

    if (dataStart > cdOffset || dataStart + compSize > cdOffset) {
      throw new Error(`エントリデータ領域が範囲外です: ${validPath}`);
    }

    let localName;
    try {
      localName = decoder.decode(
        bytes.subarray(localHeaderOff + 30, localHeaderOff + 30 + lNameLen)
      );
    } catch (_) {
      throw new Error("ローカルヘッダのファイル名が不正なUTF-8です");
    }
    if (localName !== validPath) {
      throw new Error(
        `ローカルヘッダとセントラルディレクトリのパスが不一致です: ${validPath}`
      );
    }

    const compSlice = bytes.subarray(dataStart, dataStart + compSize);
    let rawData;

    if (method === 0) {
      if (compSize > maxEntryBytes) {
        throw new Error(
          `単一ファイルの展開サイズが上限を超過しています: ${validPath}`
        );
      }
      if (totalUncompressed + compSize > maxTotalBytes) {
        throw new Error("ZIP全体の合計展開サイズが上限を超過しています");
      }
      rawData = compSlice.slice();
    } else {
      rawData = await inflateRawWithLimit(
        compSlice,
        validPath,
        maxEntryBytes,
        maxTotalBytes - totalUncompressed
      );
    }

    if (rawData.byteLength !== uncompSize) {
      throw new Error(
        `展開後サイズがヘッダ宣言と不一致です: ${validPath} (expected=${uncompSize}, actual=${rawData.byteLength})`
      );
    }
    const actualCrc32 = computeCrc32(rawData);
    if (actualCrc32 !== expectedCrc32) {
      throw new Error(
        `CRC-32チェックサムが不一致です（データ破損または改ざん）: ${validPath}`
      );
    }

    totalUncompressed += rawData.byteLength;
    files[validPath] = rawData;
  }

  if (!files["character.json"]) {
    throw new Error("必須ファイル character.json がZIPに含まれていません");
  }

  return files;
}

/**
 * Unzip, parse, and validate a complete character package into an IndexedDB record.
 */
export async function parseCharacterZip(fileOrBuffer, opts = {}) {
  const maxCharacterJsonBytes =
    typeof opts.maxCharacterJsonBytes === "number" &&
    Number.isFinite(opts.maxCharacterJsonBytes) &&
    opts.maxCharacterJsonBytes > 0
      ? opts.maxCharacterJsonBytes
      : MAX_CHARACTER_JSON_BYTES;

  const entries = await unzipCharacterPackage(fileOrBuffer, opts);
  const decoder = new TextDecoder("utf-8", { fatal: true });

  let jsonBytes = entries["character.json"];
  if (jsonBytes.byteLength > maxCharacterJsonBytes) {
    const limitLabel =
      maxCharacterJsonBytes >= 1024 * 1024
        ? `${Math.round((maxCharacterJsonBytes / (1024 * 1024)) * 10) / 10}MB`
        : `${maxCharacterJsonBytes}バイト`;
    throw new Error(`character.json のサイズが上限(${limitLabel})を超えています`);
  }

  let jsonText;
  try {
    jsonText = decoder.decode(jsonBytes);
  } catch (_) {
    throw new Error("character.json のUTF-8デコードに失敗しました");
  }

  const parsed = safeJsonParse(jsonText);
  delete entries["character.json"];
  jsonBytes = null;
  jsonText = null;
  const character = validateCharacterJson(parsed);

  const blobs = createSafeDict();
  for (const path of Object.keys(entries)) {
    const raw = entries[path];
    if (path.endsWith(".png")) {
      blobs[path] = new Blob([raw], { type: "image/png" });
    } else if (path.endsWith(".mp3")) {
      blobs[path] = new Blob([raw], { type: "audio/mpeg" });
    } else if (path === "places.kml") {
      blobs[path] = new Blob([raw], {
        type: "application/vnd.google-earth.kml+xml",
      });
    }
    delete entries[path];
  }

  return {
    id: character.id,
    json: character,
    blobs,
    importedAt: Date.now(),
  };
}
