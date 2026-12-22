import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type {
  CutWhileAwayAnswer,
  TimeEntryActionResult,
} from "@/types/timeEntry";

/** Keep starts the web timer again from where it stopped; Discard starts a
 * new one from now. */
export async function answerCutWhileAway(
  organisationId: string,
  entryId: string,
  answer: CutWhileAwayAnswer,
): Promise<TimeEntryActionResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_URL}/organisations/${organisationId}/time-entries/${entryId}/away-answer`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer }),
      },
    );
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  if (response.ok) {
    const body = await response.json();
    return { ok: true, ...body };
  }
  return { ok: false, message: await parseApiErrorMessage(response) };
}
