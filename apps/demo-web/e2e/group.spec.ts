import { backToChats, expect, inboxRow, message, openChat, send, startChat, test, uniqueName, words } from "./support";

test.describe("a group", () => {
  test("is named, shows the sender on each message, and counts who is online", async ({ people }) => {
    const ada = await people.signIn("ada");
    const bob = await people.signIn("bob");
    // Cy is a member who has not signed in.
    const cy = uniqueName("cy");
    const title = uniqueName("team");

    await startChat(ada, [bob.name, cy], title);
    await expect(inboxRow(ada, title)).toBeVisible();
    await expect(inboxRow(bob, title)).toBeVisible();

    await openChat(ada, title);
    await openChat(bob, title);
    const hello = words("hello");
    await send(ada, hello);
    await expect(message(bob, hello)).toBeVisible();
    // In a group the other people's messages carry the sender's name.
    await expect(message(bob, hello)).toContainText(ada.name);

    const reply = words("reply");
    await send(bob, reply);
    await expect(message(ada, reply)).toContainText(bob.name);

    // Bob is online, Cy is not.
    await expect(ada.page.getByRole("status", { name: "Presence" })).toHaveText("1 of 2 online", { timeout: 45_000 });
    await backToChats(ada);
    await expect(inboxRow(ada, title)).toContainText(reply);
  });

  test("without a name is titled by the other members, not the user", async ({ people }) => {
    const ada = await people.signIn("ada");
    const bob = await people.signIn("bob");
    const cy = uniqueName("cy");

    await startChat(ada, [bob.name, cy]);
    // The other members, in whatever order the server lists them.
    await expect(inboxRow(ada, new RegExp(`(${bob.name}, ${cy}|${cy}, ${bob.name})`))).toBeVisible();
    await expect(inboxRow(ada, ada.name)).toHaveCount(0);
    await expect(inboxRow(bob, new RegExp(`(${ada.name}, ${cy}|${cy}, ${ada.name})`))).toBeVisible();
    await expect(inboxRow(bob, bob.name)).toHaveCount(0);
  });
});
