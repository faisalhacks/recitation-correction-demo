/**
 * The training-data bundle: recorded recitation audio plus per-word mistake
 * labels with timecodes into that audio.
 *
 * Pure functions only. No DOM, no IndexedDB, no React — the caller reads the
 * audio bytes out of storage and hands them in, which is what keeps this module
 * importable from a plain `tsx` test script.
 *
 * The label timing is the part most easily misread, so it is spelled out in
 * three places that must agree: `OFFSET_SEMANTICS` in the manifest, the
 * README inside the bundle, and the comments here.
 */

import { strToU8, zipSync } from "fflate";

import { type DemoEvent, type MistakeType, type RecitationType, buildExport } from "./eventLog";
import { deriveState } from "./state";
import { getWordText } from "./quran";

/**
 * How far before the tap, and how far after it, the audio is searched for the
 * word. The student said the word before the teacher reacted to it, so the
 * window reaches back much further than it reaches forward. The UI uses the
 * same two numbers, so what a person sees and what the file says cannot drift.
 */
export const WINDOW_PRE_ROLL_MS = 2000;
export const WINDOW_POST_ROLL_MS = 500;

export const LABEL_SCHEMA = "recitation-labels/1";

/** Written into every manifest. It must say what the number is not. */
export const OFFSET_SEMANTICS =
  "audioOffsetMs is the moment the teacher TAPPED the word, measured from the start of the recording. " +
  "It is not when the word was spoken: the student said it a reaction time earlier, typically 0.5 to 2 seconds. " +
  "Treat it as a search anchor, not a word boundary. suggestedWindowMs is [max(0, offset - " +
  `${WINDOW_PRE_ROLL_MS}), offset + ${WINDOW_POST_ROLL_MS}] and is the stretch of audio in which the word is expected to be found. ` +
  "Marks written before tap times were recorded fall back to the time the mark was saved, which is later and less precise.";

export type AudioInfo = { bytes: number; mimeType: string; available: boolean };

export type LabelMark = {
  surah: number;
  ayah: number;
  /** 1-based. */
  wordIndex: number;
  /** The Quranic word at that position. A label without it is much less useful. */
  word: string | null;
  type: MistakeType;
  note: string;
  tappedAt: string | null;
  savedAt: string;
  audioOffsetMs: number | null;
  suggestedWindowMs: [number, number] | null;
};

export type LabelRecording = {
  recordingId: string;
  file: string;
  mimeType: string;
  startedAt: string | null;
  durationMs: number | null;
  bytes: number;
  /** False when the log names the recording but its bytes are gone from the device. */
  available: boolean;
};

export type LabelTurn = {
  turnId: string;
  studentId: string;
  range: { surah: number; from: number; to: number };
  recType: RecitationType;
  startedAt: string;
  finishedAt: string;
  ayahCount: number;
  wordCount: number;
  recording: LabelRecording | null;
  marks: LabelMark[];
};

export type LabelManifest = {
  schema: typeof LABEL_SCHEMA;
  exportedAt: string;
  clock: "single-device";
  offsetSemantics: string;
  turns: LabelTurn[];
};

/** webm -> .webm, mp4 -> .m4a, ogg -> .ogg. Anything else keeps its bytes under .bin. */
export function extensionFor(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes("webm")) return "webm";
  if (m.includes("mp4") || m.includes("aac") || m.includes("m4a")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  return "bin";
}

export function audioFileName(recordingId: string, mimeType: string): string {
  return `audio/${recordingId}.${extensionFor(mimeType)}`;
}

export function suggestedWindow(offsetMs: number): [number, number] {
  return [
    Math.max(0, offsetMs - WINDOW_PRE_ROLL_MS),
    offsetMs + WINDOW_POST_ROLL_MS,
  ];
}

export function buildManifest(
  events: DemoEvent[],
  audio: Map<string, AudioInfo>,
): LabelManifest {
  // The log is the record of what was captured; the audio map is only what
  // survived on this device. Start and stop facts come from the log so a
  // recording whose bytes were evicted still describes itself.
  const startedAtById = new Map<string, string>();
  const stopById = new Map<string, { bytes: number; mimeType: string }>();
  for (const e of events) {
    if (e.kind === "rec_start") startedAtById.set(e.recordingId, e.timestamp);
    else if (e.kind === "rec_stop") {
      stopById.set(e.recordingId, { bytes: e.bytes, mimeType: e.mimeType });
    }
  }

  const turns: LabelTurn[] = deriveState(events).completedTurns.map((t) => {
    let recording: LabelRecording | null = null;
    if (t.recordingId) {
      const id = t.recordingId;
      const held = audio.get(id);
      const stop = stopById.get(id);
      const mimeType = held?.mimeType ?? stop?.mimeType ?? "application/octet-stream";
      recording = {
        recordingId: id,
        file: audioFileName(id, mimeType),
        mimeType,
        startedAt: startedAtById.get(id) ?? null,
        durationMs: t.recordingDurationMs ?? null,
        bytes: held?.bytes ?? stop?.bytes ?? 0,
        available: held?.available ?? false,
      };
    }

    return {
      turnId: t.turnId,
      studentId: t.studentId,
      range: { surah: t.range.surah, from: t.range.from, to: t.range.to },
      recType: t.recType,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      ayahCount: t.ayahCount,
      wordCount: t.wordCount,
      recording,
      // Only final marks: deriveState has already dropped any word that was
      // added and then removed. That history stays in log.json.
      marks: t.marks.map((m) => ({
        surah: m.surah,
        ayah: m.ayah,
        wordIndex: m.wordIndex,
        word: getWordText(m.surah, m.ayah, m.wordIndex),
        type: m.type,
        note: m.note,
        tappedAt: m.tappedAt ?? null,
        savedAt: m.at,
        audioOffsetMs: m.audioOffsetMs ?? null,
        suggestedWindowMs:
          m.audioOffsetMs === undefined ? null : suggestedWindow(m.audioOffsetMs),
      })),
    };
  });

  return {
    schema: LABEL_SCHEMA,
    exportedAt: new Date().toISOString(),
    clock: "single-device",
    offsetSemantics: OFFSET_SEMANTICS,
    turns,
  };
}

// English on purpose: this is read by whoever receives the data, not by the
// app's Arabic-speaking users.
export const README_TEXT = `RECITATION LABELS BUNDLE

What this is
  Recorded Quran recitation audio, with per-word mistake labels and timecodes
  into that audio. Each recording is one student's turn, marked live by a teacher.

Files
  log.json        The complete append-only event log, unmodified. Includes every
                  mark added and removed, and the consent events.
  manifest.json   The final labels, one entry per turn: the ayah range, the
                  recording (if any), and each marked word with its text.
  audio/          One file per recording, named by recordingId.
  README.txt      This file.

How to read the timecodes
  audioOffsetMs is the moment the teacher TAPPED the word, in milliseconds from
  the start of the recording. It is NOT when the word was spoken. The student
  said it a reaction time earlier, typically 0.5 to 2 seconds. Treat the value
  as a search anchor, not a word boundary. suggestedWindowMs is
  [max(0, offset - ${WINDOW_PRE_ROLL_MS}), offset + ${WINDOW_POST_ROLL_MS}], the stretch of audio in which the word is expected.
  Alignment to exact word boundaries needs a further step.

  Marks with a null offset were made while nothing was being recorded. They are
  still valid labels of the recitation, but cannot be located in any audio.

Implicit labels
  Every word inside a turn's range that carries no mark is an implicit
  "recited acceptably" label. The range is given per turn in manifest.json.
  Words outside the range say nothing.

Recordings marked available: false
  The log names the recording but its bytes were no longer on the device when
  this bundle was made (browser storage eviction). The labels are still valid;
  the audio file is absent.

Audio capture
  Captured at 1 channel with echo cancellation, noise suppression and automatic
  gain control all disabled on purpose, so the signal is as the microphone
  heard it and not reshaped for speech calls. Files are already compressed
  (Opus or AAC), so the zip stores them without further compression.

Consent
  Consent was requested and given per turn by the reciting student. The
  rec_request, rec_consent and rec_start events in log.json record each step.
  All timestamps come from a single device clock.
`;

export function buildBundle(
  events: DemoEvent[],
  audioFiles: Map<string, Uint8Array>,
  manifest: LabelManifest,
): Uint8Array {
  const files: Record<string, Uint8Array> = {
    "log.json": strToU8(buildExport(events)),
    "manifest.json": strToU8(JSON.stringify(manifest, null, 2)),
    "README.txt": strToU8(README_TEXT),
  };

  // The manifest decides each file's name, so the path a label points at is
  // always the path the bytes are stored under.
  for (const turn of manifest.turns) {
    const rec = turn.recording;
    if (!rec) continue;
    const bytes = audioFiles.get(rec.recordingId);
    if (bytes) files[rec.file] = bytes;
  }

  return zipSync(files, { level: 0 });
}

export function bundleFilename(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `recitation-labels-${stamp}.zip`;
}
