import type { Metadata } from "next";
import { AccountEditForm } from "@/components/AccountEditForm";
import { AlertEmailSection } from "@/components/AlertEmailSection";
import { SignOutEverywhereButton } from "@/components/SignOutEverywhereButton";
import { SummaryEmailsSection } from "@/components/SummaryEmailsSection";
import { TwoFactorSection } from "@/components/TwoFactorSection";

export const metadata: Metadata = {
  title: "Account",
};

export default function AccountEditPage() {
  return (
    <main className="container flex flex-col gap-8 py-8">
      <h1 className="animate-fade-in-up text-2xl font-semibold text-primary-dark">
        Your account
      </h1>

      <div className="animate-fade-in-up-delay flex flex-col gap-8">
        <AccountEditForm />
        <TwoFactorSection />
        <SummaryEmailsSection />
        <AlertEmailSection />
        <SignOutEverywhereButton />
      </div>
    </main>
  );
}
