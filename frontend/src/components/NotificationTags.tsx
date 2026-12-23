import clsx from "clsx";
import { notificationTags } from "@/lib/notificationText";
import type { AlertKind } from "@/types/notifications";

type NotificationTagsProps = { counts: Record<AlertKind, number> };

/** "3 Worked less · 1 Worked more · 2 Too much non-work time" as coloured tags, like the email. */
export function NotificationTags({ counts }: NotificationTagsProps) {
  return (
    <span className="flex flex-wrap gap-1.5">
      {notificationTags(counts).map((tag) => (
        <span
          key={tag.alert}
          className={clsx(
            "rounded-full px-2 py-0.5 text-xs font-bold text-primary-dark",
            tag.alert === "under_hours" && "bg-punch-tint",
            tag.alert === "over_hours" && "bg-sun-tint",
            tag.alert === "non_work" && "bg-volt-tint",
          )}
        >
          {tag.text}
        </span>
      ))}
    </span>
  );
}
