/**
 * Scratch harness for the recording handshake and the audio offsets it
 * produces. Run with:
 *   npx --yes tsx tests/recording.test.ts
 *
 * Two things here are worth pinning hard, because both are easy to "simplify"
 * back into a bug:
 *
 * 1. The offset is measured from `tappedAt`, not from the mark event's own
 *    timestamp. Tapping a word opens the mistake sheet; the event lands once a
 *    type is chosen and a note typed, which is seconds later. Section 7 fails
 *    if anyone ever points the maths back at the event timestamp.
 *
 * 2. The offset is derived, never stored. Section 8 replays the identical log
 *    twice and demands identical offsets, which a stored counter could not
 *    survive — the same rule tests/meeting.test.ts pins for floor time.
 *
 * Section 6 is the privacy invariant: a refusal must not say why, anywhere in
 * the log, because the teacher reads the whole log in the audit screen.
 */

import assert from "node:assert/strict";

import {
  type DemoEvent,
  LIVE_STUDENT_ID,
  makeEvent,
} from "../lib/eventLog";
import { deriveState } from "../lib/state";

/* The seed is deliberately not used: these checks are about one clean turn. */
let log: DemoEvent[] = [];
const push = (...e: DemoEvent[]) => {
  log = [...log, ...e];
};

/** Overrides the timestamp so a whole turn can be laid out on a known clock. */
const at = (e: DemoEvent, iso: string): DemoEvent => ({ ...e, timestamp: iso });

const T = (ms: number) => new Date(Date.parse("2026-12-03T10:00:00.000Z") + ms).toISOString();
const RANGE = { surah: 1, from: 1, to: 7 };

/* --- 1. nothing is recording before anyone asks -------------------------- */
{
  push(
    at(
      makeEvent({
        kind: "queue_join",
        studentId: LIVE_STUDENT_ID,
        name: "الطالب أ",
        range: RANGE,
        recType: "sabaq",
      }),
      T(0),
    ),
    at(makeEvent({ kind: "turn_start", studentId: LIVE_STUDENT_ID }), T(1000)),
  );
  const s = deriveState(log);
  assert.equal(s.recording.status, "off", "recording: off until asked");
  assert.equal(s.recording.recordingId, null);
  assert.equal(s.recording.startedAt, null);
}

/* --- 2. the teacher asks, and that alone records nothing ----------------- */
{
  push(at(makeEvent({ kind: "rec_request", studentId: LIVE_STUDENT_ID }), T(2000)));
  const s = deriveState(log);
  assert.equal(s.recording.status, "requested", "a request is not a recording");
  assert.equal(s.recording.recordingId, null, "no clip exists yet");
}

/* --- 3. consent alone still records nothing ------------------------------ */
{
  push(
    at(
      makeEvent({ kind: "rec_consent", studentId: LIVE_STUDENT_ID, granted: true }),
      T(3000),
    ),
  );
  const s = deriveState(log);
  assert.equal(
    s.recording.status,
    "requested",
    "consent is not capture: the browser can still refuse, so status waits for rec_start",
  );
}

/* --- 4. capture begins --------------------------------------------------- */
{
  push(
    at(
      makeEvent({
        kind: "rec_start",
        studentId: LIVE_STUDENT_ID,
        recordingId: "rec_1",
      }),
      T(4000),
    ),
  );
  const s = deriveState(log);
  assert.equal(s.recording.status, "recording");
  assert.equal(s.recording.recordingId, "rec_1");
  assert.equal(s.recording.startedAt, T(4000), "T0 is the rec_start timestamp");
}

/* --- 5. a declined request leaves a turn recordable-but-not-recorded ----- */
{
  const declined = [
    ...log.slice(0, -3),
    at(
      makeEvent({ kind: "rec_consent", studentId: LIVE_STUDENT_ID, granted: false }),
      T(3000),
    ),
  ];
  const s = deriveState(declined);
  assert.equal(s.recording.status, "denied", "a refusal is a real, visible state");
  assert.equal(s.recording.recordingId, null, "nothing was captured");
}

/* --- 6. a refusal never carries its reason ------------------------------- */
{
  const consent = log.find((e) => e.kind === "rec_consent");
  assert.ok(consent, "a consent event exists");
  // The envelope fields every event carries, plus the two this event is for.
  const allowed = [
    "id",
    "kind",
    "timestamp",
    "sessionId",
    "teacherId",
    "studentId",
    "granted",
  ];
  assert.deepEqual(
    Object.keys(consent).filter((k) => !allowed.includes(k)),
    [],
    "rec_consent must carry nothing beyond a bare boolean: the teacher reads " +
      "the whole log, and why a child declined is not theirs to see",
  );
  assert.equal(
    "reason" in s6Guard(consent),
    false,
    "no reason field, now or ever",
  );
}
function s6Guard(e: DemoEvent): Record<string, unknown> {
  return e as unknown as Record<string, unknown>;
}

/* --- 7. the offset comes from the tap, not from the save ----------------- */
{
  // Tapped 37s into the recording; saved 12s later while the teacher typed a
  // note. If the maths ever uses the event timestamp, this reads 49000.
  push(
    at(
      makeEvent({
        kind: "mark",
        studentId: LIVE_STUDENT_ID,
        surah: 1,
        ayah: 2,
        wordIndex: 1,
        type: "tajwid",
        note: "مدّ",
        action: "add",
        tappedAt: T(41000),
      }),
      T(53000),
    ),
  );
  const s = deriveState(log);
  const mark = s.liveMarks.find((m) => m.ayah === 2 && m.wordIndex === 1);
  assert.ok(mark, "the mark folded");
  assert.equal(
    mark.audioOffsetMs,
    37000,
    "offset = tappedAt - rec_start, so deliberating over the sheet cannot " +
      "smear the label",
  );
  assert.equal(mark.at, T(53000), "the save time is still recorded, separately");
  assert.equal(mark.tappedAt, T(41000));
}

/* --- 8. offsets are derived, so a replay gives the same answer ----------- */
{
  const a = deriveState(log);
  const b = deriveState([...log]);
  assert.deepEqual(
    a.liveMarks.map((m) => m.audioOffsetMs),
    b.liveMarks.map((m) => m.audioOffsetMs),
    "replaying the same log must give the same offsets — a stored counter " +
      "could not survive this",
  );
}

/* --- 9. a mark outside any recording has no offset ----------------------- */
{
  const noRec = log.filter((e) => e.kind !== "rec_start");
  const s = deriveState(noRec);
  const mark = s.liveMarks.find((m) => m.ayah === 2 && m.wordIndex === 1);
  assert.ok(mark);
  assert.equal(
    mark.audioOffsetMs,
    undefined,
    "no recording means no offset, not a zero — zero would read as 'at the start'",
  );
}

/* --- 10. a finished turn points at its clip ------------------------------ */
{
  push(
    at(
      makeEvent({
        kind: "rec_stop",
        studentId: LIVE_STUDENT_ID,
        recordingId: "rec_1",
        durationMs: 61000,
        bytes: 488_000,
        mimeType: "audio/webm;codecs=opus",
        outcome: "ok",
      }),
      T(65000),
    ),
    at(makeEvent({ kind: "turn_finish", studentId: LIVE_STUDENT_ID }), T(66000)),
  );
  const s = deriveState(log);
  assert.equal(s.recording.status, "off", "the handshake resets after a stop");
  const turn = s.completedTurns.at(-1);
  assert.ok(turn, "the turn closed");
  assert.equal(turn.recordingId, "rec_1", "the turn knows which clip is its own");
  assert.equal(turn.recordingDurationMs, 61000);
  assert.equal(
    turn.marks[0]?.audioOffsetMs,
    37000,
    "the offset survives the turn closing",
  );
}

/* --- 11. a capture that produced nothing leaves no dangling pointer ------ */
{
  const failed = [
    ...log.slice(0, -2),
    at(
      makeEvent({
        kind: "rec_stop",
        studentId: LIVE_STUDENT_ID,
        recordingId: "rec_1",
        durationMs: 0,
        bytes: 0,
        mimeType: "audio/webm",
        outcome: "failed",
      }),
      T(65000),
    ),
    at(makeEvent({ kind: "turn_finish", studentId: LIVE_STUDENT_ID }), T(66000)),
  ];
  const s = deriveState(failed);
  const turn = s.completedTurns.at(-1);
  assert.ok(turn);
  assert.equal(
    turn.recordingId,
    undefined,
    "a turn must not point at a clip that is not there — the summary would " +
      "offer a player for nothing",
  );
}

/* --- 12. no audio, and nothing ticking, ever reaches the log ------------- */
{
  const serialized = JSON.stringify(log);
  assert.equal(
    /base64|data:audio|blob:/i.test(serialized),
    false,
    "no audio bytes in the log, in any form",
  );
  const bytes = new TextEncoder().encode(serialized).length;
  assert.ok(
    bytes < 8192,
    `a full recording lifecycle must stay tiny in the log; got ${bytes} bytes. ` +
      "writeLog stringifies and broadcasts the whole log on every single write.",
  );
  for (const e of log) {
    const size = new TextEncoder().encode(JSON.stringify(e)).length;
    assert.ok(size < 2048, `event ${e.kind} is ${size} bytes — far too large`);
  }
}

/* --- 13. a log with no recording events folds exactly as before ---------- */
{
  const old = log.filter((e) => !e.kind.startsWith("rec_"));
  const s = deriveState(old);
  assert.equal(s.recording.status, "off");
  const turn = s.completedTurns.at(-1);
  assert.ok(turn, "an old log still produces turns");
  assert.equal(turn.recordingId, undefined);
  assert.equal(
    turn.marks[0]?.audioOffsetMs,
    undefined,
    "old logs load and fold without migration",
  );
}

console.log(
  "recording ok — handshake, tap-based offsets, consent privacy and log size all hold.",
);
