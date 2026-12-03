"use client";

/**
 * Turns a stored recording into something an <audio> element can load.
 *
 * The object URL is revoked whenever the id changes and on unmount. A live
 * object URL keeps its whole Blob in memory, so a leaked one pins an entire
 * recording for the life of the tab.
 *
 * Status is derived from the id the last load was for, not set from the effect
 * body: a stale result for a previous id reads as "loading" until the new one
 * lands, with no synchronous state write inside the effect.
 */

import { useEffect, useState } from "react";

import { readRecording } from "@/lib/recordings";

export type RecordingAudioStatus = "idle" | "loading" | "ready" | "missing";

/** `key` is the id plus the type hint, the two inputs a URL is built from. */
type Loaded = { key: string; url: string | null };

/**
 * Chunks carry no type of their own and a wrong Blob type stops Safari from
 * decoding mp4, so when the caller does not know the type it is read off the
 * container's magic bytes.
 */
function sniffMimeType(data: Uint8Array): string {
  const ascii = (from: number, to: number): string =>
    String.fromCharCode(...data.subarray(from, to));
  if (data.length >= 4 && ascii(0, 4) === "OggS") return "audio/ogg";
  if (data.length >= 8 && ascii(4, 8) === "ftyp") return "audio/mp4";
  return "audio/webm";
}

export function useRecordingAudio(
  recordingId: string | null | undefined,
  mimeType?: string,
): { status: RecordingAudioStatus; url: string | null } {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const key = `${recordingId ?? ""}|${mimeType ?? ""}`;

  useEffect(() => {
    if (!recordingId) return;
    let cancelled = false;
    let created: string | null = null;

    void readRecording(recordingId).then((rec) => {
      if (cancelled) return;
      if (!rec) {
        setLoaded({ key, url: null });
        return;
      }
      const blob = new Blob([rec.data as BlobPart], {
        type: mimeType ?? sniffMimeType(rec.data),
      });
      created = URL.createObjectURL(blob);
      setLoaded({ key, url: created });
    });

    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [recordingId, mimeType, key]);

  if (!recordingId) return { status: "idle", url: null };
  if (!loaded || loaded.key !== key) return { status: "loading", url: null };
  return loaded.url
    ? { status: "ready", url: loaded.url }
    : { status: "missing", url: null };
}
