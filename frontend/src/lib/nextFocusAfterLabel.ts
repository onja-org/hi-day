import type { WorkUsageItem } from "@/types/workClassification";

/** `?show=unlabelled`: opens Work time classification with only the apps
 * and websites still without a label — what Smart notifications links to. */
export const UNLABELLED_QUERY = { key: "show", value: "unlabelled" } as const;

/**
 * Which item to move to after `labelled` drops out of the filtered list:
 * the one below it, which slides into its place — or the one above when it
 * was last. `null` when it was the only one.
 */
export function nextFocusAfterLabel(shown: WorkUsageItem[], labelled: WorkUsageItem): WorkUsageItem | null {
  const index = shown.findIndex((item) => item.kind === labelled.kind && item.name === labelled.name);
  if (index === -1) return null;
  return shown[index + 1] ?? shown[index - 1] ?? null;
}
