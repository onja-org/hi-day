"use client";

import type { CutWhileAwayState } from "@/hooks/useCutWhileAway";
import { formatDuration } from "@/lib/formatDuration";
import { formatShortDate } from "@/lib/formatShortDate";
import { formatTimeOfDay } from "@/lib/formatTimeOfDay";
import { Modal } from "./Modal";

type CutWhileAwayDialogProps = {
  away: CutWhileAwayState;
};

/**
 * Asks whether the person was working after the server stopped their web
 * timer while this page was quiet, the web's version of the desktop's
 * "You were away" (ADR-0028). It says only what is known: the page lost
 * contact, which is true whether the tab froze, closed or went offline.
 */
export function CutWhileAwayDialog({ away }: CutWhileAwayDialogProps) {
  const { question, settledElsewhere } = away;

  if (question?.canKeep) {
    const stoppedAt = new Date(question.endedAt);
    const awayMinutes = Math.max(
      0,
      Math.round(
        (new Date(question.returnedAt).getTime() - stoppedAt.getTime()) /
          60_000,
      ),
    );
    return (
      <Modal
        title={`Your timer stopped at ${formatTimeOfDay(stoppedAt)}`}
        onClose={away.onClose}
      >
        <p className="text-sm text-slate-900">
          Hi Day lost contact with this page, so the timer stopped. Were you
          working since then?
        </p>
        <p className="text-sm text-slate-900">
          Stopped for{" "}
          <span className="font-data font-semibold">
            {formatDuration(awayMinutes)}
          </span>
        </p>
        {away.error && (
          <p role="alert" className="text-sm text-error">
            {away.error}
          </p>
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:justify-center">
          <button
            type="button"
            disabled={away.isAnswering}
            onClick={() => away.onAnswer("discard")}
            className="h-11 cursor-pointer rounded-brand-sm border-2 border-ink px-4 font-semibold text-slate-900 hover:bg-cream disabled:cursor-not-allowed disabled:opacity-60"
          >
            Discard and resume
          </button>
          <button
            type="button"
            disabled={away.isAnswering}
            onClick={() => away.onAnswer("keep")}
            className="h-11 cursor-pointer rounded-brand-sm border-2 border-ink bg-primary px-4 font-bold text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Keep it — I was working
          </button>
        </div>
      </Modal>
    );
  }

  const notice = question ?? settledElsewhere;
  if (!notice) return null;

  const stoppedAt = new Date(notice.endedAt);
  const when = `${formatShortDate(stoppedAt)} at ${formatTimeOfDay(stoppedAt)}`;
  const onClose = question ? away.onClose : away.onDismissSettled;
  return (
    <Modal title="Your timer stopped" onClose={onClose}>
      <p className="text-sm text-slate-900">
        {question
          ? `Hi Day lost contact with this page on ${when}, so your timer stopped.`
          : `A timer was started somewhere else, so the time after ${when} wasn't kept.`}{" "}
        If you were working after that, add the time from your timesheet.
      </p>
      <button
        type="button"
        onClick={onClose}
        className="h-11 cursor-pointer self-end rounded-brand-sm border-2 border-ink bg-primary px-4 font-bold text-white hover:bg-primary/90"
      >
        Got it
      </button>
    </Modal>
  );
}
