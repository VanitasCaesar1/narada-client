import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NewChat } from "../src/NewChat";

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify(body), { status })));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function fill(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("NewChat", () => {
  it("cannot start before somebody is named", () => {
    render(<NewChat session="session1" onClose={vi.fn()} />);
    expect((screen.getByRole("button", { name: "Start chat" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("asks the host for a chat with the names, and closes", async () => {
    const fetchMock = stubFetch(200, { roomId: "room1" });
    const onClose = vi.fn();
    render(<NewChat session="session1" onClose={onClose} />);
    fill("Who? Names, separated by commas", " Bo , Cy,, ");
    fill("Group name (optional)", " Team ");
    fireEvent.click(screen.getByRole("button", { name: "Start chat" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/rooms");
    expect((init.headers as Record<string, string>)["authorization"]).toBe("Demo session1");
    expect(JSON.parse(init.body as string)).toEqual({ members: ["Bo", "Cy"], name: "Team" });
  });

  it("sends no name for a direct chat", async () => {
    const fetchMock = stubFetch(200, { roomId: "room1" });
    const onClose = vi.fn();
    render(<NewChat session="session1" onClose={onClose} />);
    fill("Who? Names, separated by commas", "Bo");
    fireEvent.click(screen.getByRole("button", { name: "Start chat" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({ members: ["Bo"] });
  });

  it("shows the host's reason and stays open when the chat is refused", async () => {
    stubFetch(400, { error: "name at least one other user" });
    const onClose = vi.fn();
    render(<NewChat session="session1" onClose={onClose} />);
    fill("Who? Names, separated by commas", "Ada");
    fireEvent.click(screen.getByRole("button", { name: "Start chat" }));
    expect((await screen.findByRole("alert")).textContent).toBe("name at least one other user");
    expect(onClose).not.toHaveBeenCalled();
    // The user can try again.
    expect((screen.getByRole("button", { name: "Start chat" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
