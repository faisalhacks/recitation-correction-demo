"use client";

/**
 * Custom player for a turn's recording.
 *
 * Not `<audio controls>`: the native bar offers a download entry and a speed
 * menu, and this recording is not the student's to export or share from here.
 *
 * API
 *   <RecordingPlayer ref={handle} src={url} durationMs={...} ticks={[...]} />
 *   handle.current.playClip(offsetMs)   seek to the clip window and play it
 *   onClipChange(offsetMs | null)       fired when a clip starts and when it ends
 *
 * Summary rows drive the player through the ref handle. `playClip` is the only
 * thing a row needs, and a handle keeps the element, the stop timer and the
 * seek workaround in one place instead of leaking them into the screen.
 * Playback only ever begins from a click that reaches `playClip` or the play
 * button, so autoplay policy never applies.
 */

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";

import { WINDOW_POST_ROLL_MS, WINDOW_PRE_ROLL_MS } from "@/lib/labelExport";
import { fmtCallTime, t } from "@/lib/i18n";

export type RecordingPlayerHandle = {
  /** Play the window around a mark, using the same window the export claims. */
  playClip: (offsetMs: number) => void;
};

/** Half the native thumb width; keeps tick marks aligned with the thumb centre. */
const THUMB_INSET_PX = 8;

export function RecordingPlayer({
  ref,
  src,
  durationMs,
  ticks,
  onClipChange,
}: {
  ref?: Ref<RecordingPlayerHandle>;
  /** Object URL from `useRecordingAudio`. */
  src: string;
  /**
   * The recording's length from the log. The element's own duration is not
   * used for display or seeking, see the priming note below.
   */
  durationMs: number;
  /** Offsets, in ms into the audio, to draw as tick marks on the scrubber. */
  ticks: readonly number[];
  onClipChange?: (offsetMs: number | null) => void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [positionMs, setPositionMs] = useState(0);
  const [primed, setPrimed] = useState(false);

  /** Where the running clip stops, and which mark asked for it. */
  const clipRef = useRef<{ offsetMs: number; endMs: number } | null>(null);
  /** A clip requested before priming finished; started as soon as it does. */
  const pendingRef = useRef<number | null>(null);
  /** True while the priming seek is in flight, so its events are ignored. */
  const primingRef = useRef(false);
  const onClipChangeRef = useRef(onClipChange);
  useEffect(() => {
    onClipChangeRef.current = onClipChange;
  });

  const total = Math.max(0, durationMs);

  const endClip = () => {
    if (clipRef.current === null) return;
    clipRef.current = null;
    onClipChangeRef.current?.(null);
  };

  const startClip = (offsetMs: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const startMs = Math.max(0, offsetMs - WINDOW_PRE_ROLL_MS);
    clipRef.current = {
      offsetMs,
      endMs: Math.min(total, offsetMs + WINDOW_POST_ROLL_MS),
    };
    audio.currentTime = startMs / 1000;
    setPositionMs(startMs);
    onClipChangeRef.current?.(offsetMs);
    audio.play().catch(() => {
      clipRef.current = null;
      onClipChangeRef.current?.(null);
      setPlaying(false);
    });
  };

  useImperativeHandle(ref, () => ({
    playClip: (offsetMs: number) => {
      if (!primed) {
        pendingRef.current = offsetMs;
        return;
      }
      startClip(offsetMs);
    },
  }));

  /**
   * MediaRecorder WebM has no duration in its header. Chrome reports
   * `audio.duration === Infinity` for it and seeking is unreliable until the
   * browser has scanned to the end. Seeking to an enormous time forces that
   * scan; once `durationchange` reports a real value the element is rewound to
   * the start. Everything the UI shows still comes from the log's `durationMs`,
   * because even after the scan the element's value can be off.
   */
  const handleLoadedMetadata = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (Number.isFinite(audio.duration)) {
      setPrimed(true);
      return;
    }
    primingRef.current = true;
    audio.addEventListener(
      "durationchange",
      () => {
        audio.currentTime = 0;
        primingRef.current = false;
        setPositionMs(0);
        setPrimed(true);
      },
      { once: true },
    );
    audio.currentTime = 1e101;
  };

  // A clip asked for before priming finished starts once the element is ready.
  useEffect(() => {
    if (!primed || pendingRef.current === null) return;
    const offsetMs = pendingRef.current;
    pendingRef.current = null;
    startClip(offsetMs);
    // startClip only reads refs and stable state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primed]);

  // `timeupdate` fires about four times a second, which would let a clip run a
  // quarter second past its end. While playing, a frame loop checks instead.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const audio = audioRef.current;
      if (audio && !primingRef.current) {
        const ms = Math.min(total, audio.currentTime * 1000);
        setPositionMs(ms);
        const clip = clipRef.current;
        if (clip && ms >= clip.endMs) {
          audio.pause();
          endClip();
          return;
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, total]);

  // Leaving the screen must stop the sound.
  useEffect(() => {
    const audio = audioRef.current;
    return () => audio?.pause();
  }, []);

  const toggle = () => {
    const audio = audioRef.current;
    if (!audio || !primed) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    // The user took over from a clip, so the old stop point no longer applies.
    endClip();
    if (audio.currentTime * 1000 >= total - 50) audio.currentTime = 0;
    audio.play().catch(() => setPlaying(false));
  };

  const onScrub = (valueMs: number) => {
    const audio = audioRef.current;
    if (!audio || !primed) return;
    endClip();
    audio.currentTime = valueMs / 1000;
    setPositionMs(valueMs);
  };

  const cur = fmtCallTime(positionMs / 1000);
  const end = fmtCallTime(total / 1000);

  return (
    <div className="flex items-center gap-3">
      <audio
        ref={audioRef}
        src={src}
        preload="auto"
        onLoadedMetadata={handleLoadedMetadata}
        onPlay={() => setPlaying(true)}
        onPause={() => {
          setPlaying(false);
          // A pause that was not the clip's own end (tab hidden, headset
          // unplugged) leaves nothing playing, so the row must stop saying so.
          endClip();
        }}
        onEnded={() => {
          setPlaying(false);
          setPositionMs(total);
          endClip();
        }}
      />

      <button
        type="button"
        onClick={toggle}
        disabled={!primed}
        aria-label={playing ? t.playback.pause : t.playback.play}
        className="shrink-0 w-11 h-11 grid place-items-center rounded-full bg-green text-green-glow border border-green hover:bg-[#397f68] disabled:opacity-45"
      >
        {/* Triangle and bars are drawn, not glyphs, so the icon does not
            mirror or shift with the document direction. */}
        {playing ? (
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="3" y="2" width="3.5" height="12" rx="1" fill="currentColor" />
            <rect x="9.5" y="2" width="3.5" height="12" rx="1" fill="currentColor" />
          </svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 2.5v11l9-5.5z" fill="currentColor" />
          </svg>
        )}
      </button>

      {/* A clock and a scrubber run left to right in every language. */}
      <div dir="ltr" className="relative grow min-w-0 h-11 flex items-center">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 h-3 -translate-y-1/2"
          style={{ insetInline: THUMB_INSET_PX }}
        >
          {total > 0
            ? ticks.map((offsetMs, i) => (
                <span
                  key={`${offsetMs}-${i}`}
                  className="absolute top-0 h-3 w-0.5 -translate-x-1/2 rounded-full bg-fg/55"
                  style={{ left: `${Math.min(100, (offsetMs / total) * 100)}%` }}
                />
              ))
            : null}
        </div>
        <input
          type="range"
          dir="ltr"
          min={0}
          max={Math.max(1, Math.round(total))}
          step={50}
          value={Math.min(Math.round(positionMs), Math.round(total))}
          disabled={!primed}
          onChange={(e) => onScrub(Number(e.target.value))}
          aria-label={t.playback.seekAria}
          aria-valuetext={t.playback.positionAria(cur, end)}
          className="relative w-full accent-green-bright disabled:opacity-45"
        />
      </div>

      <span
        dir="ltr"
        className="shrink-0 text-xs text-muted tabular-nums text-end min-w-[4.5rem]"
      >
        {cur} / {end}
      </span>
    </div>
  );
}
