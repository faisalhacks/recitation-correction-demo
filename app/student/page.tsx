"use client";

/**
 * The student's whole journey, as a state machine over derived state.
 *
 * There are no per-screen URLs on purpose. Which screen shows is a function of
 * the log, so when the teacher starts or finishes a turn in the other tab this
 * screen follows along by itself — no navigation to race, and the summary
 * "opens automatically" (BUILD_BRIEF.md §3.5) because the state says it should.
 *
 * Two things are NOT in the log and stay here: whether this tab has joined the
 * call, and which overlay this person has open. Both are one viewer's business.
 * Joining is per-tab by nature — reload and you are back at the join screen,
 * which is exactly how joining a call behaves.
 *
 * RECORDING LIVES AT THIS LEVEL, and it has to (BUILD_BRIEF.md §20). The
 * microphone is captured by a hook mounted here rather than inside
 * `StudentMeeting`, because this route swaps whole screens underneath it — open
 * the range picker mid-turn and a recorder mounted deeper would be unmounted
 * and the capture would die. For the same reason the recording bar and the
 * consent sheet are siblings of the screen rather than children of it: the
 * chat and participants overlays are `absolute inset-0 z-40`, and a student
 * must never be able to cover the indicator that says they are being recorded.
 */

import { useCallback, useEffect, useState } from "react";

import { CallEnded } from "@/components/meeting/CallEnded";
import { PrejoinScreen } from "@/components/meeting/PrejoinScreen";
import {
  type ConsentPhase,
  ConsentSheet,
} from "@/components/recording/ConsentSheet";
import { RecordingBar } from "@/components/recording/RecordingBar";
import { Progress } from "@/components/screens/student/Progress";
import { RangePicker } from "@/components/screens/student/RangePicker";
import { StudentMeeting } from "@/components/screens/student/StudentMeeting";
import { Summary } from "@/components/screens/student/Summary";
import { PhoneFrame } from "@/components/shell/PhoneFrame";
import { useMicRecorder } from "@/hooks/useMicRecorder";
import { useSessionState } from "@/hooks/useSessionState";
import { LIVE_STUDENT_ID, LIVE_STUDENT_NAME } from "@/lib/eventLog";
import { t } from "@/lib/i18n";
import { buildParticipants } from "@/lib/participants";
import { canRecord } from "@/lib/recordings";

type CallState = "prejoin" | "in" | "left";

export default function StudentRoute() {
  const s = useSessionState("student");
  const recorder = useMicRecorder(s);

  const [call, setCall] = useState<CallState>("prejoin");
  const [name, setName] = useState(LIVE_STUDENT_NAME);
  /** Overlays the student opens themselves; null means "follow the log". */
  const [overlay, setOverlay] = useState<"range" | "progress" | null>(null);
  /** The turn whose summary has been read, so it stops reappearing. */
  const [seenTurnId, setSeenTurnId] = useState<string | null>(null);

  /* --- recording, this tab's share of it ---------------------------------- */

  /**
   * Which face the consent sheet is showing. Local on purpose: the shared log
   * records only that a request was refused, never why (see `RecDenial` in
   * lib/eventLog.ts), and this is the state that tells *this* student what
   * went wrong and what to do about it.
   */
  const [phase, setPhase] = useState<ConsentPhase>("asking");
  /**
   * Set when the student dismisses the sheet without answering. Keyed by the
   * recording request so a later request opens the sheet again. Dismissing is
   * neither consent nor a refusal: the request simply lapses.
   */
  const [lapsed, setLapsed] = useState<string | null>(null);
  /**
   * Which request this student has tapped accept for.
   *
   * Held as the request's own id rather than a boolean, and compared against
   * the live request below. That makes "a new request starts clean" a property
   * of the comparison instead of something an effect has to go and reset —
   * there is no window in which a stale answer could apply to a fresh ask.
   */
  const [attemptedFor, setAttemptedFor] = useState<string | null>(null);

  const status = s.recording.status;
  const requestKey = s.recording.studentId;
  const attempted = attemptedFor !== null && attemptedFor === requestKey;

  /**
   * Work out why an accept did not become a recording.
   *
   * The recorder reports a refusal to the log as a bare boolean, so the reason
   * has to be recovered here. `enumerateDevices` separates the two cases that
   * need different advice: a microphone that is not there cannot be unblocked
   * in site settings, and sending someone hunting for a permission toggle that
   * would not help them is worse than saying nothing.
   *
   * Every branch resolves through the promise, including the synchronous one,
   * so this never sets state straight from the effect body.
   */
  useEffect(() => {
    if (status !== "denied" || !attempted) return;
    let alive = true;
    const resolve = async (): Promise<ConsentPhase> => {
      if (!canRecord()) return "unsupported";
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        return devices.some((d) => d.kind === "audioinput")
          ? "blocked"
          : "no-device";
      } catch {
        return "blocked";
      }
    };
    void resolve().then((p) => {
      if (alive) setPhase(p);
    });
    return () => {
      alive = false;
    };
  }, [status, attempted]);

  const accept = useCallback(() => {
    setAttemptedFor(requestKey);
    // Agreeing to be recorded means your microphone is open. Without this the
    // recorder would start with the track disabled — `micOpen` is false until
    // someone opens it — and capture a minute of silence that looks fine in
    // every indicator and is worthless on playback.
    if (!s.micOpen) s.setMic(true);
    void recorder.accept();
  }, [recorder, requestKey, s]);

  /**
   * A spoken announcement for the end of a recording.
   *
   * The bar unmounts the moment capture stops, so it cannot announce its own
   * stop — a screen reader user would otherwise just lose the indicator with
   * nothing said. This region outlives it.
   *
   * Derived rather than stored: "this turn has a clip and is not capturing"
   * already means a recording finished, so holding it in state would only buy
   * a second render for a string that was knowable the first time.
   */
  const announce =
    status !== "recording" && s.recordedThisTurn
      ? t.recording.announceStopped
      : "";

  if (!s.ready) {
    return (
      <PhoneFrame>
        <div className="flex-1" />
      </PhoneFrame>
    );
  }

  const recording = status === "recording";
  // Asked, not yet answered, and not already waved away.
  const askingNow =
    status === "requested" && lapsed !== s.recording.studentId && call === "in";
  // A failed accept keeps the sheet up, because it is the only place that can
  // explain what happened and offer the student a way forward.
  const explaining = status === "denied" && attempted && call === "in";

  const frame = (children: React.ReactNode) => (
    <PhoneFrame onReset={s.resetDemo}>
      {/* Outside and above every screen and overlay below it. */}
      {recording ? (
        <RecordingBar
          role="student"
          studentName={name}
          paused={!s.micOpen}
          startedAt={s.recording.startedAt}
          onStop={recorder.stop}
        />
      ) : null}

      <div className="sr-only" role="status" aria-live="polite">
        {announce}
      </div>

      <div className="relative flex flex-1 min-h-0 flex-col">{children}</div>

      <ConsentSheet
        open={askingNow || explaining}
        phase={explaining ? phase : "asking"}
        onAccept={accept}
        onDecline={recorder.decline}
        onRetry={accept}
        onContinueWithout={() => {
          // Already logged as refused by the recorder; this just closes the
          // explanation so the student can get on with reciting.
          setAttemptedFor(null);
          setPhase("asking");
        }}
        onDismiss={() => setLapsed(s.recording.studentId)}
      />
    </PhoneFrame>
  );

  /* --- the call itself ---------------------------------------------------- */

  if (call === "prejoin") {
    return frame(
      <PrejoinScreen
        person={{
          id: LIVE_STUDENT_ID,
          name,
          isSelf: true,
          muted: !s.micOpen,
        }}
        name={name}
        onNameChange={setName}
        micOpen={s.micOpen}
        onToggleMic={() => s.setMic(!s.micOpen)}
        onJoin={() => setCall("in")}
        onJoinLowBandwidth={() => setCall("in")}
        onClose={() => setCall("in")}
      />,
    );
  }

  if (call === "left") {
    return frame(<CallEnded onRejoin={() => setCall("in")} />);
  }

  /* --- overlays the student asked for ------------------------------------ */

  if (overlay === "progress") {
    return frame(
      <Progress
        data={s.progress}
        myData={s.progressFor(LIVE_STUDENT_ID)}
        onBack={() => setOverlay(null)}
      />,
    );
  }

  if (overlay === "range" && s.myEntry) {
    return frame(
      <RangePicker
        initial={{ range: s.myEntry.range, recType: s.myEntry.recType }}
        submitLabel={t.range.submitSaveRange}
        onCancel={() => setOverlay(null)}
        onSubmit={(range) => {
          s.changeRange(LIVE_STUDENT_ID, range, "student");
          setOverlay(null);
        }}
      />,
    );
  }

  /* --- otherwise the log decides ----------------------------------------- */

  const finishedTurn =
    s.myEntry?.status === "done" && s.myLastTurn ? s.myLastTurn : null;
  const unreadSummary =
    finishedTurn && finishedTurn.turnId !== seenTurnId ? finishedTurn : null;

  if (unreadSummary) {
    return frame(
      <Summary
        studentName={unreadSummary.name}
        range={unreadSummary.range}
        recType={unreadSummary.recType}
        marks={unreadSummary.marks}
        startedAt={unreadSummary.startedAt}
        finishedAt={unreadSummary.finishedAt}
        ayahCount={unreadSummary.ayahCount}
        wordCount={unreadSummary.wordCount}
        recordingId={unreadSummary.recordingId}
        recordingDurationMs={unreadSummary.recordingDurationMs}
        onViewProgress={() => {
          setSeenTurnId(unreadSummary.turnId);
          setOverlay("progress");
        }}
        onBackToMeeting={() => setSeenTurnId(unreadSummary.turnId)}
      />,
    );
  }

  // Not in the queue — a first visit, a finished turn already reviewed, or a
  // rejoin after leaving. In every case, picking a passage is how you go again.
  if (!s.myEntry || finishedTurn) {
    return frame(
      <RangePicker
        initial={
          s.myEntry
            ? { range: s.myEntry.range, recType: s.myEntry.recType }
            : null
        }
        submitLabel={t.range.submitJoin}
        onSubmit={(range, recType) => s.joinQueue(range, recType, name)}
      />,
    );
  }

  const participants = buildParticipants({
    queue: s.queue,
    activeStudentId: s.activeStudentId,
    muted: s.muted,
    speakingSeconds: s.speakingSeconds,
    meId: s.meId,
  });

  // The halaqah's clock: when the first student joined.
  const meetingStartedAt = s.queue.length > 0 ? s.queue[0].joinedAt : null;

  return frame(
    <StudentMeeting
      participants={participants}
      speakerId={s.activeStudentId}
      startedAt={meetingStartedAt}
      meId={s.meId}
      micOpen={s.micOpen}
      onToggleMic={() => s.setMic(!s.micOpen)}
      chat={s.chat}
      onSendChat={s.sendChat}
      leftIds={s.leftIds}
      onLeave={() => {
        s.leaveRoom();
        setCall("left");
      }}
      range={s.myEntry.range}
      recType={s.myEntry.recType}
      position={s.myPosition}
      amReciting={s.amReciting}
      isOnBreak={s.isOnBreak}
      onEditRange={() => setOverlay("range")}
      onOpenProgress={() => setOverlay("progress")}
    />,
  );
}
