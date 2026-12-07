import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE, parseApiErrorMessage } from "./parseApiError";
import type {
  CutWhileAwayAnswer,
  TimeEntryActionResult,
} from "@/types/timeEntry";

/** Keep starts the web timer again from where it stopped; Discard from
 * `returnedAt`, when the page came back. */
export async function answerCutWhileAway(
  organisationId: string,
  entryId: string,
  answer: CutWhileAwayAnswer,
  returnedAt: string,
): Promise<TimeEntryActionResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_URL}/organisations/${organisationId}/time-entries/${entryId}/away-answer`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          answer === "discard" ? { answer, returnedAt } : { answer },
        ),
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
