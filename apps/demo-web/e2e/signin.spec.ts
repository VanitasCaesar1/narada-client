import { expect, test } from "./support";

test.describe("signing in", () => {
  test("signs a user in by name, shows an empty inbox, and keeps the user signed in over a reload", async ({ people }) => {
    const ada = await people.signIn("ada");
    await expect(ada.page.getByRole("heading", { name: "Chats" })).toBeVisible();
    await expect(ada.page.getByText("No conversations yet.")).toBeVisible();

    await ada.page.reload();
    await expect(ada.page.getByText(/Signed in as/)).toContainText(ada.name);
    await expect(ada.page.getByRole("heading", { name: "Chats" })).toBeVisible();
  });

  test("signs out and stays signed out over a reload", async ({ people }) => {
    const ada = await people.signIn("ada");
    await ada.page.getByRole("button", { name: "Sign out" }).click();
    await expect(ada.page.getByLabel("Your name")).toBeVisible();

    await ada.page.reload();
    await expect(ada.page.getByLabel("Your name")).toBeVisible();
    await expect(ada.page.getByText(/Signed in as/)).toHaveCount(0);
  });

  test("tells the user when the host refuses a name", async ({ people }) => {
    const ada = await people.signIn("ada");
    await ada.page.getByRole("button", { name: "Sign out" }).click();
    await ada.page.getByLabel("Your name").fill("!!!");
    await ada.page.getByRole("button", { name: "Sign in" }).click();
    await expect(ada.page.getByRole("alert")).toContainText("letter or digit");
    await expect(ada.page.getByText(/Signed in as/)).toHaveCount(0);
  });
});
