/**
 * Folds the append-only log into the current state.
 *
 * OWNED BY THE MAIN SESSION. Screen components must never import this file —
 * they read through `useSessionState()`. See BUILD_BRIEF.md §12.
 *
 * Every value here is derived. Nothing is cached between calls and nothing is
 * written back, so a given log always produces the same state in every tab.
 */

import {
  type AyahRange,
  type DemoEvent,
  type MistakeType,
  type RecitationType,
  MISTAKE_TYPES,
} from "./eventLog";
import { countAyahs, countWords } from "./quran";

export type QueueStatus = "waiting" | "reciting" | "done";

export type QueueEntry = {
  studentId: string;
  name: string;
  range: AyahRange;
  recType: RecitationType;
  status: QueueStatus;
  joinedAt: string;
  /** Completed turns so far in this session. */
  turnsDone: number;
};

export type Mark = {
  surah: number;
  ayah: number;
  /** 1-based. */
  wordIndex: number;
  type: MistakeType;
  note: string;
  at: string;
  /**
   * When the teacher tapped the word, as distinct from `at`, which is when
   * they saved the mark. Undefined on seeded and pre-recording events.
   */
  tappedAt?: string;
  /**
   * How far into the turn's recording this word was marked, in milliseconds.
   *
   * Derived, never stored: it is `at` minus the moment capture started. Writing
   * it onto the event would create a second copy of a fact the log already
   * holds, and the two would drift the first time anything about the recording
   * changed. Undefined when the turn was not recorded.
   */
  audioOffsetMs?: number;
};

export type CompletedTurn = {
  turnId: string;
  studentId: string;
  name: string;
  /** The range as it stood when the turn finished. */
  range: AyahRange;
  recType: RecitationType;
  startedAt: string;
  finishedAt: string;
  marks: Mark[];
  ayahCount: number;
  wordCount: number;
  /** True for the sample turns shipped in the seed, false for live ones. */
  seeded: boolean;
  /** The clip in IndexedDB for this turn, when one was captured. */
  recordingId?: string;
  recordingDurationMs?: number;
};

export type ChatMessage = {
  id: string;
  from: string;
  fromName: string;
  text: string;
  at: string;
};

export type DerivedState = {
  queue: QueueEntry[];
  activeStudentId: string | null;
  isOnBreak: boolean;
  /** Marks of the turn currently in progress, if any. */
  liveMarks: Mark[];
  /** The range of the turn in progress, if any. */
  liveRange: AyahRange | null;
  liveStartedAt: string | null;
  completedTurns: CompletedTurn[];
  /** The meeting chat, oldest first. */
  chat: ChatMessage[];
  /** Microphone state per participant. Missing means muted: everyone joins
   *  muted, exactly as the real client does. */
  muted: Record<string, boolean>;
  /**
   * Seconds each participant has held the floor across *finished* turns.
   *
   * The turn in progress is deliberately not included. A running total would
   * have to be written back once a second, and every write here stringifies the
   * whole log and broadcasts it to every open tab. The live remainder is added
   * in the component instead, from `liveStartedAt`.
   */
  speakingSeconds: Record<string, number>;
  /** Who has left. Their tiles are gone; their stats are not. */
  leftIds: string[];
  /** Where the live turn's recording has got to. */
  recording: RecordingState;
  /**
   * Whether the turn in progress already has a finished clip.
   *
   * `recording` resets to "off" after a successful stop, so it cannot answer
   * this on its own — and the teacher's screen needs the difference between
   * "not recorded yet" and "already recorded, ask again next turn". Folded here
   * rather than recomputed from the raw log in a route, so there is one
   * definition of it and the tests can hold it still.
   */
  recordedThisTurn: boolean;
};

/**
 * The recording handshake, as one value the screens can switch on.
 *
 * The teacher asks and the student answers, so there is a real waiting state
 * between the two — `requested`. And a refusal is not the same as a failure,
 * so `denied` carries why: the teacher's screen can then say what actually
 * happened rather than going quietly dead.
 */
export type RecordingState = {
  status: "off" | "requested" | "recording" | "denied" | "failed";
  studentId: string | null;
  recordingId: string | null;
  /** The zero point every mark's `audioOffsetMs` is measured from. */
  startedAt: string | null;
};

const RECORDING_OFF: RecordingState = {
  status: "off",
  studentId: null,
  recordingId: null,
  startedAt: null,
};

const markKey = (surah: number, ayah: number, wordIndex: number): string =>
  `${surah}:${ayah}:${wordIndex}`;

/** Marks read best in recitation order, not the order the teacher tapped them. */
function sortMarks(marks: Mark[]): Mark[] {
  return [...marks].sort(
    (a, b) => a.ayah - b.ayah || a.wordIndex - b.wordIndex,
  );
}

type OpenTurn = {
  turnId: string;
  studentId: string;
  startedAt: string;
  marks: Map<string, Mark>;
  seeded: boolean;
  /** Set once capture starts, so the finished turn can point at its clip. */
  recordingId: string | null;
  recStartedAt: string | null;
  recDurationMs: number | null;
};

export function deriveState(events: readonly DemoEvent[]): DerivedState {
  const entries = new Map<string, QueueEntry>();
  const completedTurns: CompletedTurn[] = [];
  let open: OpenTurn | null = null;
  let isOnBreak = false;
  const chat: ChatMessage[] = [];
  const muted: Record<string, boolean> = {};
  const left = new Set<string>();
  let recording: RecordingState = RECORDING_OFF;

  const closeTurn = (finishedAt: string) => {
    if (!open) return;
    const entry = entries.get(open.studentId);
    const range = entry?.range ?? { surah: 1, from: 1, to: 1 };
    completedTurns.push({
      turnId: open.turnId,
      studentId: open.studentId,
      name: entry?.name ?? open.studentId,
      range,
      recType: entry?.recType ?? "sabaq",
      startedAt: open.startedAt,
      finishedAt,
      marks: sortMarks([...open.marks.values()]),
      ayahCount: countAyahs(range.surah, range.from, range.to),
      wordCount: countWords(range.surah, range.from, range.to),
      seeded: open.seeded,
      recordingId: open.recordingId ?? undefined,
      recordingDurationMs: open.recDurationMs ?? undefined,
    });
    if (entry) {
      entry.status = "done";
      entry.turnsDone += 1;
    }
    open = null;
  };

  for (const e of events) {
    switch (e.kind) {
      case "queue_join": {
        const existing = entries.get(e.studentId);
        entries.set(e.studentId, {
          studentId: e.studentId,
          name: e.name,
          range: e.range,
          recType: e.recType,
          status: "waiting",
          joinedAt: e.timestamp,
          turnsDone: existing?.turnsDone ?? 0,
        });
        break;
      }

      case "range_change": {
        const entry = entries.get(e.studentId);
        if (entry) entry.range = e.range;
        break;
      }

      case "turn_start": {
        // A new turn supersedes any turn left open by a malformed log.
        if (open) closeTurn(e.timestamp);
        const entry = entries.get(e.studentId);
        if (!entry) break;
        entry.status = "reciting";
        open = {
          turnId: e.id,
          studentId: e.studentId,
          startedAt: e.timestamp,
          marks: new Map(),
          seeded: e.id.startsWith("seed_"),
          recordingId: null,
          recStartedAt: null,
          recDurationMs: null,
        };
        // A new turn never inherits the previous turn's recording state.
        recording = RECORDING_OFF;
        break;
      }

      case "turn_finish": {
        if (open && open.studentId === e.studentId) closeTurn(e.timestamp);
        break;
      }

      case "mark": {
        // Marks only count inside the turn they were made in.
        if (!open || open.studentId !== e.studentId) break;
        const key = markKey(e.surah, e.ayah, e.wordIndex);
        if (e.action === "add") {
          // The offset into the audio is the whole point of recording: it is
          // what turns a list of mistakes into labelled training data.
          //
          // It is measured from `tappedAt`, not from the event's own timestamp.
          // The teacher taps a word, then picks a mistake type, then maybe
          // types a note, and only then is the event appended — so the event's
          // timestamp can be many seconds after the word was heard. Using it
          // would smear every label by however long the teacher deliberated.
          // Older events have no `tappedAt`, so they fall back to it and are
          // simply less precise.
          const zero = open.recStartedAt;
          const tapped = e.tappedAt ?? e.timestamp;
          const offset = zero ? Date.parse(tapped) - Date.parse(zero) : NaN;
          open.marks.set(key, {
            surah: e.surah,
            ayah: e.ayah,
            wordIndex: e.wordIndex,
            type: e.type,
            note: e.note,
            at: e.timestamp,
            tappedAt: e.tappedAt,
            audioOffsetMs:
              Number.isFinite(offset) && offset >= 0 ? offset : undefined,
          });
        } else {
          open.marks.delete(key);
        }
        break;
      }

      case "break": {
        isOnBreak = e.on;
        break;
      }

      case "chat": {
        chat.push({
          id: e.id,
          from: e.from,
          fromName: e.fromName,
          text: e.text,
          at: e.timestamp,
        });
        break;
      }

      case "mic": {
        muted[e.who] = e.muted;
        break;
      }

      case "rec_request": {
        if (!open || open.studentId !== e.studentId) break;
        recording = {
          status: "requested",
          studentId: e.studentId,
          recordingId: null,
          startedAt: null,
        };
        break;
      }

      case "rec_consent": {
        if (!open || open.studentId !== e.studentId) break;
        // A grant alone is not a recording: capture still has to start, and
        // the browser can still refuse. The status waits for rec_start.
        recording = e.granted
          ? { ...recording, status: "requested" }
          : {
              status: "denied",
              studentId: e.studentId,
              recordingId: null,
              startedAt: null,
            };
        break;
      }

      case "rec_start": {
        if (!open || open.studentId !== e.studentId) break;
        open.recordingId = e.recordingId;
        open.recStartedAt = e.timestamp;
        recording = {
          status: "recording",
          studentId: e.studentId,
          recordingId: e.recordingId,
          startedAt: e.timestamp,
        };
        break;
      }

      case "rec_stop": {
        if (open && open.recordingId === e.recordingId) {
          open.recDurationMs = e.durationMs;
          // A capture that produced nothing usable must not leave the turn
          // pointing at a clip that is not there.
          if (e.outcome === "failed" || e.bytes === 0) {
            open.recordingId = null;
            open.recDurationMs = null;
          }
        }
        recording =
          e.outcome === "failed"
            ? { ...RECORDING_OFF, status: "failed", studentId: e.studentId }
            : RECORDING_OFF;
        break;
      }

      case "leave": {
        // Close first, then drop: the turn needs the entry to record whose it
        // was and over which ayahs.
        if (open && open.studentId === e.studentId) closeTurn(e.timestamp);
        entries.delete(e.studentId);
        left.add(e.studentId);
        break;
      }
    }
  }

  const queue = [...entries.values()].sort((a, b) =>
    a.joinedAt < b.joinedAt ? -1 : a.joinedAt > b.joinedAt ? 1 : 0,
  );

  // Floor time is folded out of the same turn boundaries the summary uses, so
  // the stats screen can never disagree with the turn history.
  const speakingSeconds: Record<string, number> = {};
  for (const t of completedTurns) {
    const ms = Date.parse(t.finishedAt) - Date.parse(t.startedAt);
    if (Number.isFinite(ms) && ms > 0) {
      speakingSeconds[t.studentId] =
        (speakingSeconds[t.studentId] ?? 0) + Math.round(ms / 1000);
    }
  }

  const activeStudentId = open ? (open as OpenTurn).studentId : null;
  const liveEntry = activeStudentId ? entries.get(activeStudentId) : undefined;

  return {
    queue,
    activeStudentId,
    isOnBreak,
    liveMarks: open ? sortMarks([...(open as OpenTurn).marks.values()]) : [],
    liveRange: liveEntry?.range ?? null,
    liveStartedAt: open ? (open as OpenTurn).startedAt : null,
    completedTurns,
    chat,
    muted,
    speakingSeconds,
    leftIds: [...left],
    recording: open ? recording : RECORDING_OFF,
    recordedThisTurn: Boolean(open?.recordingId),
  };
}

/* -------------------------------------------------------------------------- */
/* progress                                                                    */
/* -------------------------------------------------------------------------- */

export type TurnPoint = {
  turnId: string;
  label: string;
  studentName: string;
  mistakes: number;
  ayahs: number;
  words: number;
  seeded: boolean;
};

export type ProgressStats = {
  turns: number;
  ayahs: number;
  words: number;
  mistakes: number;
  avgMistakesPerTurn: number;
  /** Share of recited words with no mark against them, 0–100. */
  accuracyPct: number;
  byType: Record<MistakeType, number>;
  mostCommonType: MistakeType | null;
  perTurn: TurnPoint[];
  /** How many of these turns came from the demo seed rather than live use. */
  seededTurns: number;
};

const emptyByType = (): Record<MistakeType, number> =>
  MISTAKE_TYPES.reduce(
    (acc, t) => ({ ...acc, [t]: 0 }),
    {} as Record<MistakeType, number>,
  );

export function computeProgress(turns: readonly CompletedTurn[]): ProgressStats {
  const byType = emptyByType();
  let ayahs = 0;
  let words = 0;
  let mistakes = 0;
  const perTurn: TurnPoint[] = [];

  turns.forEach((t, i) => {
    ayahs += t.ayahCount;
    words += t.wordCount;
    mistakes += t.marks.length;
    for (const m of t.marks) byType[m.type] += 1;
    perTurn.push({
      turnId: t.turnId,
      label: `Turn ${i + 1}`,
      studentName: t.name,
      mistakes: t.marks.length,
      ayahs: t.ayahCount,
      words: t.wordCount,
      seeded: t.seeded,
    });
  });

  let mostCommonType: MistakeType | null = null;
  let best = 0;
  for (const t of MISTAKE_TYPES) {
    if (byType[t] > best) {
      best = byType[t];
      mostCommonType = t;
    }
  }

  return {
    turns: turns.length,
    ayahs,
    words,
    mistakes,
    avgMistakesPerTurn: turns.length ? mistakes / turns.length : 0,
    accuracyPct: words ? ((words - mistakes) / words) * 100 : 0,
    byType,
    mostCommonType,
    perTurn,
    seededTurns: turns.filter((t) => t.seeded).length,
  };
}

/* -------------------------------------------------------------------------- */
/* lookups                                                                     */
/* -------------------------------------------------------------------------- */

export function findEntry(
  state: DerivedState,
  studentId: string,
): QueueEntry | null {
  return state.queue.find((q) => q.studentId === studentId) ?? null;
}

export function lastTurnFor(
  state: DerivedState,
  studentId: string,
): CompletedTurn | null {
  for (let i = state.completedTurns.length - 1; i >= 0; i -= 1) {
    if (state.completedTurns[i].studentId === studentId) {
      return state.completedTurns[i];
    }
  }
  return null;
}

export function queuePosition(
  state: DerivedState,
  studentId: string,
): number | null {
  const waiting = state.queue.filter((q) => q.status === "waiting");
  const i = waiting.findIndex((q) => q.studentId === studentId);
  return i === -1 ? null : i + 1;
}

/** Marks grouped by ayah, for rendering a summary ayah by ayah. */
export function marksByAyah(marks: readonly Mark[]): Map<number, Mark[]> {
  const out = new Map<number, Mark[]>();
  for (const m of marks) {
    const list = out.get(m.ayah);
    if (list) list.push(m);
    else out.set(m.ayah, [m]);
  }
  return out;
}

/** True when a mark no longer falls inside the turn's range. Such marks are
 *  kept, never deleted (BUILD_BRIEF.md §10), but the UI flags them. */
export function isOutsideRange(mark: Mark, range: AyahRange): boolean {
  return (
    mark.surah !== range.surah ||
    mark.ayah < range.from ||
    mark.ayah > range.to
  );
}
