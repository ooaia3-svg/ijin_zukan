/**
 * Single MediaSource (audio/mpeg, sequence) continuous playlist player
 * with ID3 stripping, MPEG frame header/sample-rate consistency checks,
 * one-track-at-a-time streaming append (no dual RAM retention),
 * automatic RAM pre-buffered fallback, and MediaSession integration.
 */

export const MAX_PLAYLIST_TRACKS = 30;
export const MAX_PLAYLIST_BYTES = 100 * 1024 * 1024;

const MIN_PLAYBACK_RATE = 0.8;
const MAX_PLAYBACK_RATE = 2.0;
const DEFAULT_PLAYBACK_RATE = 1.35;
const MSE_OPEN_TIMEOUT_MS = 5000;
const MSE_APPEND_TIMEOUT_MS = 10000;
const MSE_PREFETCH_BYTES = 6 * 1024 * 1024;
const MSE_KEEP_BEHIND_SEC = 15;
const MSE_MIN_KEEP_BEHIND_SEC = 2;
const AUTOPLAY_BLOCKED_NOTICE = "再生ボタンをもう一度押してください";

const SAMPLE_RATE_TABLE = Object.freeze({
  3: Object.freeze([44100, 48000, 32000]), // MPEG 1
  2: Object.freeze([22050, 24000, 16000]), // MPEG 2
  0: Object.freeze([11025, 12000, 8000]), // MPEG 2.5
});

const BITRATE_MPEG1_L1 = Object.freeze([
  0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0,
]);
const BITRATE_MPEG1_L2 = Object.freeze([
  0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0,
]);
const BITRATE_MPEG1_L3 = Object.freeze([
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
]);
const BITRATE_MPEG2_L1 = Object.freeze([
  0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0,
]);
const BITRATE_MPEG2_L23 = Object.freeze([
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
]);

const VERSION_NAMES = Object.freeze({
  3: "MPEG1",
  2: "MPEG2",
  0: "MPEG2.5",
});

function asUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return new Uint8Array(0);
}

function getId3Bounds(bytes) {
  let start = 0;
  let end = bytes.byteLength;

  // Strip one or more stacked ID3v2 headers at start
  while (
    end - start >= 10 &&
    bytes[start] === 0x49 &&
    bytes[start + 1] === 0x44 &&
    bytes[start + 2] === 0x33
  ) {
    const flags = bytes[start + 5];
    const b6 = bytes[start + 6];
    const b7 = bytes[start + 7];
    const b8 = bytes[start + 8];
    const b9 = bytes[start + 9];
    if ((b6 & 0x80) !== 0 || (b7 & 0x80) !== 0 || (b8 & 0x80) !== 0 || (b9 & 0x80) !== 0) {
      break;
    }
    const tagSize =
      ((b6 & 0x7f) << 21) |
      ((b7 & 0x7f) << 14) |
      ((b8 & 0x7f) << 7) |
      (b9 & 0x7f);
    const hasFooter = (flags & 0x10) !== 0;
    const totalSkip = 10 + tagSize + (hasFooter ? 10 : 0);
    start = Math.min(end, start + totalSkip);
  }

  // Strip ID3v1 tag at end (128 bytes starting with "TAG")
  if (
    end - start >= 128 &&
    bytes[end - 128] === 0x54 &&
    bytes[end - 127] === 0x41 &&
    bytes[end - 126] === 0x47
  ) {
    end -= 128;
  }

  return { start, end };
}

/**
 * Strip ID3v2 header(s) and ID3v1 footer from MP3 bytes for clean MSE concatenation.
 */
export function stripId3Tags(bytes) {
  const arr = asUint8Array(bytes);
  const { start, end } = getId3Bounds(arr);
  return arr.subarray(start, end);
}

function decodeHeaderAt(bytes, pos) {
  if (pos < 0 || pos + 4 > bytes.byteLength) {
    return null;
  }
  const b0 = bytes[pos];
  const b1 = bytes[pos + 1];
  const b2 = bytes[pos + 2];
  const b3 = bytes[pos + 3];

  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
    return null;
  }

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const bitrateIndex = (b2 >> 4) & 0x0f;
  const sampleRateIndex = (b2 >> 2) & 0x03;
  const paddingBit = (b2 >> 1) & 0x01;
  const channelMode = (b3 >> 6) & 0x03;

  if (
    versionBits === 1 ||
    layerBits === 0 ||
    bitrateIndex === 0 ||
    bitrateIndex === 15 ||
    sampleRateIndex === 3
  ) {
    return null;
  }

  const sampleRates = SAMPLE_RATE_TABLE[versionBits];
  if (!sampleRates) {
    return null;
  }
  const sampleRate = sampleRates[sampleRateIndex];

  let bitrateTable;
  if (versionBits === 3) {
    if (layerBits === 3) bitrateTable = BITRATE_MPEG1_L1;
    else if (layerBits === 2) bitrateTable = BITRATE_MPEG1_L2;
    else bitrateTable = BITRATE_MPEG1_L3;
  } else {
    bitrateTable = layerBits === 3 ? BITRATE_MPEG2_L1 : BITRATE_MPEG2_L23;
  }

  const bitrateKbps = bitrateTable[bitrateIndex];
  if (!bitrateKbps) {
    return null;
  }

  const layer = 4 - layerBits; // 1, 2, or 3
  let frameLength;
  if (layer === 1) {
    frameLength = Math.floor(((12 * bitrateKbps * 1000) / sampleRate + paddingBit) * 4);
  } else if (layer === 2) {
    frameLength = Math.floor((144 * bitrateKbps * 1000) / sampleRate) + paddingBit;
  } else {
    const coeff = versionBits === 3 ? 144 : 72;
    frameLength = Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + paddingBit;
  }

  if (!Number.isFinite(frameLength) || frameLength < 4) {
    return null;
  }

  return {
    valid: true,
    version: VERSION_NAMES[versionBits],
    versionBits,
    layer,
    bitrateKbps,
    sampleRate,
    channelMode,
    channels: channelMode === 3 ? 1 : 2,
    frameLength,
    frameOffset: pos,
  };
}

/**
 * Parse the first valid MPEG audio frame header from MP3 bytes (skipping ID3 tags).
 * Returns header metadata or null if no valid MPEG frame header is found.
 */
export function parseMpegFrameHeader(bytes) {
  const arr = asUint8Array(bytes);
  if (arr.byteLength < 4) {
    return null;
  }
  const { start, end } = getId3Bounds(arr);
  const scanLimit = Math.min(end - 4, start + 8192);
  let firstCandidate = null;

  for (let pos = start; pos <= scanLimit; pos += 1) {
    const header = decodeHeaderAt(arr, pos);
    if (!header) {
      continue;
    }
    if (!firstCandidate) {
      firstCandidate = header;
    }
    const nextPos = pos + header.frameLength;
    if (nextPos === end) {
      return header;
    }
    if (nextPos + 4 <= end) {
      const nextHeader = decodeHeaderAt(arr, nextPos);
      if (
        nextHeader &&
        nextHeader.versionBits === header.versionBits &&
        nextHeader.layer === header.layer &&
        nextHeader.sampleRate === header.sampleRate
      ) {
        return header;
      }
    }
  }

  return firstCandidate;
}

function clampRate(rate) {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    return DEFAULT_PLAYBACK_RATE;
  }
  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate));
}

function isMseMp3Supported() {
  return (
    typeof globalThis.MediaSource !== "undefined" &&
    typeof globalThis.MediaSource.isTypeSupported === "function" &&
    globalThis.MediaSource.isTypeSupported("audio/mpeg")
  );
}

class MseFallbackError extends Error {
  constructor(message) {
    super(message);
    this.name = "MseFallbackError";
  }
}

class MseCancelledError extends Error {
  constructor(message = "MSEセッションが中断されました") {
    super(message);
    this.name = "MseCancelledError";
  }
}

function isAutoplayBlockedError(err) {
  return Boolean(err && err.name === "NotAllowedError");
}

export class AudioPlaylistPlayer {
  constructor(audioElement, options = {}) {
    this._audio = audioElement || null;
    this._playbackRate = clampRate(options.playbackRate);
    this._muted = Boolean(options.muted);
    this._album =
      typeof options.album === "string" && options.album
        ? options.album
        : "偉人図鑑";
    this._artwork = Array.isArray(options.artwork)
      ? options.artwork
      : [
          { src: "./icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "./icons/icon-512.png", sizes: "512x512", type: "image/png" },
        ];

    this._onStateChange =
      typeof options.onStateChange === "function" ? options.onStateChange : null;
    this._onTrackChange =
      typeof options.onTrackChange === "function" ? options.onTrackChange : null;
    this._onNotice =
      typeof options.onNotice === "function" ? options.onNotice : null;
    this._onError =
      typeof options.onError === "function" ? options.onError : null;
    this._mseOpenTimeoutMs =
      typeof options.mseOpenTimeoutMs === "number" &&
      Number.isFinite(options.mseOpenTimeoutMs) &&
      options.mseOpenTimeoutMs > 0
        ? options.mseOpenTimeoutMs
        : MSE_OPEN_TIMEOUT_MS;
    this._mseAppendTimeoutMs =
      typeof options.mseAppendTimeoutMs === "number" &&
      Number.isFinite(options.mseAppendTimeoutMs) &&
      options.mseAppendTimeoutMs > 0
        ? options.mseAppendTimeoutMs
        : MSE_APPEND_TIMEOUT_MS;
    this._msePrefetchBytes =
      typeof options.msePrefetchBytes === "number" &&
      Number.isFinite(options.msePrefetchBytes) &&
      options.msePrefetchBytes > 0
        ? options.msePrefetchBytes
        : MSE_PREFETCH_BYTES;

    this._mode = "idle"; // "idle" | "mse" | "ram"
    this._isLoading = false;
    this._sessionToken = 0;
    this._activeMseUrl = null;
    this._cancelPendingMse = null;
    this._mseSession = null;
    this._mseTracks = []; // MSE mode full list: [{ index, title, artist, characterId, track, start, end, byteLength, state }]
    this._trackBounds = []; // MSE mode: buffered bounds [{ start, end, title, artist, characterId, index }]
    this._ramTracks = []; // RAM fallback mode: [{ url, title, artist, characterId, index }]
    this._currentIndex = -1;
    this._lastNotice = "";
    this._sleepMode = "off"; // "off" | "15m" | "30m" | "track_end"
    this._sleepEndsAt = 0;
    this._sleepTimerId = null;
    this._pendingSeekOffsetSec = 0;

    this._boundTimeUpdate = () => this._handleTimeUpdate();
    this._boundEnded = () => this._handleEnded();
    this._boundPlay = () => this._handlePlay();
    this._boundPause = () => this._handlePause();
    this._boundLoadedMetadata = () => this._handleLoadedMetadata();

    if (this._audio && typeof this._audio.addEventListener === "function") {
      this._audio.addEventListener("timeupdate", this._boundTimeUpdate);
      this._audio.addEventListener("ended", this._boundEnded);
      this._audio.addEventListener("play", this._boundPlay);
      this._audio.addEventListener("pause", this._boundPause);
      this._audio.addEventListener("loadedmetadata", this._boundLoadedMetadata);
      this._applyAudioSettings();
    }
  }

  getPlaybackRate() {
    return this._playbackRate;
  }

  setPlaybackRate(rate) {
    this._playbackRate = clampRate(rate);
    this._applyAudioSettings();
    this._emitState();
    return this._playbackRate;
  }

  isMuted() {
    return this._muted;
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    if (this._audio) {
      this._audio.muted = this._muted;
    }
    this._emitState();
    return this._muted;
  }

  setSleepTimer(mode, options = {}) {
    this._clearSleepTimer(false);
    const normalized =
      mode === "15m" || mode === "30m" || mode === "track_end" ? mode : "off";
    this._sleepMode = normalized;

    if (normalized === "15m" || normalized === "30m") {
      const defaultMs = (normalized === "15m" ? 15 : 30) * 60 * 1000;
      const durationMs =
        typeof options.durationMs === "number" &&
        Number.isFinite(options.durationMs) &&
        options.durationMs > 0
          ? options.durationMs
          : defaultMs;
      this._sleepEndsAt = Date.now() + durationMs;
      this._sleepTimerId = setTimeout(() => {
        this._sleepTimerId = null;
        this._sleepMode = "off";
        this._sleepEndsAt = 0;
        if (this._audio && !this._audio.paused) {
          this.pause();
        }
        this._emitNotice("🌙 スリープタイマーで再生を停止しました。");
        this._emitState();
      }, durationMs);
    }

    this._emitState();
    return this.getSleepTimerState();
  }

  getSleepTimerState() {
    if (this._sleepMode === "15m" || this._sleepMode === "30m") {
      const remainingMs = Math.max(0, this._sleepEndsAt - Date.now());
      return {
        mode: this._sleepMode,
        endsAt: this._sleepEndsAt,
        remainingSec: Math.ceil(remainingMs / 1000),
      };
    }
    return {
      mode: this._sleepMode,
      endsAt: 0,
      remainingSec: 0,
    };
  }

  _clearSleepTimer(emit = false) {
    if (this._sleepTimerId !== null) {
      clearTimeout(this._sleepTimerId);
      this._sleepTimerId = null;
    }
    this._sleepMode = "off";
    this._sleepEndsAt = 0;
    if (emit) {
      this._emitState();
    }
  }

  getState() {
    const list = this._mode === "mse" ? this._mseTracks : this._ramTracks;
    const currentTrack =
      this._currentIndex >= 0 && this._currentIndex < list.length
        ? list[this._currentIndex]
        : null;
    const rawTime = this._audio && Number.isFinite(this._audio.currentTime)
      ? Math.max(0, this._audio.currentTime)
      : 0;
    const trackStart =
      this._mode === "mse" && currentTrack && Number.isFinite(currentTrack.start)
        ? currentTrack.start
        : 0;
    const trackRelativeTime = Math.max(0, rawTime - trackStart);
    return {
      mode: this._mode,
      isLoading: this._isLoading,
      isPlaying: Boolean(this._audio && !this._audio.paused && !this._audio.ended),
      currentIndex: this._currentIndex,
      totalTracks: list.length,
      currentTrack,
      trackRelativeTime,
      playbackRate: this._playbackRate,
      muted: this._muted,
      trackBounds: this._trackBounds.map((b) => ({ ...b })),
      notice: this._lastNotice,
      sleepTimer: this.getSleepTimerState(),
    };
  }

  async loadAndPlay(tracks, opts = {}) {
    const token = ++this._sessionToken;
    this._cleanupResources();
    this._lastNotice = "";
    this._pendingSeekOffsetSec = 0;

    const rawTracks = Array.isArray(tracks) ? tracks : [];
    if (rawTracks.length === 0) {
      this._mode = "idle";
      this._emitNotice("再生できる音声トラックがありません。");
      this._emitState();
      return false;
    }

    let cappedTracks = rawTracks;
    if (rawTracks.length > MAX_PLAYLIST_TRACKS) {
      cappedTracks = rawTracks.slice(0, MAX_PLAYLIST_TRACKS);
      this._emitNotice(
        `安全上限のため先頭${MAX_PLAYLIST_TRACKS}曲を連続再生します。`
      );
    }

    const startIndex =
      typeof opts.startIndex === "number" && Number.isInteger(opts.startIndex)
        ? Math.max(0, Math.min(cappedTracks.length - 1, opts.startIndex))
        : 0;
    const startOffsetSec =
      typeof opts.startOffsetSec === "number" &&
      Number.isFinite(opts.startOffsetSec) &&
      opts.startOffsetSec > 0
        ? opts.startOffsetSec
        : 0;

    this._isLoading = true;
    this._emitState();

    const preferRam = Boolean(opts.preferRam);
    const canMse = !preferRam && isMseMp3Supported() && Boolean(this._audio);

    if (canMse) {
      try {
        const ok = await this._startMseSession(
          cappedTracks,
          token,
          startIndex,
          startOffsetSec
        );
        if (token !== this._sessionToken) {
          return false;
        }
        if (ok) {
          this._isLoading = false;
          this._emitState();
          return true;
        }
      } catch (err) {
        if (token !== this._sessionToken) {
          return false;
        }
        if (isAutoplayBlockedError(err)) {
          this._isLoading = false;
          this._updateMediaSessionPlaybackState("paused");
          this._emitNotice(AUTOPLAY_BLOCKED_NOTICE);
          this._emitState();
          return false;
        }
        this._cleanupMseOnly();
        const reason = err?.message || String(err);
        this._emitNotice(
          `連続ストリーム切替(${reason}) ➔ RAM先読み再生へ自動フォールバックします。`
        );
      }
    }

    if (token !== this._sessionToken) {
      return false;
    }

    try {
      const ok = await this._startRamFallback(
        cappedTracks,
        token,
        startIndex,
        startOffsetSec
      );
      if (token !== this._sessionToken) {
        return false;
      }
      this._isLoading = false;
      this._emitState();
      return ok;
    } catch (ramErr) {
      if (token !== this._sessionToken) {
        return false;
      }
      this._isLoading = false;
      if (isAutoplayBlockedError(ramErr)) {
        this._updateMediaSessionPlaybackState("paused");
        this._emitNotice(AUTOPLAY_BLOCKED_NOTICE);
        this._emitState();
        return false;
      }
      this._cleanupResources();
      this._mode = "idle";
      this._currentIndex = -1;
      this._emitError(ramErr);
      this._emitState();
      return false;
    }
  }

  async play() {
    if (!this._audio) {
      return;
    }
    const token = this._sessionToken;
    this._applyAudioSettings();
    try {
      await this._audio.play();
    } catch (err) {
      if (token !== this._sessionToken) {
        return;
      }
      if (isAutoplayBlockedError(err)) {
        this._updateMediaSessionPlaybackState("paused");
        this._emitNotice(AUTOPLAY_BLOCKED_NOTICE);
        this._emitState();
        return;
      }
      throw err;
    }
    if (token !== this._sessionToken) {
      return;
    }
    this._updateMediaSessionPlaybackState("playing");
    this._emitState();
  }

  pause() {
    if (!this._audio) {
      return;
    }
    this._audio.pause();
    this._updateMediaSessionPlaybackState("paused");
    this._emitState();
  }

  async togglePlay() {
    if (!this._audio) {
      return;
    }
    if (this._audio.paused) {
      await this.play();
    } else {
      this.pause();
    }
  }

  stop() {
    this._sessionToken += 1;
    this._isLoading = false;
    this._pendingSeekOffsetSec = 0;
    this._clearSleepTimer(false);
    this._cancelActivePendingMse("再生が停止されました");
    if (this._audio) {
      try {
        this._audio.pause();
      } catch (_) {
        // ignore
      }
    }
    this._cleanupResources();
    this._mode = "idle";
    this._currentIndex = -1;
    this._updateMediaSessionPlaybackState("none");
    this._emitState();
  }

  async next() {
    const total =
      this._mode === "mse" ? this._mseTracks.length : this._ramTracks.length;
    if (total === 0) {
      return;
    }
    const target = Math.min(total - 1, this._currentIndex + 1);
    await this.jumpToTrack(target);
  }

  async prev() {
    const total =
      this._mode === "mse" ? this._mseTracks.length : this._ramTracks.length;
    if (total === 0) {
      return;
    }
    const target = Math.max(0, this._currentIndex - 1);
    await this.jumpToTrack(target);
  }

  async jumpToTrack(index) {
    if (this._mode === "mse") {
      if (index < 0 || index >= this._mseTracks.length || !this._audio) {
        return;
      }
      const target = this._mseTracks[index];
      const seekPos = target.start + 0.02;
      if (target.state === "buffered" && this._isTimeBuffered(seekPos)) {
        this._audio.currentTime = seekPos;
        this._applyAudioSettings();
        this._syncMseTrackIndex(true);
        this._scheduleMsePump();
        return;
      }
      await this._restartMseFromIndex(index);
      return;
    }
    if (this._mode === "ram") {
      if (index < 0 || index >= this._ramTracks.length) {
        return;
      }
      await this._playRamIndex(index, this._sessionToken);
    }
  }

  dispose() {
    this.stop();
    if (this._audio && typeof this._audio.removeEventListener === "function") {
      this._audio.removeEventListener("timeupdate", this._boundTimeUpdate);
      this._audio.removeEventListener("ended", this._boundEnded);
      this._audio.removeEventListener("play", this._boundPlay);
      this._audio.removeEventListener("pause", this._boundPause);
      this._audio.removeEventListener("loadedmetadata", this._boundLoadedMetadata);
    }
    this._clearMediaSessionHandlers();
  }

  async _resolveTrackBlob(track) {
    if (!track) {
      return null;
    }
    if (typeof track.getBlob === "function") {
      return await track.getBlob();
    }
    return track.blob || null;
  }

  _cancelActivePendingMse(reason = "MSEセッションが中断されました") {
    if (typeof this._cancelPendingMse === "function") {
      const cancel = this._cancelPendingMse;
      this._cancelPendingMse = null;
      cancel(new MseCancelledError(reason));
    }
  }

  _waitForSourceOpen(ms, token) {
    return new Promise((resolve, reject) => {
      if (token !== this._sessionToken) {
        reject(new MseCancelledError());
        return;
      }
      if (ms.readyState === "open") {
        resolve();
        return;
      }
      if (ms.readyState === "ended") {
        reject(new MseFallbackError("MediaSourceが既に終了状態です"));
        return;
      }

      let settled = false;
      let timerId = null;
      const audioEl = this._audio;

      const cleanup = () => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        if (typeof ms.removeEventListener === "function") {
          ms.removeEventListener("sourceopen", onSourceOpen);
          ms.removeEventListener("sourceclose", onSourceClose);
          ms.removeEventListener("error", onMsError);
        }
        if (audioEl && typeof audioEl.removeEventListener === "function") {
          audioEl.removeEventListener("error", onAudioError);
        }
        if (this._cancelPendingMse === cancelFn) {
          this._cancelPendingMse = null;
        }
      };

      const finishResolve = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };

      const finishReject = (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const onSourceOpen = () => {
        if (token !== this._sessionToken) {
          finishReject(new MseCancelledError());
          return;
        }
        finishResolve();
      };

      const onSourceClose = () => {
        finishReject(
          new MseFallbackError("MediaSourceがオープン前にクローズされました")
        );
      };

      const onMsError = () => {
        finishReject(new MseFallbackError("MediaSourceでエラーが発生しました"));
      };

      const onAudioError = () => {
        const code = audioEl?.error?.code;
        finishReject(
          new MseFallbackError(
            code
              ? `audio要素エラー(code=${code})`
              : "audio要素でエラーが発生しました"
          )
        );
      };

      const cancelFn = (err) => {
        finishReject(err instanceof Error ? err : new MseCancelledError());
      };

      this._cancelPendingMse = cancelFn;

      if (typeof ms.addEventListener === "function") {
        ms.addEventListener("sourceopen", onSourceOpen);
        ms.addEventListener("sourceclose", onSourceClose);
        ms.addEventListener("error", onMsError);
      }
      if (audioEl && typeof audioEl.addEventListener === "function") {
        audioEl.addEventListener("error", onAudioError);
      }

      const timeoutMs = this._mseOpenTimeoutMs;
      timerId = setTimeout(() => {
        finishReject(
          new MseFallbackError(
            `MediaSourceの初期化がタイムアウトしました(${timeoutMs}ms)`
          )
        );
      }, timeoutMs);
    });
  }

  async _restartMseFromIndex(startIndex) {
    if (this._mode !== "mse" || this._mseTracks.length === 0) {
      return false;
    }
    const savedTracks = this._mseTracks.map((entry) => entry.track);
    const clampedIndex = Math.max(0, Math.min(startIndex, savedTracks.length - 1));
    const token = ++this._sessionToken;
    this._cleanupMseOnly();
    this._isLoading = true;
    this._emitState();

    try {
      const ok = await this._startMseSession(savedTracks, token, clampedIndex);
      if (token !== this._sessionToken) {
        return false;
      }
      this._isLoading = false;
      this._emitState();
      return ok;
    } catch (err) {
      if (token !== this._sessionToken) {
        return false;
      }
      if (isAutoplayBlockedError(err)) {
        this._isLoading = false;
        this._updateMediaSessionPlaybackState("paused");
        this._emitNotice(AUTOPLAY_BLOCKED_NOTICE);
        this._emitState();
        return false;
      }
      this._cleanupMseOnly();
      const reason = err?.message || String(err);
      this._emitNotice(
        `連続ストリーム切替(${reason}) ➔ RAM先読み再生へ自動フォールバックします。`
      );
      try {
        const ok = await this._startRamFallback(
          savedTracks.slice(clampedIndex),
          token
        );
        if (token !== this._sessionToken) {
          return false;
        }
        this._isLoading = false;
        this._emitState();
        return ok;
      } catch (ramErr) {
        if (token !== this._sessionToken) {
          return false;
        }
        this._isLoading = false;
        this._cleanupResources();
        this._mode = "idle";
        this._currentIndex = -1;
        this._emitError(ramErr);
        this._emitState();
        return false;
      }
    }
  }

  _isTimeBuffered(timeSec) {
    const sb = this._mseSession?.sb;
    if (!sb || !sb.buffered || sb.buffered.length === 0) {
      return false;
    }
    for (let i = 0; i < sb.buffered.length; i += 1) {
      if (timeSec >= sb.buffered.start(i) && timeSec <= sb.buffered.end(i)) {
        return true;
      }
    }
    return false;
  }

  async _prepareMseTrackBytes(entry, session) {
    const { ms, token } = session;
    const blob = await this._resolveTrackBlob(entry.track);
    if (token !== this._sessionToken) {
      return { status: "cancelled" };
    }
    if (ms.readyState !== "open") {
      throw new MseFallbackError("MediaSourceが途中でクローズされました");
    }
    if (!blob) {
      return { status: "empty" };
    }

    const declaredSize =
      typeof blob.size === "number" && Number.isFinite(blob.size)
        ? blob.size
        : null;
    if (
      declaredSize !== null &&
      session.totalPlaylistBytes + declaredSize > MAX_PLAYLIST_BYTES
    ) {
      return { status: "byte_limit" };
    }

    const ab = await blob.arrayBuffer();
    if (token !== this._sessionToken) {
      return { status: "cancelled" };
    }
    if (ms.readyState !== "open") {
      throw new MseFallbackError("MediaSourceが途中でクローズされました");
    }
    if (session.totalPlaylistBytes + ab.byteLength > MAX_PLAYLIST_BYTES) {
      return { status: "byte_limit" };
    }

    const rawBytes = new Uint8Array(ab);
    const clean = stripId3Tags(rawBytes);
    const header = parseMpegFrameHeader(clean);
    if (!header) {
      throw new MseFallbackError("MPEGフレームヘッダを検出できません");
    }
    if (!session.baseFormat) {
      session.baseFormat = {
        version: header.version,
        layer: header.layer,
        sampleRate: header.sampleRate,
        channels: header.channels,
      };
    } else if (
      header.sampleRate !== session.baseFormat.sampleRate ||
      header.channels !== session.baseFormat.channels ||
      header.version !== session.baseFormat.version ||
      header.layer !== session.baseFormat.layer
    ) {
      throw new MseFallbackError("トラック間のMP3サンプルレート/形式が不一致です");
    }

    return { status: "ok", clean, byteLength: ab.byteLength };
  }

  _rebuildTrackBoundsFromMseTracks() {
    this._trackBounds = this._mseTracks
      .filter((entry) => entry.state === "buffered")
      .map((entry) => ({
        index: entry.index,
        start: entry.start,
        end: entry.end,
        title: entry.title,
        artist: entry.artist,
        characterId: entry.characterId,
      }));
  }

  _getBufferedMseBytes() {
    let total = 0;
    for (const entry of this._mseTracks) {
      if (entry.state === "buffered") {
        total += entry.byteLength || 0;
      }
    }
    return total;
  }

  async _startMseSession(tracks, token, startIndex = 0, startOffsetSec = 0) {
    const ms = new globalThis.MediaSource();
    this._activeMseUrl = URL.createObjectURL(ms);
    this._mseTracks = tracks.map((track, index) => ({
      index,
      track,
      title: track?.title || `Track ${index + 1}`,
      artist: track?.artist || this._album,
      characterId: track?.characterId || "",
      charTrackIndex:
        typeof track?.charTrackIndex === "number" ? track.charTrackIndex : 0,
      start: 0,
      end: 0,
      byteLength: 0,
      state: index < startIndex ? "evicted" : "pending",
    }));
    this._trackBounds = [];
    this._currentIndex = startIndex;
    this._mode = "mse";

    const openPromise = this._waitForSourceOpen(ms, token);
    try {
      this._audio.src = this._activeMseUrl;
      this._applyAudioSettings();
    } catch (err) {
      this._cancelActivePendingMse("audio要素へのMediaSource設定に失敗しました");
      openPromise.catch(() => {});
      throw err;
    }

    await openPromise;
    if (token !== this._sessionToken) {
      return false;
    }
    if (ms.readyState !== "open") {
      throw new MseFallbackError("MediaSourceがオープン状態ではありません");
    }

    const sb = ms.addSourceBuffer("audio/mpeg");
    sb.mode = "sequence";

    const session = {
      ms,
      sb,
      token,
      nextAppendIndex: startIndex,
      totalPlaylistBytes: 0,
      baseFormat: null,
      pumping: false,
      pumpNeeded: false,
      waitingForSpace: false,
      endedStream: false,
    };
    this._mseSession = session;

    let appendedInSession = 0;
    for (let i = startIndex; i < this._mseTracks.length; i += 1) {
      if (token !== this._sessionToken) {
        return false;
      }
      if (ms.readyState !== "open") {
        throw new MseFallbackError("MediaSourceが途中でクローズされました");
      }

      if (
        appendedInSession > 0 &&
        this._getBufferedMseBytes() >= this._msePrefetchBytes
      ) {
        break;
      }

      const entry = this._mseTracks[i];
      const prep = await this._prepareMseTrackBytes(entry, session);
      if (prep.status === "cancelled") {
        return false;
      }
      if (prep.status === "empty") {
        entry.state = "skipped";
        session.nextAppendIndex = i + 1;
        continue;
      }
      if (prep.status === "byte_limit") {
        if (appendedInSession > 0) {
          this._mseTracks.length = i;
          this._emitNotice(
            `累計容量上限(100MB)に達したため先頭${this._mseTracks.length}曲を連続再生します。`
          );
          break;
        }
        throw new MseFallbackError("単一トラックが上限容量を超過しました");
      }

      const start =
        sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : 0;

      try {
        await this._appendSourceBuffer(sb, prep.clean, ms, token);
      } catch (err) {
        if (err && err.name === "MseFallbackError" && err.message === "QuotaExceededError") {
          if (appendedInSession > 0) {
            // Keep playing the initial buffered window and defer remaining tracks
            session.waitingForSpace = true;
            break;
          }
        }
        throw err;
      }

      if (token !== this._sessionToken) {
        return false;
      }
      if (ms.readyState !== "open") {
        throw new MseFallbackError("MediaSourceが途中でクローズされました");
      }

      const end =
        sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : start;
      session.totalPlaylistBytes += prep.byteLength;
      entry.start = start;
      entry.end = end;
      entry.byteLength = prep.byteLength;
      entry.state = "buffered";
      session.nextAppendIndex = i + 1;
      appendedInSession += 1;
      this._rebuildTrackBoundsFromMseTracks();
    }

    if (appendedInSession === 0) {
      throw new MseFallbackError("再生可能なMP3データが見つかりません");
    }

    if (
      session.nextAppendIndex >= this._mseTracks.length &&
      ms.readyState === "open" &&
      !sb.updating
    ) {
      ms.endOfStream();
      session.endedStream = true;
    }

    if (token !== this._sessionToken) {
      return false;
    }

    if (this._audio) {
      const initialEntry = this._mseTracks[startIndex];
      let targetTime = 0;
      if (initialEntry && initialEntry.state === "buffered") {
        targetTime = initialEntry.start || 0;
        if (startOffsetSec > 0 && initialEntry.end > initialEntry.start + 1) {
          targetTime = Math.min(
            initialEntry.end - 0.5,
            initialEntry.start + startOffsetSec
          );
        }
      }
      try {
        this._audio.currentTime = Math.max(0, targetTime);
      } catch (_) {
        // ignore if audio element is not yet seekable
      }
    }
    this._applyAudioSettings();
    this._syncMseTrackIndex(true);
    await this._audio.play();
    if (token === this._sessionToken && !session.endedStream) {
      this._scheduleMsePump();
    }
    return true;
  }

  _scheduleMsePump() {
    const session = this._mseSession;
    if (
      !session ||
      this._mode !== "mse" ||
      session.token !== this._sessionToken ||
      session.endedStream
    ) {
      return;
    }
    if (session.pumping) {
      session.pumpNeeded = true;
      return;
    }
    session.pumping = true;
    this._pumpMse(session)
      .catch(() => {
        // Errors inside background pump are handled cleanly inside _pumpMse
      })
      .finally(() => {
        session.pumping = false;
        if (
          session.pumpNeeded &&
          this._mseSession === session &&
          session.token === this._sessionToken &&
          !session.endedStream &&
          !session.waitingForSpace
        ) {
          session.pumpNeeded = false;
          this._scheduleMsePump();
        }
      });
  }

  async _evictPlayedMseBuffer(session, keepBehindSec) {
    const { sb, ms, token } = session;
    if (
      !sb ||
      typeof sb.remove !== "function" ||
      !sb.buffered ||
      sb.buffered.length === 0 ||
      ms.readyState !== "open" ||
      !this._audio
    ) {
      return false;
    }
    const currentTime = this._audio.currentTime || 0;
    const bufStart = sb.buffered.start(0);
    const evictEnd = Math.max(0, currentTime - keepBehindSec);
    if (evictEnd <= bufStart + 0.5) {
      return false;
    }
    await this._removeSourceBuffer(sb, bufStart, evictEnd, ms, token);
    if (token !== this._sessionToken || this._mseSession !== session) {
      return false;
    }
    const newStart = sb.buffered.length > 0 ? sb.buffered.start(0) : evictEnd;
    for (const entry of this._mseTracks) {
      if (entry.state === "buffered" && entry.end <= newStart + 0.05) {
        entry.state = "evicted";
      }
    }
    this._rebuildTrackBoundsFromMseTracks();
    return true;
  }

  _hasUpcomingBufferedTrack(session) {
    const currentTime = this._audio ? this._audio.currentTime || 0 : 0;
    for (let i = 0; i < session.nextAppendIndex; i += 1) {
      const entry = this._mseTracks[i];
      if (entry && entry.state === "buffered" && entry.end > currentTime + 0.5) {
        return true;
      }
    }
    return false;
  }

  async _pumpMse(session) {
    const { ms, sb, token } = session;
    while (
      this._mseSession === session &&
      this._mode === "mse" &&
      token === this._sessionToken &&
      ms.readyState === "open" &&
      !session.endedStream
    ) {
      session.pumpNeeded = false;

      // Always try freeing already-played audio to stay well below Chromium's 12 MiB limit
      const keepSec = session.waitingForSpace
        ? MSE_MIN_KEEP_BEHIND_SEC
        : MSE_KEEP_BEHIND_SEC;
      const freed = await this._evictPlayedMseBuffer(session, keepSec);
      if (freed) {
        session.waitingForSpace = false;
      }
      if (token !== this._sessionToken || this._mseSession !== session) {
        return;
      }

      if (session.nextAppendIndex >= this._mseTracks.length) {
        if (ms.readyState === "open" && !sb.updating) {
          ms.endOfStream();
          session.endedStream = true;
        }
        return;
      }

      const bufferedBytes = this._getBufferedMseBytes();
      const needsImmediateNext = !this._hasUpcomingBufferedTrack(session);
      if (bufferedBytes >= this._msePrefetchBytes && !needsImmediateNext) {
        return;
      }
      if (session.waitingForSpace) {
        return;
      }

      const i = session.nextAppendIndex;
      const entry = this._mseTracks[i];
      let prep;
      try {
        prep = await this._prepareMseTrackBytes(entry, session);
      } catch (err) {
        if (err && err.name === "MseFallbackError") {
          entry.state = "skipped";
          session.nextAppendIndex = i + 1;
          this._emitNotice(`トラックをスキップしました: ${err.message}`);
          continue;
        }
        return;
      }

      if (prep.status === "cancelled" || token !== this._sessionToken) {
        return;
      }
      if (prep.status === "empty") {
        entry.state = "skipped";
        session.nextAppendIndex = i + 1;
        continue;
      }
      if (prep.status === "byte_limit") {
        this._mseTracks.length = i;
        this._emitNotice(
          `累計容量上限(100MB)に達したため先頭${this._mseTracks.length}曲を連続再生します。`
        );
        if (ms.readyState === "open" && !sb.updating) {
          ms.endOfStream();
          session.endedStream = true;
        }
        return;
      }

      const start =
        sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : 0;

      try {
        await this._appendSourceBuffer(sb, prep.clean, ms, token);
      } catch (err) {
        if (err && err.name === "MseFallbackError" && err.message === "QuotaExceededError") {
          const emergencyFreed = await this._evictPlayedMseBuffer(
            session,
            MSE_MIN_KEEP_BEHIND_SEC
          );
          if (emergencyFreed) {
            continue;
          }
          session.waitingForSpace = true;
          return;
        }
        return;
      }

      if (token !== this._sessionToken || this._mseSession !== session) {
        return;
      }
      if (ms.readyState !== "open") {
        return;
      }

      const end =
        sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : start;
      session.totalPlaylistBytes += prep.byteLength;
      entry.start = start;
      entry.end = end;
      entry.byteLength = prep.byteLength;
      entry.state = "buffered";
      session.nextAppendIndex = i + 1;
      session.waitingForSpace = false;
      this._rebuildTrackBoundsFromMseTracks();
    }
  }

  _runSourceBufferOp(sb, ms, token, opLabel, invokeFn) {
    return new Promise((resolve, reject) => {
      if (token !== undefined && token !== this._sessionToken) {
        reject(new MseCancelledError());
        return;
      }
      if (ms && ms.readyState !== "open") {
        reject(new MseFallbackError("MediaSourceがオープン状態ではありません"));
        return;
      }

      let settled = false;
      let timerId = null;
      const audioEl = this._audio;

      const cleanup = () => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        if (typeof sb.removeEventListener === "function") {
          sb.removeEventListener("updateend", onEnd);
          sb.removeEventListener("error", onErr);
          sb.removeEventListener("abort", onAbort);
        }
        if (ms && typeof ms.removeEventListener === "function") {
          ms.removeEventListener("sourceclose", onSourceClose);
          ms.removeEventListener("error", onMsError);
        }
        if (audioEl && typeof audioEl.removeEventListener === "function") {
          audioEl.removeEventListener("error", onAudioError);
        }
        if (this._cancelPendingMse === cancelFn) {
          this._cancelPendingMse = null;
        }
      };

      const finishResolve = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };

      const finishReject = (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const onEnd = () => {
        if (token !== undefined && token !== this._sessionToken) {
          finishReject(new MseCancelledError());
          return;
        }
        finishResolve();
      };

      const onErr = () =>
        finishReject(new MseFallbackError(`SourceBuffer${opLabel}エラー`));

      const onAbort = () =>
        finishReject(new MseFallbackError(`SourceBuffer${opLabel}中断`));

      const onSourceClose = () =>
        finishReject(
          new MseFallbackError(
            `SourceBuffer${opLabel}中にMediaSourceがクローズされました`
          )
        );

      const onMsError = () =>
        finishReject(
          new MseFallbackError(
            `SourceBuffer${opLabel}中にMediaSourceでエラーが発生しました`
          )
        );

      const onAudioError = () => {
        const code = audioEl?.error?.code;
        finishReject(
          new MseFallbackError(
            code
              ? `SourceBuffer${opLabel}中にaudio要素エラー(code=${code})`
              : `SourceBuffer${opLabel}中にaudio要素でエラーが発生しました`
          )
        );
      };

      const cancelFn = (err) => {
        finishReject(err instanceof Error ? err : new MseCancelledError());
      };

      this._cancelPendingMse = cancelFn;

      if (typeof sb.addEventListener === "function") {
        sb.addEventListener("updateend", onEnd);
        sb.addEventListener("error", onErr);
        sb.addEventListener("abort", onAbort);
      }
      if (ms && typeof ms.addEventListener === "function") {
        ms.addEventListener("sourceclose", onSourceClose);
        ms.addEventListener("error", onMsError);
      }
      if (audioEl && typeof audioEl.addEventListener === "function") {
        audioEl.addEventListener("error", onAudioError);
      }

      const timeoutMs = this._mseAppendTimeoutMs;
      timerId = setTimeout(() => {
        finishReject(
          new MseFallbackError(
            `SourceBuffer${opLabel}がタイムアウトしました(${timeoutMs}ms)`
          )
        );
      }, timeoutMs);

      try {
        invokeFn();
      } catch (err) {
        if (err && err.name === "QuotaExceededError") {
          finishReject(new MseFallbackError("QuotaExceededError"));
        } else {
          finishReject(err);
        }
      }
    });
  }

  _appendSourceBuffer(sb, bytes, ms, token) {
    return this._runSourceBufferOp(sb, ms, token, "追記", () => {
      sb.appendBuffer(bytes);
    });
  }

  _removeSourceBuffer(sb, start, end, ms, token) {
    return this._runSourceBufferOp(sb, ms, token, "解放", () => {
      sb.remove(start, end);
    });
  }

  async _startRamFallback(tracks, token, startIndex = 0, startOffsetSec = 0) {
    this._cleanupResources();
    this._mode = "ram";
    this._ramTracks = [];

    let totalBytes = 0;
    let mappedStartIndex = 0;
    for (let i = 0; i < tracks.length; i += 1) {
      if (token !== this._sessionToken) {
        return false;
      }
      const track = tracks[i];
      const blob = await this._resolveTrackBlob(track);
      if (token !== this._sessionToken) {
        return false;
      }
      if (!blob) {
        continue;
      }
      const blobSize =
        typeof blob.size === "number" && Number.isFinite(blob.size)
          ? blob.size
          : 0;
      if (totalBytes + blobSize > MAX_PLAYLIST_BYTES) {
        if (this._ramTracks.length > 0) {
          this._emitNotice(
            `累計容量上限(100MB)に達したため先頭${this._ramTracks.length}曲を再生します。`
          );
          break;
        }
        throw new Error("単一トラックが上限容量を超過しました");
      }
      totalBytes += blobSize;
      if (i === startIndex) {
        mappedStartIndex = this._ramTracks.length;
      }
      // Reuse the original Blob directly to avoid duplicating bytes in RAM
      this._ramTracks.push({
        index: this._ramTracks.length,
        url: URL.createObjectURL(blob),
        title: track.title || `Track ${this._ramTracks.length + 1}`,
        artist: track.artist || this._album,
        characterId: track.characterId || "",
        charTrackIndex:
          typeof track.charTrackIndex === "number" ? track.charTrackIndex : 0,
      });
    }

    if (this._ramTracks.length === 0) {
      this._mode = "idle";
      this._emitNotice("再生できる音声データがありませんでした。");
      return false;
    }

    const safeStart = Math.max(
      0,
      Math.min(this._ramTracks.length - 1, mappedStartIndex)
    );
    await this._playRamIndex(safeStart, token, startOffsetSec);
    return true;
  }

  async _playRamIndex(index, token, startOffsetSec = 0) {
    if (
      token !== this._sessionToken ||
      !this._audio ||
      index < 0 ||
      index >= this._ramTracks.length
    ) {
      return;
    }
    this._currentIndex = index;
    const item = this._ramTracks[index];
    this._pendingSeekOffsetSec = startOffsetSec > 0 ? startOffsetSec : 0;
    this._audio.src = item.url;
    if (typeof this._audio.load === "function") {
      this._audio.load();
    }
    if (this._pendingSeekOffsetSec > 0) {
      this._tryApplyPendingSeek();
    }
    this._applyAudioSettings();
    this._updateMediaSessionMetadata(item.title, item.artist);
    if (this._onTrackChange) {
      this._onTrackChange(item, index, this._ramTracks.length);
    }
    await this._audio.play();
    if (token !== this._sessionToken) {
      return;
    }
    if (this._pendingSeekOffsetSec > 0) {
      this._tryApplyPendingSeek();
    }
    this._updateMediaSessionPlaybackState("playing");
    this._emitState();
  }

  _tryApplyPendingSeek() {
    if (!this._audio || this._pendingSeekOffsetSec <= 0) {
      return;
    }
    const dur = this._audio.duration;
    if (typeof dur === "number" && Number.isFinite(dur) && dur > 1) {
      const target = Math.min(Math.max(0, dur - 0.5), this._pendingSeekOffsetSec);
      try {
        this._audio.currentTime = target;
        this._pendingSeekOffsetSec = 0;
      } catch (_) {
        // Retry once metadata finishes loading
      }
    }
  }

  _handleLoadedMetadata() {
    this._tryApplyPendingSeek();
    this._applyAudioSettings();
  }

  _syncMseTrackIndex(force = false) {
    if (this._mode !== "mse" || this._mseTracks.length === 0 || !this._audio) {
      return;
    }
    const t = this._audio.currentTime || 0;
    const bufferedEntries = this._mseTracks.filter((b) => b.state === "buffered");
    if (bufferedEntries.length === 0) {
      return;
    }
    let matched = bufferedEntries.find(
      (b) => t >= b.start - 0.1 && t < b.end
    );
    if (!matched) {
      matched =
        t < bufferedEntries[0].start
          ? bufferedEntries[0]
          : bufferedEntries[bufferedEntries.length - 1];
    }
    const idx = matched.index;
    const prevIdx = this._currentIndex;
    if (force || idx !== prevIdx) {
      const crossedForwardForSleep =
        !force &&
        this._sleepMode === "track_end" &&
        prevIdx >= 0 &&
        idx > prevIdx;
      this._currentIndex = idx;
      this._updateMediaSessionMetadata(matched.title, matched.artist);
      if (this._onTrackChange) {
        this._onTrackChange(matched, idx, this._mseTracks.length);
      }
      if (crossedForwardForSleep) {
        this._clearSleepTimer(false);
        this.pause();
        this._emitNotice("🌙 この曲の終了で再生を停止しました。");
      }
      this._emitState();
    }
  }

  _applyAudioSettings() {
    if (!this._audio) {
      return;
    }
    this._audio.playbackRate = this._playbackRate;
    this._audio.defaultPlaybackRate = this._playbackRate;
    this._audio.muted = this._muted;
    this._updateMediaSessionPosition();
  }

  _updateMediaSessionMetadata(title, artist) {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
      return;
    }
    try {
      if (typeof globalThis.MediaMetadata === "function") {
        navigator.mediaSession.metadata = new globalThis.MediaMetadata({
          title,
          artist,
          album: this._album,
          artwork: this._artwork,
        });
      }
      navigator.mediaSession.setActionHandler("play", () => {
        this.play().catch(() => {});
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        this.pause();
      });
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        this.next().catch(() => {});
      });
      navigator.mediaSession.setActionHandler("previoustrack", () => {
        this.prev().catch(() => {});
      });
      navigator.mediaSession.setActionHandler("stop", () => {
        this.stop();
      });
      navigator.mediaSession.setActionHandler("seekto", (details) => {
        if (
          this._audio &&
          details &&
          typeof details.seekTime === "number" &&
          Number.isFinite(details.seekTime)
        ) {
          this._audio.currentTime = Math.max(0, details.seekTime);
          this._applyAudioSettings();
          if (this._mode === "mse") {
            this._syncMseTrackIndex(true);
            this._scheduleMsePump();
          }
        }
      });
      this._updateMediaSessionPosition();
    } catch (_) {
      // Ignore MediaSession errors on unsupported platforms
    }
  }

  _updateMediaSessionPlaybackState(state) {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
      return;
    }
    try {
      navigator.mediaSession.playbackState = state;
    } catch (_) {
      // ignore
    }
  }

  _updateMediaSessionPosition() {
    if (
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator) ||
      typeof navigator.mediaSession.setPositionState !== "function" ||
      !this._audio
    ) {
      return;
    }
    const duration = this._audio.duration;
    if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: this._playbackRate,
          position: Math.max(0, Math.min(this._audio.currentTime || 0, duration)),
        });
      } catch (_) {
        // ignore
      }
    }
  }

  _clearMediaSessionHandlers() {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
      return;
    }
    for (const action of [
      "play",
      "pause",
      "nexttrack",
      "previoustrack",
      "stop",
      "seekto",
    ]) {
      try {
        navigator.mediaSession.setActionHandler(action, null);
      } catch (_) {
        // ignore
      }
    }
  }

  _cleanupMseOnly() {
    this._cancelActivePendingMse("MSEリソースが解放されました");
    this._mseSession = null;
    if (this._activeMseUrl) {
      try {
        URL.revokeObjectURL(this._activeMseUrl);
      } catch (_) {
        // ignore
      }
      this._activeMseUrl = null;
    }
    this._trackBounds = [];
    if (this._audio) {
      try {
        this._audio.removeAttribute("src");
        if (typeof this._audio.load === "function") {
          this._audio.load();
        }
      } catch (_) {
        // ignore
      }
    }
  }

  _cleanupResources() {
    this._cleanupMseOnly();
    this._mseTracks = [];
    for (const item of this._ramTracks) {
      if (item && item.url) {
        try {
          URL.revokeObjectURL(item.url);
        } catch (_) {
          // ignore
        }
      }
    }
    this._ramTracks = [];
  }

  _handleTimeUpdate() {
    if (this._mode === "mse") {
      this._syncMseTrackIndex(false);
      this._scheduleMsePump();
    }
  }

  _handleEnded() {
    if (this._mode === "mse") {
      if (this._sleepMode === "track_end") {
        this._clearSleepTimer(false);
        this._emitNotice("🌙 この曲の終了で再生を停止しました。");
      }
      this._updateMediaSessionPlaybackState("none");
      this._emitState();
      return;
    }
    if (this._mode === "ram") {
      if (this._sleepMode === "track_end") {
        this._clearSleepTimer(false);
        this._updateMediaSessionPlaybackState("paused");
        this._emitNotice("🌙 この曲の終了で再生を停止しました。");
        this._emitState();
        return;
      }
      const nextIdx = this._currentIndex + 1;
      if (nextIdx < this._ramTracks.length) {
        this._playRamIndex(nextIdx, this._sessionToken).catch((err) => {
          if (isAutoplayBlockedError(err)) {
            this._updateMediaSessionPlaybackState("paused");
            this._emitNotice(AUTOPLAY_BLOCKED_NOTICE);
            this._emitState();
            return;
          }
          this._emitError(err);
        });
      } else {
        this._updateMediaSessionPlaybackState("none");
        this._emitState();
      }
    }
  }

  _handlePlay() {
    this._applyAudioSettings();
    this._updateMediaSessionPlaybackState("playing");
    this._emitState();
  }

  _handlePause() {
    this._updateMediaSessionPlaybackState("paused");
    this._emitState();
  }

  _emitState() {
    if (this._onStateChange) {
      try {
        this._onStateChange(this.getState());
      } catch (_) {
        // ignore listener error
      }
    }
  }

  _emitNotice(msg) {
    this._lastNotice = msg;
    if (this._onNotice) {
      try {
        this._onNotice(msg);
      } catch (_) {
        // ignore
      }
    }
  }

  _emitError(err) {
    if (this._onError) {
      try {
        this._onError(err);
      } catch (_) {
        // ignore
      }
    }
  }
}
