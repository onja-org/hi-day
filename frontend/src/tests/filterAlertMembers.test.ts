import { describe, expect, it } from "vitest";
import { filterAlertMembers } from "@/lib/filterAlertMembers";

const MEMBERS = [
  { id: "m1", name: "User 1", email: "user1@example.com" },
  { id: "m2", name: null, email: "contractor@example.com" },
  { id: "m3", name: "User 3", email: "user3@example.com" },
];

describe("filterAlertMembers", () => {
  it("shows everyone with no search and no filter", () => {
    expect(filterAlertMembers(MEMBERS, [], { search: "", onlyLeftOut: false })).toEqual(MEMBERS);
  });

  it("matches the search against name or email", () => {
    expect(
      filterAlertMembers(MEMBERS, [], { search: "contractor", onlyLeftOut: false }).map((member) => member.id),
    ).toEqual(["m2"]);
  });

  it("shows only the people left out when asked", () => {
    expect(
      filterAlertMembers(MEMBERS, ["m2", "m3"], { search: "", onlyLeftOut: true }).map((member) => member.id),
    ).toEqual(["m2", "m3"]);
  });

  it("applies the search and the filter together", () => {
    expect(
      filterAlertMembers(MEMBERS, ["m2", "m3"], { search: "user", onlyLeftOut: true }).map((member) => member.id),
    ).toEqual(["m3"]);
  });
});
