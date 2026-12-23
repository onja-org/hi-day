/** How recently an app or website must first have been seen to count as new. */
export const NEW_WORK_ITEM_DAYS = 7;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Whether an app or website was first recorded in the organisation within
 * the last week — new to everyone, so likely nobody has labelled it yet.
 */
export function isNewWorkItem(firstSeenAt: string | null, now: Date): boolean {
  if (firstSeenAt === null) return false;
  const firstSeen = new Date(firstSeenAt).getTime();
  if (Number.isNaN(firstSeen)) return false;
  return now.getTime() - firstSeen < NEW_WORK_ITEM_DAYS * MS_PER_DAY;
}
