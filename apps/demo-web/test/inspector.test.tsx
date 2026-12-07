import { render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Inspection } from "@narada/core";
import { Inspector } from "../src/Inspector";
import { fakeClient } from "./fake";

const INSPECTION: Inspection = {
  connection: { state: "online" },
  rooms: [{ roomId: "12345678-1234-1234-1234-123456789012", cursor: 3, highWater: 4, rangeStart: 1, rangeEnd: 4 }],
  outbox: [{ opId: "op1", roomId: "room1", kind: "send", status: "queued", attempts: 2, lastError: { code: "network_error", action: "retry" } }],
  storage: { persisted: true },
};

function setup(read: () => Promise<Inspection>) {
  const fake = fakeClient();
  fake.api.inspect.mockImplementation(read);
  render(<Inspector onClose={vi.fn()} />, { wrapper: fake.wrapper });
  return fake;
}

describe("Inspector", () => {
  it("shows the connection, the cached rooms and the outbox", async () => {
    setup(() => Promise.resolve(INSPECTION));
    await waitFor(() => expect(document.querySelector('[data-connection="online"]')).not.toBeNull());
    const rooms = screen.getByRole("table", { name: "Rooms" });
    expect(within(rooms).getByText("12345678")).toBeTruthy();
    expect(within(rooms).getByText("1–4")).toBeTruthy();
    const outbox = screen.getByRole("table", { name: "Outbox" });
    expect(within(outbox).getByText("send")).toBeTruthy();
    expect(within(outbox).getByText("queued")).toBeTruthy();
    expect(within(outbox).getByText("network_error (retry)")).toBeTruthy();
    expect(screen.getByText("Persistent.")).toBeTruthy();
  });

  it("says so when the outbox is empty", async () => {
    setup(() => Promise.resolve({ ...INSPECTION, outbox: [] }));
    expect(await screen.findByText("Outbox is empty.")).toBeTruthy();
  });

  it("shows why it cannot read (a client that has not started)", async () => {
    setup(() => Promise.reject(new Error("inspect() needs a started client")));
    expect((await screen.findByRole("alert")).textContent).toBe("inspect() needs a started client");
  });
});
