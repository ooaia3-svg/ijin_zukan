/**
 * Pluggable Web Audio API sound-effect engine for SRPG battle feedback.
 * Supports jan(100ms) -> ken(100ms) -> pon(200ms) rhythm beats,
 * strict global mute, custom SE registration, and silent fallback.
 */

export class SfxEngine {
  constructor(options = {}) {
    this._muted = Boolean(options.muted);
    this._volume =
      typeof options.volume === "number" && Number.isFinite(options.volume)
        ? Math.min(1, Math.max(0, options.volume))
        : 0.18;
    this._ctx = null;
    this._unavailable = false;
    this._customSounds = new Map();
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    return this._muted;
  }

  isMuted() {
    return this._muted;
  }

  /**
   * Register (or unregister with null) a custom sound callback by key.
   * Supported keys: "select", "move", "win", "lose", "draw", "victory", "defeat",
   * "janken", "janken_jan", "janken_ken", "janken_pon".
   */
  registerCustomSound(name, handler) {
    if (typeof name !== "string" || name.trim() === "") {
      return false;
    }
    const key = name.trim();
    if (handler === null || handler === undefined) {
      this._customSounds.delete(key);
      return true;
    }
    if (typeof handler !== "function") {
      return false;
    }
    this._customSounds.set(key, handler);
    return true;
  }

  /**
   * Initialize or resume Web Audio context inside a user gesture.
   * Returns true if audio context is usable, false on silent fallback.
   */
  unlock() {
    if (this._unavailable) {
      return false;
    }
    try {
      const ctx = this._ensureContext();
      if (!ctx) {
        return false;
      }
      if (ctx.state === "suspended" && typeof ctx.resume === "function") {
        ctx.resume().catch(() => {});
      }
      return true;
    } catch (_) {
      this._unavailable = true;
      return false;
    }
  }

  playSelect() {
    return this._dispatch("select", () => {
      this._playToneSeq([{ freq: 660, duration: 0.06, type: "triangle", gain: 0.8 }]);
    });
  }

  playMove() {
    return this._dispatch("move", () => {
      this._playToneSeq([
        { freq: 330, duration: 0.04, type: "triangle", gain: 0.7 },
        { freq: 440, duration: 0.05, delay: 0.04, type: "triangle", gain: 0.7 },
      ]);
    });
  }

  playWin() {
    return this._dispatch("win", () => {
      this._playToneSeq([
        { freq: 523.25, duration: 0.07, type: "triangle", gain: 0.85 },
        { freq: 659.25, duration: 0.07, delay: 0.07, type: "triangle", gain: 0.9 },
        { freq: 783.99, duration: 0.12, delay: 0.14, type: "triangle", gain: 1.0 },
      ]);
    });
  }

  playLose() {
    return this._dispatch("lose", () => {
      this._playToneSeq([
        { freq: 392.0, duration: 0.08, type: "sawtooth", gain: 0.55 },
        { freq: 311.13, duration: 0.09, delay: 0.08, type: "sawtooth", gain: 0.55 },
        { freq: 261.63, duration: 0.14, delay: 0.17, type: "sawtooth", gain: 0.5 },
      ]);
    });
  }

  playDraw() {
    return this._dispatch("draw", () => {
      this._playToneSeq([
        { freq: 440.0, duration: 0.06, type: "square", gain: 0.45 },
        { freq: 440.0, duration: 0.07, delay: 0.08, type: "square", gain: 0.45 },
      ]);
    });
  }

  playVictory() {
    return this._dispatch("victory", () => {
      this._playToneSeq([
        { freq: 523.25, duration: 0.09, type: "triangle", gain: 0.9 },
        { freq: 659.25, duration: 0.09, delay: 0.09, type: "triangle", gain: 0.9 },
        { freq: 783.99, duration: 0.09, delay: 0.18, type: "triangle", gain: 0.95 },
        { freq: 1046.5, duration: 0.24, delay: 0.27, type: "triangle", gain: 1.0 },
      ]);
    });
  }

  playDefeat() {
    return this._dispatch("defeat", () => {
      this._playToneSeq([
        { freq: 392.0, duration: 0.11, type: "triangle", gain: 0.8 },
        { freq: 349.23, duration: 0.11, delay: 0.12, type: "triangle", gain: 0.75 },
        { freq: 311.13, duration: 0.11, delay: 0.24, type: "triangle", gain: 0.7 },
        { freq: 261.63, duration: 0.24, delay: 0.36, type: "triangle", gain: 0.65 },
      ]);
    });
  }

  /**
   * Play janken rhythm beat: "jan" (100ms), "ken" (100ms), or "pon" (200ms).
   */
  playJankenBeat(step) {
    if (this._muted) {
      return false;
    }
    const normalized =
      step === "jan" || step === "ken" || step === "pon" ? step : null;
    if (!normalized) {
      return false;
    }

    const specificKey = `janken_${normalized}`;
    if (this._customSounds.has(specificKey)) {
      return this._runCustom(specificKey, normalized);
    }
    if (this._customSounds.has("janken")) {
      return this._runCustom("janken", normalized);
    }

    if (normalized === "jan") {
      return this._playToneSeq([
        { freq: 440.0, duration: 0.09, type: "triangle", gain: 0.85 },
      ]);
    }
    if (normalized === "ken") {
      return this._playToneSeq([
        { freq: 523.25, duration: 0.09, type: "triangle", gain: 0.9 },
      ]);
    }
    // "pon" (200ms bright accent)
    return this._playToneSeq([
      { freq: 659.25, duration: 0.07, type: "triangle", gain: 0.95 },
      { freq: 880.0, duration: 0.13, delay: 0.06, type: "triangle", gain: 1.0 },
    ]);
  }

  _dispatch(key, defaultFn) {
    if (this._muted) {
      return false;
    }
    if (this._customSounds.has(key)) {
      return this._runCustom(key);
    }
    try {
      defaultFn();
      return true;
    } catch (_) {
      return false;
    }
  }

  _runCustom(key, arg) {
    try {
      const fn = this._customSounds.get(key);
      if (typeof fn === "function") {
        fn(arg);
        return true;
      }
    } catch (_) {
      // Silent fallback on custom sound failure
    }
    return false;
  }

  _ensureContext() {
    if (this._unavailable) {
      return null;
    }
    if (this._ctx) {
      return this._ctx;
    }
    const AudioCtx =
      typeof globalThis.AudioContext === "function"
        ? globalThis.AudioContext
        : typeof globalThis.webkitAudioContext === "function"
          ? globalThis.webkitAudioContext
          : null;
    if (!AudioCtx) {
      this._unavailable = true;
      return null;
    }
    try {
      this._ctx = new AudioCtx();
      return this._ctx;
    } catch (_) {
      this._unavailable = true;
      return null;
    }
  }

  _playToneSeq(notes) {
    if (this._muted || this._unavailable) {
      return false;
    }
    try {
      const ctx = this._ensureContext();
      if (!ctx) {
        return false;
      }
      if (ctx.state === "suspended" && typeof ctx.resume === "function") {
        ctx.resume().catch(() => {});
      }
      const baseTime = ctx.currentTime;
      for (const note of notes) {
        const start = baseTime + (note.delay || 0);
        const dur = Math.max(0.015, note.duration || 0.06);
        const peakGain = Math.max(
          0.001,
          Math.min(1, this._volume * (note.gain || 1))
        );

        const osc = ctx.createOscillator();
        const gainNode = ctx.createGain();
        osc.type = note.type || "triangle";
        osc.frequency.setValueAtTime(note.freq, start);

        gainNode.gain.setValueAtTime(0.0001, start);
        gainNode.gain.linearRampToValueAtTime(peakGain, start + 0.008);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, start + dur);

        osc.connect(gainNode);
        gainNode.connect(ctx.destination);

        osc.start(start);
        osc.stop(start + dur + 0.01);
      }
      return true;
    } catch (_) {
      return false;
    }
  }
}
