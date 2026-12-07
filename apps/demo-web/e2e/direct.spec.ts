import { backToChats, composer, expect, inboxRow, message, openActions, openChat, send, startChat, test, words } from "./support";

// Goal 9, on the web: two demo users, a direct chat, text, an image, edit, delete, reactions, typing,
// read state and presence.
test.describe("a direct chat", () => {
  test("lists the other person as the title, delivers text both ways, and clears the unread count when it is read", async ({ people }) => {
    const ada = await people.signIn("ada");
    const bob = await people.signIn("bob");

    await startChat(ada, [bob.name]);
    // The title is the other person; the user's own name is left out.
    await expect(inboxRow(ada, bob.name)).toBeVisible();
    await expect(inboxRow(bob, ada.name)).toBeVisible();
    await expect(inboxRow(ada, ada.name)).toHaveCount(0);

    await openChat(ada, bob.name);
    const hello = words("hello");
    await send(ada, hello);
    await expect(message(ada, hello)).toBeVisible();
    // Sent, not pending.
    await expect(message(ada, hello).getByText("Sending…")).toHaveCount(0);

    // Bob sees it in his inbox as one unread message, before he opens the chat.
    await expect(inboxRow(bob, ada.name)).toHaveAccessibleName(new RegExp(`${hello}.*1 unread|1 unread.*${hello}`, "s"));
    await openChat(bob, ada.name);
    await expect(message(bob, hello)).toBeVisible();

    const reply = words("reply");
    await send(bob, reply);
    await expect(message(ada, reply)).toBeVisible();

    // Reading the chat clears the count (the read marker went to the server).
    await backToChats(bob);
    await expect(inboxRow(bob, ada.name)).not.toHaveAccessibleName(/unread/);
    await expect(inboxRow(bob, ada.name)).toContainText(reply);
  });

  test("shows who is typing and who is online", async ({ people }) => {
    const ada = await people.signIn("ada");
    const bob = await people.signIn("bob");
    await startChat(ada, [bob.name]);
    await openChat(ada, bob.name);
    await openChat(bob, ada.name);

    // Presence, from the usePresence hook, in the demo's own room header.
    await expect(ada.page.getByRole("status", { name: "Presence" })).toHaveText(`${bob.name} is online`, { timeout: 45_000 });
    await expect(bob.page.getByRole("status", { name: "Presence" })).toHaveText(`${ada.name} is online`, { timeout: 45_000 });

    // Typing: key presses, no Enter.
    await composer(ada).pressSequentially("typing now", { delay: 50 });
    await expect(bob.page.getByText(`${ada.name} is typing`)).toBeVisible({ timeout: 30_000 });
    await composer(ada).fill("");
    await expect(bob.page.getByText(`${ada.name} is typing`)).toHaveCount(0, { timeout: 30_000 });
  });

  test("reacts, edits and deletes", async ({ people }) => {
    const ada = await people.signIn("ada");
    const bob = await people.signIn("bob");
    await startChat(ada, [bob.name]);
    await openChat(ada, bob.name);
    await openChat(bob, ada.name);

    const first = words("first");
    await send(ada, first);
    await expect(message(bob, first)).toBeVisible();

    // Bob reacts; Ada sees the reaction with its count.
    const sheet = await openActions(bob, message(bob, first));
    await sheet.getByRole("button", { name: "React with 👍" }).click();
    await expect(message(bob, first).getByRole("button", { name: /👍/ })).toHaveAccessibleName(/1/);
    await expect(message(ada, first).getByRole("button", { name: /👍/ })).toContainText("1");

    // Ada edits her message; both see the new text, and "Edited".
    const second = words("second");
    const editing = await openActions(ada, message(ada, first));
    await editing.getByRole("button", { name: "Edit" }).click();
    await editing.getByLabel("Edit message").fill(second);
    await editing.getByRole("button", { name: "Save" }).click();
    await expect(message(ada, second)).toBeVisible();
    await expect(message(ada, second).getByText("Edited")).toBeVisible();
    await expect(message(bob, second)).toBeVisible();
    await expect(message(bob, second).getByText("Edited")).toBeVisible();
    // The reaction is still on it.
    await expect(message(bob, second).getByRole("button", { name: /👍/ })).toBeVisible();

    // Bob cannot edit or delete Ada's message.
    const bobsSheet = await openActions(bob, message(bob, second));
    await expect(bobsSheet.getByRole("button", { name: "Edit" })).toHaveCount(0);
    await expect(bobsSheet.getByRole("button", { name: "Delete" })).toHaveCount(0);
    await bob.page.keyboard.press("Escape");
    await expect(bobsSheet).toBeHidden();

    // Ada deletes it; both see that it is gone and not what it said.
    const deleting = await openActions(ada, message(ada, second));
    await deleting.getByRole("button", { name: "Delete" }).click();
    await expect(ada.page.getByText("Message deleted")).toBeVisible();
    await expect(bob.page.getByText("Message deleted")).toBeVisible();
    await expect(ada.page.getByText(second)).toHaveCount(0);
    await expect(bob.page.getByText(second)).toHaveCount(0);
  });

  test("sends an image and shows it to the other person", async ({ people }) => {
    const ada = await people.signIn("ada");
    const bob = await people.signIn("bob");
    await startChat(ada, [bob.name]);
    await openChat(ada, bob.name);
    await openChat(bob, ada.name);

    const chooser = ada.page.waitForEvent("filechooser");
    await ada.page.getByRole("button", { name: "Attach" }).click();
    await (await chooser).setFiles({ name: "pixel.png", mimeType: "image/png", buffer: PIXEL });
    await expect(ada.page.getByRole("list", { name: "Files to send" })).toContainText("pixel.png");

    const caption = words("picture");
    await send(ada, caption);
    // Ada's own copy first (it shows from the local file), then Bob's, from the server.
    await expect(message(ada, caption).getByRole("button", { name: "Open pixel.png" })).toBeVisible();
    await expect(message(ada, caption).getByText("Sending…")).toHaveCount(0, { timeout: 60_000 });
    const tile = message(bob, caption).getByRole("button", { name: /^Open / });
    await expect(tile).toBeVisible({ timeout: 60_000 });
    await expect(tile.locator("img")).toBeVisible({ timeout: 60_000 });

    // The viewer opens on the picture and Escape closes it.
    await tile.click();
    const viewer = bob.page.getByRole("dialog", { name: /pixel\.png|Attachment/ });
    await expect(viewer.locator("img")).toBeVisible();
    await bob.page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();
  });
});

// A 1 x 1 PNG.
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
