import { matchesSearch } from "./matchesSearch";

type AlertMember = { id: string; name: string | null; email: string };

/**
 * The rows of Smart notifications' "Leave these people out" table: those
 * matching the search, and only the people left out when asked.
 */
export function filterAlertMembers<M extends AlertMember>(
  members: M[],
  excludedMembershipIds: readonly string[],
  filter: { search: string; onlyLeftOut: boolean },
): M[] {
  return members.filter(
    (member) =>
      matchesSearch([member.name, member.email], filter.search) &&
      (!filter.onlyLeftOut || excludedMembershipIds.includes(member.id)),
  );
}
