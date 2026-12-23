import type { Metadata } from "next";
import { AuthLogo } from "@/components/AuthLogo";
import { UnsubscribeAlertEmail } from "@/components/UnsubscribeAlertEmail";

export const metadata: Metadata = {
  title: "Stop smart alert email",
};

type UnsubscribeAlertsPageProps = {
  searchParams: Promise<{ token?: string }>;
};

/** Where "Stop these alerts" in the morning alert email lands — no sign-in
 * needed, the link's token is the proof. */
export default async function UnsubscribeAlertsPage({ searchParams }: UnsubscribeAlertsPageProps) {
  const { token } = await searchParams;

  return (
    <main className="container flex flex-col gap-8 py-8">
      <AuthLogo />
      <h1 className="animate-fade-in-up text-2xl font-semibold text-primary-dark">Stop smart alert email</h1>
      <div className="animate-fade-in-up-delay">
        {token ? (
          <UnsubscribeAlertEmail token={token} />
        ) : (
          <p className="text-slate-900">
            This link is missing its code. Use the link from the email again, or manage your alert email from your
            account page.
          </p>
        )}
      </div>
    </main>
  );
}
