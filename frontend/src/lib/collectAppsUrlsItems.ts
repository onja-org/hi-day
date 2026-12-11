import { projectNameOrUntracked } from "@/lib/projectNameOrUntracked";
import type { AppsUrlsItem, AppsUrlsReportItem } from "@/types/appsUrlsReport";
import type { Project } from "@/types/project";

/** The backend report's rows as the page's items, each naming its project. */
export function collectAppsUrlsItems(
  reportItems: AppsUrlsReportItem[],
  projects: Pick<Project, "id" | "name">[],
): AppsUrlsItem[] {
  return reportItems.map((item) => ({
    dateKey: item.dateKey,
    projectId: item.projectId,
    projectName: projectNameOrUntracked(projects, item.projectId),
    label: item.label,
    kind: item.kind,
    seconds: item.seconds,
    memberId: item.membershipId,
    memberName: item.memberName,
  }));
}
