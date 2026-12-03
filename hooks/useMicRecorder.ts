"use client";

/**
 * The student-side actuator for recording.
 *
 * The teacher asks by writing an event; this hook is the only code that
 * actually captures audio. It never starts on its own. Consent is a human act
 * and Safari only grants getUserMedia inside a user gesture, so the consent
 * screen calls `accept()` from its button's click handler and nothing else.
 *
 * Usage, in the one component that shows the consent prompt:
 *
 *   const { accept, decline, stop, busy } = useMicRecorder(session);
 *   // session.recording.status === "requested"  -> show a prompt
 *   //   "Allow"   onClick={accept}
 *   //   "Decline" onClick={decline}
 *   // busy                                      -> show a stop control
 *   //   "Stop"    onClick={stop}
 *
 * Mount it exactly once per student tab. Two instances would both try to
 * capture and both report.
 *
 * `accept()` lives here rather than the screen calling
 * `session.answerRecording(true)` first. The log write goes through
 * localStorage and a BroadcastChannel, and the permission prompt must be
 * requested synchronously from the click. Keeping both in one function means
 * getUserMedia is the first thing that runs in the handler, and consent is
 * only logged once a stream really exists. A student who clicks Allow and then
 * hits a blocked microphone therefore produces one `denied` answer, not a
 * `granted` followed by a failure.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { type RecDenial, type RecOutcome, newId } from "@/lib/eventLog";
import {
  canRecord,
  deleteRecording,
  hasRoomToRecord,
  pickMimeType,
  putChunk,
  recordingStats,
} from "@/lib/recordings";
import type { SessionState } from "@/hooks/useSessionState";

/** How often the recorder hands over a chunk. A crash loses at most this much. */
const TIMESLICE_MS = 3000;

/** Speech at this rate is clear and a 15-minute turn stays small. */
const BITS_PER_SECOND = 64000;

/** A recording that nobody stopped ends here. */
const HARD_CAP_MS = 15 * 60 * 1000;

/**
 * There is no remote audio to cancel, so echo cancellation has nothing to do.
 * Noise suppression and automatic gain control are worse than useless here:
 * they flatten exactly the detail that tajwid judgements depend on, the
 * nasalisation of ghunnah, the length of madd and the breath around a
 * letter. A processed signal would make the clip useless for the one thing
 * this demo exists to produce, so all three are off and the input is mono.
 */
const AUDIO_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  },
};

/** Everything about the capture in flight. Held in a ref, never in state. */
type Capture = {
  recordingId: string;
  recorder: MediaRecorder;
  stream: MediaStream;
  /** The instant `onstart` fired; the duration is measured from here. */
  startedAtMs: number;
  startedLogged: boolean;
  /** True once the shared status has shown "recording" at least once. */
  sawRecording: boolean;
  /** Set when stop has been requested; later requests are ignored. */
  stopping: boolean;
  /** Set when the stop has been written to the log. Exactly one per capture. */
  reported: boolean;
  outcome: RecOutcome;
  nextSeq: number;
  /** Bytes confirmed written, for the synchronous pagehide report. */
  savedBytes: number;
  /** Chunk writes run one after another so sequence numbers land in order. */
  writes: Promise<void>;
  capTimer: ReturnType<typeof setTimeout> | null;
};

export type MicRecorder = {
  /**
   * Call from the Allow button's click handler. Resolves when capture has been
   * started or the request has been refused; never rejects.
   */
  accept: () => Promise<void>;
  /** Answers the request with a refusal. Call from the Decline button. */
  decline: () => void;
  /** Student presses stop. Logged with outcome "revoked". */
  stop: () => void;
  /** True while a capture is running. */
  busy: boolean;
};

/**
 * A blocked permission cannot be re-prompted from script once the browser has
 * remembered the refusal, so the caller has to tell the student to change it in
 * the site's settings. This only chooses the reason to log.
 */
function denialFor(error: unknown): RecDenial {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "permission";
  return "unsupported";
}

function releaseStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

export function useMicRecorder(session: SessionState): MicRecorder {
  const [busy, setBusy] = useState(false);

  const captureRef = useRef<Capture | null>(null);
  const acquiringRef = useRef(false);
  const mountedRef = useRef(false);

  // The latest session, so long-lived handlers (recorder callbacks, timers,
  // pagehide) always call current actions without being re-created. Updated in
  // an effect because refs must not be written during render.
  const sessionRef = useRef(session);
  useEffect(() => {
    sessionRef.current = session;
  });

  const { status } = session.recording;
  const { activeStudentId, amReciting, micOpen } = session;

  const setBusySafe = useCallback((value: boolean) => {
    if (mountedRef.current) setBusy(value);
  }, []);

  /** Writes the one stop event and frees the microphone. Idempotent. */
  const conclude = useCallback(
    async (cap: Capture) => {
      // Wait for in-flight chunk writes so the byte count is the real one.
      await cap.writes;
      releaseStream(cap.stream);
      if (cap.reported) return;
      cap.reported = true;

      let bytes = cap.savedBytes;
      try {
        const stats = await recordingStats(cap.recordingId);
        if (stats) bytes = stats.bytes;
      } catch {
        // The store could not be read; the running total is the best we have.
      }

      sessionRef.current.noteRecordingStopped(cap.recordingId, {
        durationMs: Math.max(0, Date.now() - cap.startedAtMs),
        bytes,
        // What the recorder actually produced, never what was requested.
        mimeType: cap.recorder.mimeType,
        outcome: cap.outcome,
      });

      if (captureRef.current === cap) captureRef.current = null;
      setBusySafe(false);
    },
    [setBusySafe],
  );

  /** Begins stopping. The recorder's `onstop` finishes the job. */
  const finish = useCallback(
    (outcome: RecOutcome) => {
      const cap = captureRef.current;
      if (!cap || cap.stopping) return;
      cap.stopping = true;
      // A failure already recorded (such as a full disk) is not softened to ok.
      if (cap.outcome !== "failed") cap.outcome = outcome;
      if (cap.capTimer) clearTimeout(cap.capTimer);
      cap.capTimer = null;

      if (cap.recorder.state === "inactive") {
        void conclude(cap);
        return;
      }
      try {
        cap.recorder.stop();
      } catch {
        void conclude(cap);
      }
    },
    [conclude],
  );

  const accept = useCallback(async () => {
    if (acquiringRef.current || captureRef.current) return;
    if (sessionRef.current.recording.status !== "requested") return;
    acquiringRef.current = true;

    const deny = (reason: RecDenial) =>
      sessionRef.current.answerRecording(false, reason);

    try {
      if (!canRecord() || !navigator.mediaDevices?.getUserMedia) {
        deny("unsupported");
        return;
      }

      // getUserMedia is called before any await so the click's user activation
      // is still live when the browser decides whether to prompt.
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
      } catch (error) {
        deny(denialFor(error));
        return;
      }

      if (!(await hasRoomToRecord())) {
        releaseStream(stream);
        deny("unsupported");
        return;
      }

      // The id exists before capture starts so every chunk has a home.
      const recordingId = newId();
      const mimeType = pickMimeType();

      let recorder: MediaRecorder;
      try {
        const options: MediaRecorderOptions = {
          audioBitsPerSecond: BITS_PER_SECOND,
        };
        if (mimeType) options.mimeType = mimeType;
        recorder = new MediaRecorder(stream, options);
      } catch {
        releaseStream(stream);
        deny("unsupported");
        return;
      }

      const cap: Capture = {
        recordingId,
        recorder,
        stream,
        startedAtMs: Date.now(),
        startedLogged: false,
        sawRecording: false,
        stopping: false,
        reported: false,
        outcome: "ok",
        nextSeq: 0,
        savedBytes: 0,
        writes: Promise.resolve(),
        capTimer: null,
      };

      // Honour the meeting's mute from the first sample. A disabled track
      // records silence, so the timeline stays continuous.
      for (const track of stream.getAudioTracks()) {
        track.enabled = sessionRef.current.micOpen;
      }

      recorder.onstart = () => {
        // The log says capture began only once it actually did. The zero point
        // for mark offsets is this instant.
        cap.startedAtMs = Date.now();
        cap.startedLogged = true;
        sessionRef.current.noteRecordingStarted(recordingId);
      };

      recorder.ondataavailable = (e: BlobEvent) => {
        if (e.data.size === 0) return;
        const blob = e.data;
        const seq = cap.nextSeq++;
        cap.writes = cap.writes.then(async () => {
          // After a failed write, later chunks would leave a hole in the clip.
          if (cap.outcome === "failed") return;
          try {
            const data = await blob.arrayBuffer();
            await putChunk(recordingId, seq, data, Date.now());
            cap.savedBytes += data.byteLength;
          } catch {
            // Whatever is already saved stays; a partial clip is still usable.
            // A full store (ClipSaveError "quota") is the expected cause, but
            // any write failure ends capture the same way because nothing further can be kept.
            cap.outcome = "failed";
            finish("failed");
          }
        });
      };

      recorder.onerror = () => {
        cap.outcome = "failed";
        finish("failed");
      };

      recorder.onstop = () => {
        void conclude(cap);
      };

      try {
        recorder.start(TIMESLICE_MS);
      } catch {
        releaseStream(stream);
        deny("unsupported");
        void deleteRecording(recordingId);
        return;
      }

      captureRef.current = cap;
      cap.capTimer = setTimeout(() => finish("ok"), HARD_CAP_MS);
      setBusySafe(true);

      // `onstart` fires as a later task, so consent is logged before the start.
      sessionRef.current.answerRecording(true);
    } finally {
      acquiringRef.current = false;
    }
  }, [conclude, finish, setBusySafe]);

  const decline = useCallback(() => {
    if (captureRef.current || acquiringRef.current) return;
    if (sessionRef.current.recording.status !== "requested") return;
    sessionRef.current.answerRecording(false, "declined");
  }, []);

  const stop = useCallback(() => finish("revoked"), [finish]);

  // Stops that come from the shared log: the teacher's rec_stop, and the turn
  // ending. Keyed on the values themselves so a log change that leaves them
  // alone does nothing.
  useEffect(() => {
    const cap = captureRef.current;
    if (!cap) return;
    if (status === "recording") cap.sawRecording = true;
    // The status passes through "requested" between our consent and the start
    // event landing, so only a status that has already shown "recording" and
    // then left it counts as the teacher's stop.
    const teacherStopped = cap.sawRecording && status !== "recording";
    const turnEnded = !amReciting || activeStudentId === null;
    if (teacherStopped || turnEnded) finish("ok");
  }, [status, activeStudentId, amReciting, finish]);

  // The meeting mute. Disabling the track keeps the timeline continuous, so
  // every mark's audio offset stays valid.
  useEffect(() => {
    const cap = captureRef.current;
    if (!cap) return;
    for (const track of cap.stream.getAudioTracks()) track.enabled = micOpen;
  }, [micOpen]);

  // Best effort. The page may be gone before anything async finishes, but a
  // localStorage write is synchronous, so the stop usually lands. The audio
  // already stored survives either way.
  useEffect(() => {
    const onPageHide = () => {
      const cap = captureRef.current;
      if (!cap || cap.reported) return;
      cap.reported = true;
      cap.stopping = true;
      cap.outcome = "failed";
      releaseStream(cap.stream);
      try {
        if (cap.recorder.state !== "inactive") cap.recorder.stop();
      } catch {
        // The page is closing; nothing more can be done about it.
      }
      sessionRef.current.noteRecordingStopped(cap.recordingId, {
        durationMs: Math.max(0, Date.now() - cap.startedAtMs),
        bytes: cap.savedBytes,
        mimeType: cap.recorder.mimeType,
        outcome: "failed",
      });
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  // Unmount releases the microphone and ends any capture still running.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const cap = captureRef.current;
      if (!cap) return;
      if (cap.capTimer) clearTimeout(cap.capTimer);
      cap.capTimer = null;
      // Tracks go immediately; the stop report follows once writes drain.
      releaseStream(cap.stream);
      finish("ok");
    };
  }, [finish]);

  return { accept, decline, stop, busy };
}
