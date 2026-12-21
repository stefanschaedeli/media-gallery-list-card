/**
 * Client-side video posters for media sources that omit `thumbnail`
 * (notably Home Assistant local `/media` mp4s).
 *
 * Design goals:
 * - Do not block the list: callers render first, then fill posters async
 * - Cap concurrency so a grid of clips does not stampede resolve+decode
 * - Cap canvas size so poster blobs stay small
 * - Cache by media_content_id for the card lifetime
 * - Skip HLS (same constraint as ClipPreloader)
 * - Abort cleanly on config change / disconnect
 *
 * Future (not in this path): optional jpg/webp sidecars next to each mp4
 * would avoid re-decoding video in the browser for large clips.
 */

import { resolveMedia, signPathIfNeeded } from "./ha-api";
import { isHlsMime, type HomeAssistant } from "./types";

const POSTER_CONCURRENCY = 2;
const POSTER_MAX_WIDTH = 320;
const SEEK_SECONDS = 0.5;
const CAPTURE_TIMEOUT_MS = 12_000;
const JPEG_QUALITY = 0.72;

type CacheEntry =
  | { kind: "url"; url: string; revoke?: () => void }
  | { kind: "failed" };

interface PosterResult {
  url: string;
  revoke?: () => void;
}

export class VideoPosterCache {
  private _cache = new Map<string, CacheEntry>();
  private _inflight = new Map<string, Promise<string | undefined>>();
  private _generation = 0;
  private _active = 0;
  private _waiters: Array<() => void> = [];
  private _controllers = new Set<AbortController>();

  /** Abort in-flight work. Keeps successful cache entries. */
  public cancelPending(): void {
    this._generation += 1;
    for (const controller of this._controllers) {
      controller.abort();
    }
    this._controllers.clear();
    this._inflight.clear();
    // _active is not reset: aborted tasks release their slot in _withSlot's finally.
    const waiters = this._waiters.splice(0);
    for (const wake of waiters) wake();
  }

  public dispose(): void {
    this.cancelPending();
    for (const entry of this._cache.values()) {
      if (entry.kind === "url") entry.revoke?.();
    }
    this._cache.clear();
  }

  /**
   * Cached poster URL if present, `null` if permanently failed,
   * or `undefined` if never attempted.
   */
  public peek(contentId: string): string | null | undefined {
    const entry = this._cache.get(contentId);
    if (!entry) return undefined;
    if (entry.kind === "failed") return null;
    return entry.url;
  }

  public async get(
    hass: HomeAssistant,
    contentId: string,
    mimeHint?: string
  ): Promise<string | undefined> {
    const cached = this.peek(contentId);
    if (cached !== undefined) return cached ?? undefined;

    const existing = this._inflight.get(contentId);
    if (existing) return existing;

    if (mimeHint && isHlsMime(mimeHint)) {
      this._cache.set(contentId, { kind: "failed" });
      return undefined;
    }

    const generation = this._generation;
    const promise = this._withSlot(async () => {
      if (generation !== this._generation) return undefined;
      const controller = new AbortController();
      this._controllers.add(controller);
      try {
        const outcome = await this._capture(hass, contentId, controller.signal);
        if (generation !== this._generation) {
          outcome.poster?.revoke?.();
          return undefined;
        }
        if (outcome.poster) {
          this._cache.set(contentId, {
            kind: "url",
            url: outcome.poster.url,
            revoke: outcome.poster.revoke,
          });
          return outcome.poster.url;
        }
        if (outcome.permanentFailure) {
          this._cache.set(contentId, { kind: "failed" });
        }
        // Soft miss (timeout / abort / empty frame): leave uncached for retry.
        return undefined;
      } catch (err) {
        console.debug("media-gallery-list-card: poster capture failed", err);
        return undefined;
      } finally {
        this._controllers.delete(controller);
        this._inflight.delete(contentId);
      }
    });

    this._inflight.set(contentId, promise);
    return promise;
  }

  private async _withSlot<T>(fn: () => Promise<T>): Promise<T | undefined> {
    const generation = this._generation;
    if (this._active >= POSTER_CONCURRENCY) {
      await new Promise<void>((resolve) => this._waiters.push(resolve));
    }
    if (generation !== this._generation) return undefined;
    this._active += 1;
    try {
      return await fn();
    } finally {
      this._active -= 1;
      const next = this._waiters.shift();
      if (next) next();
    }
  }

  private async _capture(
    hass: HomeAssistant,
    contentId: string,
    signal: AbortSignal
  ): Promise<{ poster?: PosterResult; permanentFailure?: boolean }> {
    if (signal.aborted) return {};
    const resolved = await resolveMedia(hass, contentId);
    if (signal.aborted) return {};
    if (isHlsMime(resolved.mime_type)) return { permanentFailure: true };
    const url = await signPathIfNeeded(hass, resolved.url);
    if (signal.aborted) return {};
    return captureFrameFromVideoUrl(url, signal);
  }
}

function captureFrameFromVideoUrl(
  url: string,
  signal: AbortSignal
): Promise<{ poster?: PosterResult; permanentFailure?: boolean }> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({});
      return;
    }

    const video = document.createElement("video");
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    // auto: metadata-only often leaves seekable empty, so seek never lands a frame.
    video.preload = "auto";

    let settled = false;
    let seekHandler: (() => void) | undefined;
    let loadedDataHandler: (() => void) | undefined;

    const finish = (outcome: {
      poster?: PosterResult;
      permanentFailure?: boolean;
    }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      signal.removeEventListener("abort", onAbort);
      if (seekHandler) {
        video.removeEventListener("seeked", seekHandler);
        seekHandler = undefined;
      }
      if (loadedDataHandler) {
        video.removeEventListener("loadeddata", loadedDataHandler);
        loadedDataHandler = undefined;
      }
      try {
        video.pause();
      } catch {
        /* ignore */
      }
      video.removeAttribute("src");
      video.load();
      resolve(outcome);
    };

    const onAbort = () => finish({});
    signal.addEventListener("abort", onAbort, { once: true });
    const timeoutId = window.setTimeout(() => finish({}), CAPTURE_TIMEOUT_MS);

    const encodeCanvas = (canvas: HTMLCanvasElement): void => {
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            try {
              finish({
                poster: { url: canvas.toDataURL("image/jpeg", JPEG_QUALITY) },
              });
            } catch {
              finish({});
            }
            return;
          }
          const objectUrl = URL.createObjectURL(blob);
          finish({
            poster: {
              url: objectUrl,
              revoke: () => URL.revokeObjectURL(objectUrl),
            },
          });
        },
        "image/jpeg",
        JPEG_QUALITY
      );
    };

    const draw = (): void => {
      if (signal.aborted) {
        finish({});
        return;
      }
      if (!video.videoWidth || !video.videoHeight) {
        // No decodable video track (e.g. HEVC in Chrome): do not retry on every load.
        finish({ permanentFailure: true });
        return;
      }
      try {
        const scale = Math.min(1, POSTER_MAX_WIDTH / video.videoWidth);
        const width = Math.max(1, Math.round(video.videoWidth * scale));
        const height = Math.max(1, Math.round(video.videoHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          finish({});
          return;
        }
        ctx.drawImage(video, 0, 0, width, height);
        encodeCanvas(canvas);
      } catch {
        finish({});
      }
    };

    /**
     * Do not wait on requestVideoFrameCallback while paused: Chrome/Edge often
     * never fire it without playback, so captures hang until CAPTURE_TIMEOUT_MS
     * and tiles stay as play icons. Brief muted play forces a decoded frame.
     */
    const drawAfterDecodedFrame = (): void => {
      if (signal.aborted || settled) return;
      const paint = () => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => draw());
        });
      };
      const playAttempt = video.play();
      if (playAttempt && typeof playAttempt.then === "function") {
        playAttempt
          .then(() => {
            try {
              video.pause();
            } catch {
              /* ignore */
            }
            paint();
          })
          .catch(() => paint());
        return;
      }
      paint();
    };

    const seekToTime = (seekTo: number): void => {
      if (seekTo <= 0) {
        drawAfterDecodedFrame();
        return;
      }
      if (video.seekable.length === 0) {
        drawAfterDecodedFrame();
        return;
      }
      seekHandler = () => {
        seekHandler = undefined;
        drawAfterDecodedFrame();
      };
      video.addEventListener("seeked", seekHandler);
      try {
        video.currentTime = seekTo;
      } catch {
        if (seekHandler) video.removeEventListener("seeked", seekHandler);
        seekHandler = undefined;
        drawAfterDecodedFrame();
      }
    };

    const seekThenDraw = (): void => {
      const duration = video.duration;
      const seekTo =
        Number.isFinite(duration) && duration > SEEK_SECONDS
          ? SEEK_SECONDS
          : Number.isFinite(duration) && duration > 0
            ? Math.min(SEEK_SECONDS, duration * 0.1)
            : 0;

      if (seekTo > 0 && video.seekable.length === 0) {
        // Wait one more ready event so progressive mp4s expose a seek range.
        const onReady = () => {
          if (loadedDataHandler !== onReady) return;
          loadedDataHandler = undefined;
          video.removeEventListener("loadeddata", onReady);
          seekToTime(seekTo);
        };
        loadedDataHandler = onReady;
        video.addEventListener("loadeddata", onReady, { once: true });
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          onReady();
        }
        return;
      }

      seekToTime(seekTo);
    };

    video.addEventListener(
      "error",
      () => finish({ permanentFailure: true }),
      { once: true }
    );
    video.addEventListener("loadedmetadata", seekThenDraw, { once: true });
    video.src = url;
  });
}
