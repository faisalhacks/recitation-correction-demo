"use client";

/**
 * The live recording indicator, shown on both the student and teacher screens.
 *
 * This is the tool's own layer. It is a solid bar above the meeting, not a
 * badge on a tile or the top bar: a REC mark inside the cloned video client
 * would claim that client is recording, and it is not. The bar is deliberately
 * unlike the Jitsi chrome for the same reason.
 *
 * Contrast, computed from the tokens in globals.css with the WCAG relative
 * luminance formula: --color-ink on --color-danger is about 4.7:1, which
 * clears AA for normal text. The paused state uses --color-fg on
 * --color-surface, about 14:1. Both were calculated, not eyeballed.
 */

import { useElapsed } from "@/hooks/useElapsed";
import { fmtCallTime, t } from "@/lib/i18n";

import { Button } from "../ui/primitives";

export type RecordingBarProps = {
  role: "student" | "teacher";
  /** Shown to the teacher only; the student's own bar never names them. */
  studentName: string;
  /** The student muted their mic. The session is still armed, so the bar stays. */
  paused: boolean;
  /** ISO timestamp of when recording began, or null before the first frame. */
  startedAt: string | null;
  onStop: () => void;
  /** When given, Stop renders disabled and says why. */
  stopDisabledReason?: string;
};

export function RecordingBar({
  role,
  studentName,
  paused,
  startedAt,
  onStop,
  stopDisabledReason,
}: RecordingBarProps) {
  const seconds = useElapsed(startedAt);
  const clock = fmtCallTime(seconds);

  const label = paused
    ? role === "student"
      ? t.recording.barPausedStudent
      : t.recording.barPausedTeacher
    : role === "student"
      ? t.recording.barStudent
      : null;

  return (
    // Live region: assistive tech announces the start when the bar mounts and
    // the wording change when it pauses. Colour is never the only signal.
    <div
      role="status"
      aria-live="polite"
      className={[
        "flex h-11 w-full items-center gap-2.5 ps-3 pe-0 border-b-2 border-danger",
        paused ? "bg-surface text-fg" : "bg-danger text-ink",
      ].join(" ")}
    >
      <span className="sr-only">{t.recording.announceStarted}</span>

      {/* The dot pulses only where motion is allowed. Its ring and the solid
          bar carry the signal when motion is reduced. */}
      <span
        aria-hidden
        className={[
          "h-3 w-3 shrink-0 rounded-full ring-2",
          paused
            ? "border-2 border-danger ring-transparent"
            : "bg-ink ring-ink/40 motion-safe:animate-pulse",
        ].join(" ")}
      />

      {/* min-w-0 + truncate lets a long name shrink instead of pushing the
          timer and Stop off a 360px screen. <bdi> isolates a Latin name inside
          Arabic text so the surrounding punctuation does not reorder. */}
      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
        {label ?? (
          <TeacherLabel name={studentName} />
        )}
      </span>

      <span
        dir="ltr"
        role="timer"
        aria-label={t.recording.barElapsedAria(clock)}
        className="tnum shrink-0 text-[13px]"
      >
        {clock}
      </span>

      <Button
        type="button"
        variant="secondary"
        onClick={onStop}
        disabledReason={stopDisabledReason}
        aria-label={t.recording.barStopAria}
        className="shrink-0 min-w-11 rounded-none px-3 text-[13px]"
      >
        {t.recording.barStop}
      </Button>
    </div>
  );
}

/** Teacher-side label with the student's name isolated for bidi. */
function TeacherLabel({ name }: { name: string }) {
  // barTeacher builds the whole sentence; the name is wrapped by splitting
  // on it so the <bdi> sits exactly where the name falls in the string.
  const sentence = t.recording.barTeacher(name);
  const at = sentence.indexOf(name);
  if (at < 0) return <>{sentence}</>;
  return (
    <>
      {sentence.slice(0, at)}
      <bdi>{name}</bdi>
      {sentence.slice(at + name.length)}
    </>
  );
}
