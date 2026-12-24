import { API_URL } from "./apiUrl";
import { GENERIC_ERROR_MESSAGE } from "./parseApiError";
import type { TwoFactorLoginInput, TwoFactorLoginResult } from "@/types/twoFactor";

/**
 * The code step of accepting an invitation with an account's password when
 * two-step login is on. The browser already holds the challenge cookie the
 * password step set; the invitation is accepted only once the code is right.
 */
export async function verifyInvitationTwoFactor(
  token: string,
  { code, rememberBrowser }: TwoFactorLoginInput,
): Promise<TwoFactorLoginResult> {
  let response: Response;
  try {
    response = await fetch(
      `${API_URL}/invitations/${encodeURIComponent(token)}/accept/two-factor`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, rememberBrowser }),
      },
    );
  } catch {
    return { ok: false, message: GENERIC_ERROR_MESSAGE };
  }

  const data = (await response.json().catch(() => null)) as {
    message?: string[] | string;
    captchaRequired?: boolean;
    restart?: boolean;
  } | null;
  const message = Array.isArray(data?.message) ? data.message[0] : data?.message;

  if (response.ok) {
    return { ok: true, message: message ?? "You have joined." };
  }

  return {
    ok: false,
    message: message ?? GENERIC_ERROR_MESSAGE,
    captchaRequired: data?.captchaRequired === true,
    restart: data?.restart === true,
  };
}
