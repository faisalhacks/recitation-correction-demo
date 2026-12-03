/**
 * Checks the label bundle: manifest offsets, honest missing-audio handling, and
 * the zip round-trip. Run with:
 *   npx --yes tsx tests/labelExport.test.ts
 *
 * The assertion that matters most is the first. A mark's offset must come from
 * `tappedAt`, not from the event's timestamp, or every label points at the
 * teacher finishing their sentence instead of the word.
 */

import assert from "node:assert/strict";

import { unzipSync, strFromU8 } from "fflate";

import { type DemoEvent, buildExport, makeEvent } from "../lib/eventLog";
import {
  type AudioInfo,
  bundleFilename,
  buildBundle,
  buildManifest,
} from "../lib/labelExport";

const base = Date.parse("2026-03-01T10:00:00.000Z");
const at = (ms: number) => new Date(base + ms).toISOString();
const RANGE = { surah: 1, from: 1, to: 7 };

const join = (id: string, t: number) =>
  makeEvent({
    kind: "queue_join",
    studentId: id,
    name: id,
    range: RANGE,
    recType: "sabaq",
    timestamp: at(t),
  });

const mark = (
  studentId: string,
  wordIndex: number,
  action: "add" | "remove",
  timestamp: number,
  tappedAt?: number,
): DemoEvent =>
  makeEvent({
    kind: "mark",
    studentId,
    surah: 1,
    ayah: 1,
    wordIndex,
    type: "tajwid",
    note: "n",
    action,
    timestamp: at(timestamp),
    tappedAt: tappedAt === undefined ? undefined : at(tappedAt),
  });

const recStart = (studentId: string, recordingId: string, t: number) =>
  makeEvent({ kind: "rec_start", studentId, recordingId, timestamp: at(t) });

const recStop = (studentId: string, recordingId: string, t: number) =>
  makeEvent({
    kind: "rec_stop",
    studentId,
    recordingId,
    durationMs: 120_000,
    bytes: 4,
    mimeType: "audio/webm;codecs=opus",
    outcome: "ok",
    timestamp: at(t),
  });

// Turn 1: recorded, audio present. Turn 2: no recording. Turn 3: recorded,
// bytes evicted.
const log: DemoEvent[] = [
  join("a", 0),
  join("b", 0),
  join("c", 0),

  makeEvent({ kind: "turn_start", studentId: "a", timestamp: at(1000) }),
  recStart("a", "rec_a", 2000),
  // Tapped 37s into the recording; the event is only saved 90s in.
  mark("a", 2, "add", 92_000, 39_000),
  // Added then removed: not a label.
  mark("a", 3, "add", 50_000, 45_000),
  mark("a", 3, "remove", 51_000),
  // Tapped 1s in: the window must clamp at zero.
  mark("a", 4, "add", 10_000, 3000),
  recStop("a", "rec_a", 122_000),
  makeEvent({ kind: "turn_finish", studentId: "a", timestamp: at(123_000) }),

  makeEvent({ kind: "turn_start", studentId: "b", timestamp: at(200_000) }),
  mark("b", 1, "add", 210_000, 205_000),
  makeEvent({ kind: "turn_finish", studentId: "b", timestamp: at(220_000) }),

  makeEvent({ kind: "turn_start", studentId: "c", timestamp: at(300_000) }),
  recStart("c", "rec_c", 301_000),
  mark("c", 1, "add", 330_000, 320_000),
  recStop("c", "rec_c", 421_000),
  makeEvent({ kind: "turn_finish", studentId: "c", timestamp: at(422_000) }),
];

const audio = new Map<string, AudioInfo>([
  ["rec_a", { bytes: 4, mimeType: "audio/webm;codecs=opus", available: true }],
]);
const manifest = buildManifest(log, audio);
const turnOf = (id: string) => {
  const t = manifest.turns.find((x) => x.studentId === id);
  assert.ok(t, `turn for ${id} exists`);
  return t;
};

/* --- 1. offset comes from tappedAt, not the event timestamp --------------- */
{
  const m = turnOf("a").marks.find((x) => x.wordIndex === 2);
  assert.ok(m, "offset: mark present");
  assert.equal(m.audioOffsetMs, 37_000, "offset: tappedAt minus rec_start");
  assert.deepEqual(m.suggestedWindowMs, [35_000, 37_500], "offset: window");
  assert.equal(m.tappedAt, at(39_000), "offset: tap time carried through");
  assert.equal(m.savedAt, at(92_000), "offset: save time kept separately");
  assert.ok(m.word && m.word.length > 0, "offset: the word text is present");
}

/* --- 2. no recording means no offset -------------------------------------- */
{
  const t = turnOf("b");
  assert.equal(t.recording, null, "unrecorded: recording is null");
  assert.equal(t.marks.length, 1, "unrecorded: mark kept");
  assert.equal(t.marks[0].audioOffsetMs, null, "unrecorded: offset null");
  assert.equal(t.marks[0].suggestedWindowMs, null, "unrecorded: window null");
}

/* --- 3. add then remove is not a label ------------------------------------ */
{
  const words = turnOf("a").marks.map((m) => m.wordIndex);
  assert.ok(!words.includes(3), "removed: word 3 is absent");
  assert.deepEqual(words, [2, 4], "removed: only final marks remain");
}

/* --- 4. missing bytes are flagged, not dropped ---------------------------- */
{
  const r = turnOf("c").recording;
  assert.ok(r, "evicted: recording still listed");
  assert.equal(r.available, false, "evicted: available is false");
  assert.equal(r.recordingId, "rec_c", "evicted: id kept");
  assert.equal(r.file, "audio/rec_c.webm", "evicted: file name from log mime");
  assert.equal(turnOf("c").marks.length, 1, "evicted: marks intact");
  assert.equal(turnOf("c").marks[0].audioOffsetMs, 19_000, "evicted: offset kept");
  const ok = turnOf("a").recording;
  assert.ok(ok && ok.available, "present: marked available");
  assert.equal(ok.file, "audio/rec_a.webm", "present: file name");
}

/* --- 5. the window never goes negative ------------------------------------ */
{
  const m = turnOf("a").marks.find((x) => x.wordIndex === 4);
  assert.ok(m, "clamp: mark present");
  assert.equal(m.audioOffsetMs, 1000, "clamp: tapped 1s in");
  assert.deepEqual(m.suggestedWindowMs, [0, 1500], "clamp: lower bound is 0");
  for (const t of manifest.turns) {
    for (const x of t.marks) {
      if (x.suggestedWindowMs) {
        assert.ok(x.suggestedWindowMs[0] >= 0, "clamp: never negative");
      }
    }
  }
}

/* --- 6. zip round-trip ---------------------------------------------------- */
{
  const bytes = new Uint8Array([1, 2, 3, 250]);
  const zip = buildBundle(log, new Map([["rec_a", bytes]]), manifest);
  const out = unzipSync(zip);

  assert.ok(out["log.json"], "zip: log.json");
  assert.ok(out["manifest.json"], "zip: manifest.json");
  assert.ok(out["README.txt"], "zip: README.txt");
  assert.ok(out["audio/rec_a.webm"], "zip: audio entry");
  assert.ok(!out["audio/rec_c.webm"], "zip: evicted audio is not invented");

  // exportedAt is stamped at call time, so compare everything else.
  const strip = (s: string) => {
    const o = JSON.parse(s) as Record<string, unknown>;
    delete o.exportedAt;
    return o;
  };
  assert.deepEqual(
    strip(strFromU8(out["log.json"])),
    strip(buildExport(log)),
    "zip: log.json equals buildExport(events)",
  );
  assert.deepEqual(
    JSON.parse(strFromU8(out["manifest.json"])),
    manifest,
    "zip: manifest round-trips",
  );
  assert.deepEqual(
    Array.from(out["audio/rec_a.webm"]),
    Array.from(bytes),
    "zip: audio bytes identical",
  );
  assert.ok(
    strFromU8(out["README.txt"]).includes("search anchor"),
    "zip: README states the offset caveat",
  );
  assert.match(bundleFilename(), /^recitation-labels-.+\.zip$/, "filename");
}

/* --- 7. old logs with no recording events --------------------------------- */
{
  const old: DemoEvent[] = [
    join("z", 0),
    makeEvent({ kind: "turn_start", studentId: "z", timestamp: at(1000) }),
    mark("z", 1, "add", 5000),
    makeEvent({ kind: "turn_finish", studentId: "z", timestamp: at(9000) }),
  ];
  const m = buildManifest(old, new Map());
  assert.equal(m.schema, "recitation-labels/1", "old log: schema");
  assert.equal(m.turns.length, 1, "old log: turn present");
  assert.ok(
    m.turns.every((t) => t.recording === null),
    "old log: recording null on every turn",
  );
  assert.equal(m.turns[0].marks[0].audioOffsetMs, null, "old log: no offset");
  const out = unzipSync(buildBundle(old, new Map(), m));
  assert.ok(
    Object.keys(out).every((k) => !k.startsWith("audio/")),
    "old log: no audio entries",
  );
}

console.log("label export ok — offsets, missing audio and zip round-trip hold.");
