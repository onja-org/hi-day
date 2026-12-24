"use client";

import type { TimeEntryListItem } from "@/types/timeEntry";
import { Modal } from "./Modal";
import { TimeEntryForm } from "./TimeEntryForm";

type TimeEntryFormModalProps = {
  organisationId: string;
  /** The timesheet's zone: the form shows and saves times in it. */
  zone: string;
  entry?: TimeEntryListItem;
  /** Whose timesheet a new entry lands on. Omitted, it's the caller's own. */
  forMembershipId?: string;
  /** Entries already on screen, so a clash is flagged as times are picked. */
  existingEntries?: TimeEntryListItem[];
  onClose: () => void;
};

export function TimeEntryFormModal({
  organisationId,
  zone,
  entry,
  forMembershipId,
  existingEntries,
  onClose,
}: TimeEntryFormModalProps) {
  return (
    <Modal title={entry ? "Edit time entry" : "Add time"} onClose={onClose}>
      {entry ? (
        <TimeEntryForm
          organisationId={organisationId}
          zone={zone}
          mode="edit"
          entry={entry}
          existingEntries={existingEntries}
          onSaved={onClose}
        />
      ) : (
        <TimeEntryForm
          organisationId={organisationId}
          zone={zone}
          mode="create"
          forMembershipId={forMembershipId}
          existingEntries={existingEntries}
          onSaved={onClose}
        />
      )}
    </Modal>
  );
}
