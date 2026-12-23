import { BellSimple, CheckCircle } from "@phosphor-icons/react";

/** "You are up to date!" — the bell with nothing in it. */
export function NotificationsEmpty() {
  return (
    <div className="flex flex-col items-center gap-2 py-8 text-center">
      <span className="relative" aria-hidden="true">
        <BellSimple size={44} weight="fill" className="text-primary" />
        <CheckCircle size={20} weight="fill" className="absolute -top-1 -right-2 rounded-full bg-white text-mint" />
      </span>
      <p className="text-sm text-slate-900">You are up to date!</p>
    </div>
  );
}
