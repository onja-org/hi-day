import { useCallback, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import { verifyInvitationTwoFactor } from "@/lib/verifyInvitationTwoFactor";
import type {
  AcceptInvitationInput,
  AcceptInvitationResult,
} from "@/types/invitation";
import type { TwoFactorLoginInput } from "@/types/twoFactor";
import { PasswordField } from "@/components/ui/form/PasswordField";
import { RobotCheckScreen } from "./RobotCheckScreen";
import { Spinner } from "./Spinner";
import { TwoFactorLoginStep } from "./TwoFactorLoginStep";

type JoinExistingAccountViewProps = {
  token: string;
  email: string;
  organisationName: string;
  result: AcceptInvitationResult | undefined;
  isPending: boolean;
  onJoin: (input: AcceptInvitationInput) => void;
  /** Clears the last result, back to an empty password step. */
  onReset: () => void;
};

// The password is what lets someone who can't log in join — a former
// member being re-invited, whom login refuses while they're deactivated.
// Someone already logged in as this email can leave it blank. With
// two-step login on, the password is followed by the code, as on login.
export function JoinExistingAccountView({
  token,
  email,
  organisationName,
  result,
  isPending,
  onJoin,
  onReset,
}: JoinExistingAccountViewProps) {
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  // Set when the code step sends the person back here: why, and whether
  // too many wrong codes now call for the captcha first.
  const [restartNotice, setRestartNotice] = useState<string | null>(null);
  const [restartNeedsCaptcha, setRestartNeedsCaptcha] = useState(false);
  const captchaRequired =
    restartNeedsCaptcha || Boolean(result && !result.ok && result.captchaRequired);
  const twoFactorRequired = Boolean(result?.ok && result.twoFactorRequired);

  const handleRestart = useCallback(
    (notice: string | null, needsCaptcha: boolean) => {
      onReset();
      setRestartNotice(notice);
      setRestartNeedsCaptcha(needsCaptcha);
    },
    [onReset],
  );

  const verifyCode = useCallback(
    (input: TwoFactorLoginInput) => verifyInvitationTwoFactor(token, input),
    [token],
  );

  if (twoFactorRequired) {
    return (
      <TwoFactorLoginStep
        next="/dashboard"
        onRestart={handleRestart}
        verify={verifyCode}
        submitLabel={`Join ${organisationName}`}
        backLabel="Back to password"
        className="max-w-sm"
      />
    );
  }

  if (captchaRequired && !captchaToken) {
    return (
      <RobotCheckScreen
        onVerified={(solved) => {
          onReset();
          setRestartNeedsCaptcha(false);
          setCaptchaToken(solved);
        }}
      />
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRestartNotice(null);
    const currentPassword = String(
      new FormData(event.currentTarget).get("currentPassword") ?? "",
    );
    onJoin({
      ...(currentPassword ? { currentPassword } : {}),
      ...(captchaToken ? { captchaToken } : {}),
    });
    // A solved captcha is good for one try, as on login.
    setCaptchaToken(null);
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="flex w-full max-w-sm flex-col gap-6"
    >
      <p className="text-slate-900">
        You already have an account for {email}. Enter its password to join{" "}
        {organisationName}.
      </p>

      {restartNotice && (
        <p role="status" className="rounded-md border border-input-border bg-cream px-4 py-3 text-sm text-slate-900">
          {restartNotice}
        </p>
      )}

      <PasswordField
        label="Password"
        hint="Already logged in as this email? Leave it blank."
        name="currentPassword"
        autoComplete="current-password"
        disabled={result?.ok}
      />

      {/* The error itself is toasted, like every other mutation's. */}
      {result && !result.ok && result.accountExists && (
        <Link href="/login" className="text-primary underline">
          Or log in, then return to this link to finish joining.
        </Link>
      )}

      <button
        type="submit"
        disabled={isPending || result?.ok}
        className="flex cursor-pointer items-center justify-center gap-2 rounded-brand-sm bg-primary px-4 h-11 text-white transition-colors duration-150 hover:bg-primary/90 disabled:cursor-not-allowed disabled:bg-primary/50 border-2 border-ink font-bold"
      >
        {isPending && <Spinner />}
        {isPending ? "Joining…" : `Join ${organisationName}`}
      </button>
    </form>
  );
}
