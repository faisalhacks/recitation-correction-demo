"use client";

/**
 * The single interface every screen uses to read and write demo state.
 *
 * OWNED BY THE MAIN SESSION — frozen before screen work began. Screens call
 * this hook or take props; they never import `eventLog.ts` or `state.ts`.
 * If a screen needs something this hook does not expose, report it rather than
 * reaching past it (BUILD_BRIEF.md §12).
 *
 * `ready` is false until the first client-side read of localStorage. Render a
 * placeholder until then: the server has no access to the log, so painting
 * derived values before mount would cause a hydration mismatch.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";

import {
  type AyahRange,
  type DemoEvent,
  type MistakeType,
  type RecDenial,
  type RecOutcome,
  type RecitationType,
  LIVE_STUDENT_ID,
  TEACHER_NAME,
  LIVE_STUDENT_NAME,
  TEACHER_ID,
  appendEvents,
  buildExport,
  getServerSnapshot,
  getSnapshot,
  makeEvent,
  replaceLog,
  subscribeStore,
} from "@/lib/eventLog";
import {
  type ChatMessage,
  type CompletedTurn,
  type DerivedState,
  type Mark,
  type ProgressStats,
  type QueueEntry,
  type RecordingState,
  computeProgress,
  deriveState,
  findEntry,
  lastTurnFor,
  queuePosition,
} from "@/lib/state";
import { buildSeedEvents } from "@/lib/seed";
import { clearClips } from "@/lib/recordings";

export type Role = "student" | "teacher";

export type NewMark = {
  surah: number;
  ayah: number;
  /** 1-based. */
  wordIndex: number;
  type: MistakeType;
  note: string;
  /** ISO, captured when the word was tapped rather than when this was saved. */
  tappedAt?: string;
};

export type SessionState = {
  /** False until the log has been read in the browser. */
  ready: boolean;
  role: Role;
  /** The live student's id, or the teacher's id, depending on `role`. */
  meId: string;

  // --- derived state -------------------------------------------------------
  queue: QueueEntry[];
  activeStudentId: string | null;
  isOnBreak: boolean;
  liveMarks: Mark[];
  liveRange: AyahRange | null;
  liveStartedAt: string | null;
  completedTurns: CompletedTurn[];
  /** The raw log, oldest first — for the audit view. */
  events: DemoEvent[];

  // --- the meeting ---------------------------------------------------------
  chat: ChatMessage[];
  /** Microphone state by participant id; missing means muted. */
  muted: Record<string, boolean>;
  /** Floor time from finished turns only — the live turn is added by the
   *  component, so nothing in here has to tick. */
  speakingSeconds: Record<string, number>;
  leftIds: string[];
  /** True when this tab's own microphone is open. */
  micOpen: boolean;

  // --- recording -----------------------------------------------------------
  /**
   * Where the recording handshake has got to for the live turn.
   *
   * Shared through the log because it spans two tabs: the teacher asks, the
   * student's device answers and captures. Both screens read the same value,
   * so neither can show a state the other does not agree with.
   */
  recording: RecordingState;
  /** True once the live turn has a finished clip. */
  recordedThisTurn: boolean;

  // --- the live student's own view ----------------------------------------
  myEntry: QueueEntry | null;
  /** 1-based position among waiting students, or null if not waiting. */
  myPosition: number | null;
  myLastTurn: CompletedTurn | null;
  amReciting: boolean;

  // --- progress ------------------------------------------------------------
  /** Across every completed turn in the log, seeded history included. */
  progress: ProgressStats;
  progressFor: (studentId: string) => ProgressStats;

  // --- actions -------------------------------------------------------------
  /** `displayName` is what the student typed on the join screen; blank falls
   *  back to the demo's default name. */
  joinQueue: (
    range: AyahRange,
    recType: RecitationType,
    displayName?: string,
  ) => void;
  changeRange: (
    studentId: string,
    range: AyahRange,
    by: "student" | "teacher",
  ) => void;
  startTurn: (studentId: string) => void;
  finishTurn: (studentId: string) => void;
  addMark: (mark: NewMark) => void;
  removeMark: (surah: number, ayah: number, wordIndex: number) => void;
  setBreak: (on: boolean) => void;
  /** Sends a chat message as whoever this tab is. */
  sendChat: (text: string) => void;
  /** Opens or mutes this tab's own microphone. */
  setMic: (open: boolean) => void;
  /** Leaves the room. The tile goes; the turns and stats stay. */
  leaveRoom: () => void;

  /** Teacher: ask the reciting student's device to record. */
  requestRecording: () => void;
  /** Teacher: stop a recording in progress. */
  stopRecording: () => void;
  /**
   * Student: answer the request.
   *
   * `reason` says what actually happened — the student declined, the browser
   * blocked the microphone, the device has none — and it is used by the
   * student's own screen to tell them what to do next. It is deliberately NOT
   * written to the log. See `RecDenial` in lib/eventLog.ts for why: the teacher
   * reads the whole log, and a child's hesitation at a browser prompt is not
   * theirs to see. Do not add it to the event.
   */
  answerRecording: (granted: boolean, reason?: RecDenial) => void;
  /** Student's device: capture has actually begun. */
  noteRecordingStarted: (recordingId: string) => void;
  /** Student's device: capture ended, with what it produced. */
  noteRecordingStopped: (
    recordingId: string,
    facts: {
      durationMs: number;
      bytes: number;
      mimeType: string;
      outcome: RecOutcome;
    },
  ) => void;
  resetDemo: () => void;
  /** Downloads the whole log as JSON. */
  exportJSON: () => void;
};

const EMPTY: DerivedState = {
  queue: [],
  activeStudentId: null,
  isOnBreak: false,
  liveMarks: [],
  liveRange: null,
  liveStartedAt: null,
  completedTurns: [],
  chat: [],
  muted: {},
  speakingSeconds: {},
  leftIds: [],
  recording: {
    status: "off",
    studentId: null,
    recordingId: null,
    startedAt: null,
  },
  recordedThisTurn: false,
};

/** Stable snapshots for the mounted flag — see `ready` below. */
const alwaysTrue = () => true;
const alwaysFalse = () => false;
const noopSubscribe = () => () => {};

export function useSessionState(role: Role): SessionState {
  const meId = role === "teacher" ? TEACHER_ID : LIVE_STUDENT_ID;

  // The log lives outside React (localStorage plus a BroadcastChannel), which
  // is exactly what useSyncExternalStore is for: it handles the server/client
  // split without an effect that sets state during hydration.
  const events = useSyncExternalStore(
    subscribeStore,
    getSnapshot,
    getServerSnapshot,
  );

  const ready = useSyncExternalStore(noopSubscribe, alwaysTrue, alwaysFalse);

  // Seeding is a write to the store, not to React state — appending notifies
  // every subscriber, so this re-renders through the same path as any other
  // change.
  useEffect(() => {
    if (getSnapshot().length === 0) appendEvents(buildSeedEvents());
  }, []);

  const derived = useMemo(
    () => (ready ? deriveState(events) : EMPTY),
    [events, ready],
  );

  const commit = useCallback((drafts: DemoEvent[]) => {
    appendEvents(drafts);
  }, []);

  /* --- actions ------------------------------------------------------------ */

  const joinQueue = useCallback(
    (range: AyahRange, recType: RecitationType, displayName?: string) => {
      commit([
        makeEvent({
          kind: "queue_join",
          studentId: LIVE_STUDENT_ID,
          name: displayName?.trim() || LIVE_STUDENT_NAME,
          range,
          recType,
        }),
      ]);
    },
    [commit],
  );

  const changeRange = useCallback(
    (studentId: string, range: AyahRange, by: "student" | "teacher") => {
      commit([
        makeEvent({ kind: "range_change", studentId, range, by }),
      ]);
    },
    [commit],
  );

  const startTurn = useCallback(
    (studentId: string) => {
      commit([makeEvent({ kind: "turn_start", studentId })]);
    },
    [commit],
  );

  const finishTurn = useCallback(
    (studentId: string) => {
      commit([makeEvent({ kind: "turn_finish", studentId })]);
    },
    [commit],
  );

  const addMark = useCallback(
    (mark: NewMark) => {
      const studentId = derived.activeStudentId;
      if (!studentId) return;
      commit([
        makeEvent({
          kind: "mark",
          studentId,
          surah: mark.surah,
          ayah: mark.ayah,
          wordIndex: mark.wordIndex,
          type: mark.type,
          note: mark.note,
          action: "add",
          // An edit to an existing mark keeps the original tap: the moment the
          // word was heard has not changed just because the note was reworded.
          tappedAt:
            derived.liveMarks.find(
              (m) =>
                m.surah === mark.surah &&
                m.ayah === mark.ayah &&
                m.wordIndex === mark.wordIndex,
            )?.tappedAt ?? mark.tappedAt,
        }),
      ]);
    },
    [commit, derived.activeStudentId, derived.liveMarks],
  );

  const removeMark = useCallback(
    (surah: number, ayah: number, wordIndex: number) => {
      const studentId = derived.activeStudentId;
      if (!studentId) return;
      // The remove event carries the type of the mark it undoes, so the log
      // stays readable on its own without replaying the whole session.
      const existing = derived.liveMarks.find(
        (m) =>
          m.surah === surah && m.ayah === ayah && m.wordIndex === wordIndex,
      );
      if (!existing) return;
      commit([
        makeEvent({
          kind: "mark",
          studentId,
          surah,
          ayah,
          wordIndex,
          type: existing.type,
          note: existing.note,
          action: "remove",
          tappedAt: existing.tappedAt,
        }),
      ]);
    },
    [commit, derived.activeStudentId, derived.liveMarks],
  );

  const setBreak = useCallback(
    (on: boolean) => {
      commit([makeEvent({ kind: "break", studentId: "", on })]);
    },
    [commit],
  );

  const sendChat = useCallback(
    (text: string) => {
      const body = text.trim();
      if (!body) return;
      commit([
        makeEvent({
          kind: "chat",
          from: meId,
          fromName: role === "teacher" ? TEACHER_NAME : LIVE_STUDENT_NAME,
          text: body,
        }),
      ]);
    },
    [commit, meId, role],
  );

  const setMic = useCallback(
    (open: boolean) => {
      commit([makeEvent({ kind: "mic", who: meId, muted: !open })]);
    },
    [commit, meId],
  );

  const leaveRoom = useCallback(() => {
    // Only a student occupies a tile; the teacher leaving would empty the room.
    if (role !== "student") return;
    commit([makeEvent({ kind: "leave", studentId: LIVE_STUDENT_ID })]);
  }, [commit, role]);

  /* --- recording ---------------------------------------------------------- */

  const requestRecording = useCallback(() => {
    // Only the teacher asks, and only while someone is actually reciting.
    if (role !== "teacher") return;
    const studentId = derived.activeStudentId;
    if (!studentId) return;
    commit([makeEvent({ kind: "rec_request", studentId })]);
  }, [commit, derived.activeStudentId, role]);

  const stopRecording = useCallback(() => {
    const { status, studentId, recordingId, startedAt } = derived.recording;
    if (status !== "recording" || !studentId || !recordingId) return;
    // The teacher can call time on a recording, but the bytes are on the
    // student's device, so the teacher's tab cannot report their size. The
    // student's tab writes the real measurements when its recorder stops; this
    // event is what tells it to. Duration is the one fact both tabs can agree
    // on, because it comes from the clock rather than the file.
    const durationMs = startedAt ? Date.now() - Date.parse(startedAt) : 0;
    commit([
      makeEvent({
        kind: "rec_stop",
        studentId,
        recordingId,
        durationMs: Math.max(0, durationMs),
        bytes: 0,
        mimeType: "",
        outcome: "ok",
      }),
    ]);
  }, [commit, derived.recording]);

  const answerRecording = useCallback(
    (granted: boolean, _reason?: RecDenial) => {
      // The answer belongs to the person being recorded, nobody else.
      if (role !== "student") return;
      // Deliberately dropped rather than logged. The teacher gets one neutral
      // outcome; the caller keeps the detail for the student's own screen. The
      // parameter stays in the signature so the refusal path has one obvious
      // place to say what happened — and one obvious place to see it stop.
      void _reason;
      commit([
        makeEvent({
          kind: "rec_consent",
          studentId: LIVE_STUDENT_ID,
          granted,
        }),
      ]);
    },
    [commit, role],
  );

  const noteRecordingStarted = useCallback(
    (recordingId: string) => {
      if (role !== "student") return;
      commit([
        makeEvent({ kind: "rec_start", studentId: LIVE_STUDENT_ID, recordingId }),
      ]);
    },
    [commit, role],
  );

  const noteRecordingStopped = useCallback(
    (
      recordingId: string,
      facts: {
        durationMs: number;
        bytes: number;
        mimeType: string;
        outcome: RecOutcome;
      },
    ) => {
      if (role !== "student") return;
      commit([
        makeEvent({
          kind: "rec_stop",
          studentId: LIVE_STUDENT_ID,
          recordingId,
          ...facts,
        }),
      ]);
    },
    [commit, role],
  );

  const resetDemo = useCallback(() => {
    replaceLog(buildSeedEvents());
    // The audio goes when the log does. Leaving clips behind would orphan
    // megabytes in IndexedDB that no screen can reach or delete.
    void clearClips();
  }, []);

  const exportJSON = useCallback(() => {
    const blob = new Blob([buildExport(events)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `recitation-correction-log-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [events]);

  /* --- student conveniences ---------------------------------------------- */

  const myEntry = useMemo(
    () => findEntry(derived, LIVE_STUDENT_ID),
    [derived],
  );
  const myPosition = useMemo(
    () => queuePosition(derived, LIVE_STUDENT_ID),
    [derived],
  );
  const myLastTurn = useMemo(
    () => lastTurnFor(derived, LIVE_STUDENT_ID),
    [derived],
  );

  const progress = useMemo(
    () => computeProgress(derived.completedTurns),
    [derived.completedTurns],
  );

  const progressFor = useCallback(
    (studentId: string) =>
      computeProgress(
        derived.completedTurns.filter((t) => t.studentId === studentId),
      ),
    [derived.completedTurns],
  );

  return {
    ready,
    role,
    meId,

    queue: derived.queue,
    activeStudentId: derived.activeStudentId,
    isOnBreak: derived.isOnBreak,
    liveMarks: derived.liveMarks,
    liveRange: derived.liveRange,
    liveStartedAt: derived.liveStartedAt,
    completedTurns: derived.completedTurns,
    events,

    chat: derived.chat,
    muted: derived.muted,
    speakingSeconds: derived.speakingSeconds,
    leftIds: derived.leftIds,
    micOpen: derived.muted[meId] === false,
    recording: derived.recording,
    recordedThisTurn: derived.recordedThisTurn,

    myEntry,
    myPosition,
    myLastTurn,
    amReciting: derived.activeStudentId === LIVE_STUDENT_ID,

    progress,
    progressFor,

    joinQueue,
    changeRange,
    startTurn,
    finishTurn,
    addMark,
    removeMark,
    setBreak,
    sendChat,
    setMic,
    leaveRoom,
    requestRecording,
    stopRecording,
    answerRecording,
    noteRecordingStarted,
    noteRecordingStopped,
    resetDemo,
    exportJSON,
  };
}
