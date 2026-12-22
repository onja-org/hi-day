import type { SmartAlertSettings } from "@/types/smartAlerts";

const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;

/**
 * Why these settings can't be saved yet, or null when they can. Mirrors
 * the backend's checks so the admin hears it before pressing Save.
 */
export function smartAlertsProblem(settings: SmartAlertSettings): string | null {
  const hours = [
    { name: "Worked less than expected", alert: settings.underHours },
    { name: "Worked more than expected", alert: settings.overHours },
  ];
  for (const { name, alert } of hours) {
    if (!Number.isInteger(alert.toleranceMinutes) || alert.toleranceMinutes < 1) {
      return `${name}: set how far off is OK.`;
    }
    if (alert.toleranceMinutes > MINUTES_PER_WEEK) {
      return `${name}: the limit can't be more than a week.`;
    }
  }

  const { nonWork } = settings;
  if (nonWork.mode === "minutes" && !(nonWork.minutes >= 1 && nonWork.minutes <= MINUTES_PER_DAY)) {
    return "Too much non-work time: minutes must be between 1 and 1440.";
  }
  if (nonWork.mode === "percent" && !(nonWork.percent >= 1 && nonWork.percent <= 100)) {
    return "Too much non-work time: the share must be between 1% and 100%.";
  }

  const scoped = [
    { name: "Worked less than expected", teamIds: settings.underHours.teamIds },
    { name: "Worked more than expected", teamIds: settings.overHours.teamIds },
    { name: "Too much non-work time", teamIds: nonWork.teamIds },
  ];
  for (const { name, teamIds } of scoped) {
    if (teamIds !== null && teamIds.length === 0) {
      return `${name}: pick at least one team, or choose everyone.`;
    }
  }
  return null;
}
