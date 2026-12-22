import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DevicePlatform } from "@/types/device";

const getDevicePairing = vi.fn();
vi.mock("@/lib/getDevicePairing", () => ({
  getDevicePairing: (...args: unknown[]) => getDevicePairing(...args) as unknown,
}));

const approveDevicePairing = vi.fn();
vi.mock("@/lib/approveDevicePairing", () => ({
  approveDevicePairing: (...args: unknown[]) =>
    approveDevicePairing(...args) as unknown,
}));

const { DevicePairingApproval } = await import(
  "@/components/DevicePairingApproval"
);

function pairingFrom(platform: DevicePlatform) {
  getDevicePairing.mockResolvedValue({
    ok: true,
    summary: {
      platform,
      hostname: null,
      requestedAt: "2026-12-02T08:00:00.000Z",
      organisations: [{ id: "org-1", name: "Acme" }],
    },
  });
}

async function approve() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DevicePairingApproval code="ABC123" />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Log in" }));
  await screen.findByText(/You're logged in/);
}

beforeEach(() => {
  getDevicePairing.mockReset();
  approveDevicePairing.mockReset();
  approveDevicePairing.mockResolvedValue({ ok: true });
});

describe("after approving", () => {
  it("sends a phone back to the app, with nothing else to click", async () => {
    pairingFrom("ios");

    await approve();

    expect(
      screen.getByText("You're logged in. Taking you back to the hiday app…"),
    ).toBeTruthy();
    expect(screen.queryByText("Open the web app")).toBeNull();
  });

  it("still offers a computer the desktop app and the web app", async () => {
    pairingFrom("windows");

    await approve();

    expect(screen.getByText(/go back to the desktop app/)).toBeTruthy();
    expect(screen.getByText("Open the web app")).toBeTruthy();
  });
});
