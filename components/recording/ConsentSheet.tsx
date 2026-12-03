"use client";

/**
 * The student's consent prompt for audio recording, and the three ways it can
 * fail to start (permission blocked, no browser support, no microphone).
 *
 * This is a child-adjacent prompt and the person asking is a teacher, an
 * authority figure. The interface must not lean on the child: accept and
 * decline are the same variant, the same width, side by side, with neither
 * praised nor warned. Initial focus lands on the sheet's close control (the
 * first focusable element), so pressing Enter on open never accepts.
 */

import type { ReactNode } from "react";

import { t } from "@/lib/i18n";

import { Button } from "../ui/primitives";
import { Sheet } from "../ui/Sheet";

export type ConsentPhase = "asking" | "blocked" | "unsupported" | "no-device";

export type ConsentSheetProps = {
  open: boolean;
  phase: ConsentPhase;
  onAccept: () => void;
  onDecline: () => void;
  onRetry: () => void;
  onContinueWithout: () => void;
  /**
   * Called when the sheet is dismissed by scrim, close button or Escape.
   *
   * Dismissing is neither consent nor a decline. Treating it as consent would
   * record a child who only tapped away; treating it as a decline would write
   * a refusal they never made. The caller lets the request lapse quietly.
   */
  onDismiss: () => void;
  /**
   * Set when the browser has hard-denied the microphone. A script cannot
   * re-prompt in that state, so Retry would do nothing and says why instead.
   */
  retryDisabledReason?: string;
};

export function ConsentSheet({
  open,
  phase,
  onAccept,
  onDecline,
  onRetry,
  onContinueWithout,
  onDismiss,
  retryDisabledReason,
}: ConsentSheetProps) {
  const r = t.recording;

  let title: string;
  let body: ReactNode;

  switch (phase) {
    case "asking":
      title = r.consentTitle;
      body = (
        <>
          <p className="text-[14px] leading-relaxed text-fg">{r.consentBody}</p>
          <ul className="mt-3 flex list-disc flex-col gap-2 ps-5 text-[13px] leading-relaxed text-muted">
            <li>{r.consentPointDevice}</li>
            <li>{r.consentPointExport}</li>
            <li>{r.consentPointStop}</li>
            <li>{r.consentPointDelete}</li>
          </ul>
          <p className="mt-3 text-[14px] leading-relaxed text-fg">
            {r.consentYourChoice}
          </p>
          <div className="mt-4 grid grid-cols-2 gap-2.5">
            <Button type="button" variant="secondary" full onClick={onAccept}>
              {r.consentAccept}
            </Button>
            <Button type="button" variant="secondary" full onClick={onDecline}>
              {r.consentDecline}
            </Button>
          </div>
        </>
      );
      break;
    case "blocked":
      title = r.micBlockedTitle;
      body = (
        <>
          <p className="text-[14px] leading-relaxed text-fg">{r.micBlockedBody}</p>
          <div className="mt-4 grid grid-cols-2 gap-2.5">
            <Button
              type="button"
              variant="secondary"
              full
              onClick={onRetry}
              disabledReason={retryDisabledReason}
            >
              {r.micRetry}
            </Button>
            <Button
              type="button"
              variant="secondary"
              full
              onClick={onContinueWithout}
            >
              {r.micContinueWithout}
            </Button>
          </div>
        </>
      );
      break;
    case "unsupported":
    case "no-device":
      title = phase === "unsupported" ? r.unsupportedTitle : r.noDeviceTitle;
      body = (
        <>
          <p className="text-[14px] leading-relaxed text-fg">
            {phase === "unsupported" ? r.unsupportedBody : r.noDeviceBody}
          </p>
          <div className="mt-4">
            <Button
              type="button"
              variant="secondary"
              full
              onClick={onContinueWithout}
            >
              {r.micContinueWithout}
            </Button>
          </div>
        </>
      );
      break;
  }

  return (
    <Sheet open={open} onClose={onDismiss} title={title}>
      {body}
    </Sheet>
  );
}
