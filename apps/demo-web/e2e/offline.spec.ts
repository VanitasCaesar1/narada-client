import { expect, message, openChat, send, startChat, test, words } from "./support";

test.describe("going offline", () => {
  test("keeps a message sent offline as pending, and sends it once when the network is back", async ({ people }) => {
    const ada = await people.signIn("ada");
    const bob = await people.signIn("bob");
    await startChat(ada, [bob.name]);
    await openChat(ada, bob.name);
    await openChat(bob, ada.name);

    // A message sent while online, so the room has a history to keep.
    const before = words("before");
    await send(ada, before);
    await expect(message(bob, before)).toBeVisible();

    await ada.context.setOffline(true);
    const offline = words("offline");
    await send(ada, offline);
    // It shows at once, as pending, and waits in the outbox (the inspector lists it).
    await expect(message(ada, offline)).toBeVisible();
    await expect(message(ada, offline).getByText("Sending…")).toBeVisible();
    await expect(ada.page.getByRole("table", { name: "Outbox" })).toContainText("send");
    await ada.page.waitForTimeout(1500);
    await expect(message(bob, offline)).toHaveCount(0);

    await ada.context.setOffline(false);
    // The outbox retries with backoff, so allow it some time.
    await expect(message(ada, offline).getByText("Sending…")).toHaveCount(0, { timeout: 60_000 });
    await expect(message(bob, offline)).toHaveCount(1, { timeout: 60_000 });
    await expect(ada.page.getByText("Outbox is empty.")).toBeVisible({ timeout: 30_000 });

    // Exactly once, on both sides, and still once a little later.
    await ada.page.waitForTimeout(2000);
    await expect(message(ada, offline)).toHaveCount(1);
    await expect(message(bob, offline)).toHaveCount(1);
    await expect(message(bob, before)).toHaveCount(1);
  });
});
