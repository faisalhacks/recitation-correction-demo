"use client";

/**
 * Student's turn summary (BUILD_BRIEF.md §8.6).
 *
 * Opens automatically when the teacher finishes the student's turn — the
 * student's first sight of the marks, which were deliberately hidden during
 * recitation (see StudentMeeting.tsx). Reads as a debrief, not a scoreboard:
 * totals up front, the passage in context, then every mark spelled out.
 *
 * A mark can sit outside the current range if the teacher narrowed the range
 * mid-turn (§10 — marks outside a new range are kept, never deleted).
 * `AyahText` only renders words inside `range`, so those marks are listed
 * here but will not appear underlined in the passage above.
 */

import { useRef, useState } from "react";

import type { AyahRange, MistakeType, RecitationType } from "@/lib/eventLog";
import { MISTAKE_META, RECITATION_META } from "@/lib/eventLog";
import { formatRange, formatRangeShort, getWordText } from "@/lib/quran";
import { formatDuration } from "@/hooks/useElapsed";
import { AyahText } from "@/components/quran/AyahText";
import {
  RecordingPlayer,
  type RecordingPlayerHandle,
} from "@/components/recording/RecordingPlayer";
import { Button, Card, Chip, Dot, EmptyState, SectionTitle, StatTile } from "@/components/ui/primitives";
import { Sheet } from "@/components/ui/Sheet";
import { useRecordingAudio } from "@/hooks/useRecordingAudio";
import { fmtCallTime, t } from "@/lib/i18n";
import { deleteRecording } from "@/lib/recordings";

export type SummaryMark = {
  surah: number;
  ayah: number;
  /** 1-based. */
  wordIndex: number;
  type: MistakeType;
  note: string;
  /** Milliseconds into the turn's recording; absent when the turn has none. */
  audioOffsetMs?: number;
};

function elapsedSeconds(startedAt: string, finishedAt: string): number {
  const start = new Date(startedAt).getTime();
  const end = new Date(finishedAt).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return 0;
  return Math.max(0, Math.round((end - start) / 1000));
}

function isOutOfRange(mark: SummaryMark, range: AyahRange): boolean {
  const lo = Math.min(range.from, range.to);
  const hi = Math.max(range.from, range.to);
  return mark.surah !== range.surah || mark.ayah < lo || mark.ayah > hi;
}

export function Summary({
  studentName,
  range,
  recType,
  marks,
  startedAt,
  finishedAt,
  ayahCount,
  wordCount,
  recordingId,
  recordingDurationMs,
  recordingMimeType,
  onViewProgress,
  onBackToMeeting,
}: {
  studentName: string;
  range: AyahRange;
  recType: RecitationType;
  marks: SummaryMark[];
  startedAt: string;
  finishedAt: string;
  ayahCount: number;
  wordCount: number;
  /** The turn's recording in IndexedDB, if one was made. */
  recordingId?: string;
  /** Length from the log; the audio element cannot be trusted for it. */
  recordingDurationMs?: number;
  recordingMimeType?: string;
  onViewProgress: () => void;
  onBackToMeeting: () => void;
}) {
  const duration = formatDuration(elapsedSeconds(startedAt, finishedAt));

  // After a delete the id is dropped so the hook revokes its object URL.
  const [deleted, setDeleted] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [activeRow, setActiveRow] = useState<number | null>(null);
  const playerRef = useRef<RecordingPlayerHandle>(null);
  const liveRecordingId = deleted ? null : recordingId;
  const audio = useRecordingAudio(liveRecordingId, recordingMimeType);
  const durationMs = recordingDurationMs ?? 0;
  const hasRecording = Boolean(recordingId);

  /** A mark is playable only if its offset lands inside the recording. */
  const offsetOf = (mark: SummaryMark): number | null =>
    mark.audioOffsetMs !== undefined &&
    mark.audioOffsetMs >= 0 &&
    mark.audioOffsetMs <= durationMs
      ? mark.audioOffsetMs
      : null;
  const markedInAudio = marks.filter((m) => offsetOf(m) !== null).length;

  const listenTo = (row: number, offsetMs: number) => {
    setActiveRow(row);
    playerRef.current?.playClip(offsetMs);
  };

  const confirmDelete = async () => {
    setConfirmingDelete(false);
    setActiveRow(null);
    if (recordingId) await deleteRecording(recordingId);
    setDeleted(true);
  };

  const counts = new Map<MistakeType, number>();
  for (const m of marks) counts.set(m.type, (counts.get(m.type) ?? 0) + 1);
  const occurredTypes = (Object.keys(MISTAKE_META) as MistakeType[]).filter(
    (t) => (counts.get(t) ?? 0) > 0,
  );

  const orderedMarks = [...marks].sort((a, b) =>
    a.surah !== b.surah
      ? a.surah - b.surah
      : a.ayah !== b.ayah
        ? a.ayah - b.ayah
        : a.wordIndex - b.wordIndex,
  );

  return (
    <div className="relative flex flex-col flex-1 min-h-0">
    <div className="flex flex-col gap-3 px-4 py-4 flex-1 min-h-0 overflow-y-auto scroll-area">
      <Card className="px-4 py-3">
        <p className="text-[13px] text-dim">{t.summary.turnOf(studentName)}</p>
        <p className="text-[16px] font-medium text-fg mt-0.5">
          {formatRange(range.surah, range.from, range.to)}
        </p>
        <div className="flex items-center gap-2 mt-2 flex-wrap">
          <Chip tone="green">{RECITATION_META[recType].label}</Chip>
          <Chip tone="neutral">{duration}</Chip>
        </div>
        {!hasRecording ? (
          <p className="text-xs text-dim mt-2">{t.playback.noneForTurn}</p>
        ) : null}
      </Card>

      {hasRecording ? (
        <Card className="px-4 py-3 flex flex-col gap-3">
          <SectionTitle>{t.playback.title}</SectionTitle>
          {deleted ? (
            <p className="text-[13px] text-muted leading-snug">{t.playback.deletedNote}</p>
          ) : audio.status === "loading" ? (
            <p className="text-[13px] text-dim">{t.playback.loading}</p>
          ) : audio.status === "missing" ? (
            <div className="flex flex-col gap-1">
              <p className="text-[14px] text-fg font-medium">{t.playback.missingTitle}</p>
              <p className="text-[13px] text-muted leading-snug">{t.playback.missingBody}</p>
            </div>
          ) : (
            <>
              <p className="text-[13px] text-fg">{t.playback.marksWithAudio(markedInAudio)}</p>
              <p className="text-[13px] text-muted leading-snug">{t.playback.howItWorks}</p>
              {/* Not optional: the offset is when the teacher tapped, after
                  hearing the mistake, so the student must be told it is rough. */}
              <p className="text-[13px] text-muted leading-snug">{t.playback.approximate}</p>
              <ul className="flex flex-col gap-1 text-xs text-dim leading-snug">
                <li>{t.playback.privacy}</li>
                <li>{t.playback.privacySharedDevice}</li>
                <li>{t.playback.privacyExport}</li>
                <li>{t.playback.privacyReset}</li>
              </ul>
              <Button variant="danger" full onClick={() => setConfirmingDelete(true)}>
                {t.playback.delete}
              </Button>
            </>
          )}
        </Card>
      ) : null}

      <Card className="px-4 py-3 flex flex-col gap-3">
        <SectionTitle>{t.summary.totals}</SectionTitle>
        <div className="grid grid-cols-3 gap-2">
          <StatTile label={t.summary.statAyahs} value={ayahCount} />
          <StatTile label={t.summary.statWords} value={wordCount} />
          <StatTile label={t.summary.statMarks} value={marks.length} />
        </div>
        {occurredTypes.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {occurredTypes.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border bg-field text-muted border-line-strong"
              >
                <Dot color={MISTAKE_META[t].color} />
                {MISTAKE_META[t].label}
                <span className="text-fg font-medium tabular-nums">
                  {counts.get(t)}
                </span>
              </span>
            ))}
          </div>
        ) : null}
      </Card>

      <Card className="px-3 py-3">
        <SectionTitle>{t.summary.passage}</SectionTitle>
        <div className="mt-2">
          <AyahText surah={range.surah} from={range.from} to={range.to} marks={marks} />
        </div>
      </Card>

      <Card className="px-4 py-3 flex flex-col gap-3">
        <SectionTitle>{t.summary.markedWords}</SectionTitle>
        {orderedMarks.length === 0 ? (
          <EmptyState title={t.summary.cleanTurnTitle}>
            {t.summary.cleanTurnBody}
          </EmptyState>
        ) : (
          <ul className="flex flex-col gap-2">
            {orderedMarks.map((mark, i) => {
              const text = getWordText(mark.surah, mark.ayah, mark.wordIndex);
              const outOfRange = isOutOfRange(mark, range);
              const offsetMs = audio.status === "ready" ? offsetOf(mark) : null;
              const isPlaying = activeRow === i;
              return (
                <Card
                  as="li"
                  key={`${mark.surah}:${mark.ayah}:${mark.wordIndex}:${i}`}
                  className={`px-3 py-2.5 flex items-start gap-3 ${
                    isPlaying ? "border-green-bright! ring-1 ring-green-bright/40" : ""
                  }`}
                >
                  <span
                    dir="rtl"
                    lang="ar"
                    className="arabic text-2xl shrink-0"
                    style={{ lineHeight: 1.6 }}
                  >
                    {text ?? "—"}
                  </span>
                  <div className="flex flex-col gap-1 min-w-0 grow">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs text-dim tabular-nums">
                        {formatRangeShort(mark.surah, mark.ayah, mark.ayah)}
                      </span>
                      {outOfRange ? (
                        <Chip tone="neutral">{t.summary.outsideCurrentRange}</Chip>
                      ) : null}
                    </div>
                    <span className="inline-flex items-center gap-1.5 text-[13px] text-fg">
                      <Dot color={MISTAKE_META[mark.type].color} />
                      {MISTAKE_META[mark.type].label}
                    </span>
                    <p className="text-[13px] text-muted leading-snug">
                      {mark.note ? (
                        // Teacher-typed free text — script unknown, so let the
                        // browser pick its own direction rather than inherit ours.
                        <span dir="auto">{mark.note}</span>
                      ) : (
                        <span className="text-faint italic">{t.summary.noNoteAdded}</span>
                      )}
                    </p>
                    {isPlaying ? (
                      <span className="text-xs text-green-bright font-medium">
                        {t.playback.nowPlaying}
                      </span>
                    ) : audio.status === "ready" && offsetMs === null ? (
                      <span className="text-xs text-dim">{t.playback.markOutsideRecording}</span>
                    ) : null}
                  </div>
                  {offsetMs !== null ? (
                    <button
                      type="button"
                      onClick={() => listenTo(i, offsetMs)}
                      aria-label={t.playback.listenAtMarkAria(fmtCallTime(offsetMs / 1000))}
                      className="shrink-0 w-11 h-11 flex flex-col items-center justify-center gap-0.5 rounded-field bg-field border border-line-strong text-green-bright hover:border-green-bright/50"
                    >
                      <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M4 2.5v11l9-5.5z" fill="currentColor" />
                      </svg>
                      <span className="text-[10px] leading-none text-muted">
                        {t.playback.listenAtMark}
                      </span>
                    </button>
                  ) : null}
                </Card>
              );
            })}
          </ul>
        )}
      </Card>

      <div className="flex flex-col gap-2 pb-2">
        <Button variant="primary" full onClick={onViewProgress}>
          {t.summary.viewProgress}
        </Button>
        <Button variant="secondary" full onClick={onBackToMeeting}>
          {t.summary.backToMeeting}
        </Button>
      </div>
    </div>

    {audio.status === "ready" && audio.url ? (
      <div className="shrink-0 border-t border-line bg-surface px-4 py-2">
        <RecordingPlayer
          ref={playerRef}
          src={audio.url}
          durationMs={durationMs}
          ticks={marks.flatMap((m) => {
            const o = offsetOf(m);
            return o === null ? [] : [o];
          })}
          onClipChange={(offset) => {
            if (offset === null) setActiveRow(null);
          }}
        />
      </div>
    ) : null}

    <Sheet
      open={confirmingDelete}
      onClose={() => setConfirmingDelete(false)}
      title={t.playback.deleteTitle}
    >
      <p className="text-[13px] text-muted leading-snug mb-4">{t.playback.deleteBody}</p>
      <div className="flex flex-col gap-2">
        <Button variant="danger" full onClick={() => void confirmDelete()}>
          {t.playback.deleteConfirm}
        </Button>
        <Button variant="secondary" full onClick={() => setConfirmingDelete(false)}>
          {t.playback.deleteCancel}
        </Button>
      </div>
    </Sheet>
    </div>
  );
}
