import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test, type Page } from "@playwright/test";
import { authorize, connectPage } from "../packages/relay/test/helpers";
import { APP, DEMO, RELAY, devPassphrase } from "./env";

/** Connects the demo to the relay the way a user does: dialog, relay address, passphrase popup. */
async function connectThroughDialog(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Connect AI" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill(new URL(RELAY).host);
  await dialog.getByRole("button", { name: "Continue" }).click();

  const popupOpened = page.waitForEvent("popup");
  await dialog.getByRole("button", { name: "Connect this browser" }).click();
  const popup = await popupOpened;
  // The popup learns the page's origin from the browser, through the postMessage handshake.
  await expect(popup.locator("#origin")).toHaveText(DEMO);
  await popup.getByLabel("Owner passphrase").fill(devPassphrase());
  await popup.getByRole("button", { name: "Connect", exact: true }).click();

  await expect(dialog.getByText("Connected to your relay")).toBeVisible();
  await expect(dialog.getByText(`${RELAY}/s/${APP}/mcp`)).toBeVisible();
  return dialog;
}

async function mcpClient() {
  const token = await authorize(RELAY, APP, devPassphrase());
  const client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${RELAY}/s/${APP}/mcp`), { authProvider: { token: async () => token } }));
  return client;
}

test("an AI client edits the app through the connect dialog's connection, and again after a reload", async ({ page }) => {
  const dialog = await connectThroughDialog(page);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("button", { name: "AI connected" })).toBeVisible();

  const client = await mcpClient();
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toEqual(
    expect.arrayContaining(["list_characters", "get_character", "update_character", "undo_last_change", "level_up"]),
  );

  const levelled = await client.callTool({ name: "level_up", arguments: { id: "ayla" } });
  expect(levelled.isError).toBeFalsy();
  await expect(page.getByRole("heading", { name: "Ayla, level 4 fighter" })).toBeVisible();

  // A reload reconnects on its own: the token stays in the browser, no dialog needed.
  await page.reload();
  await expect(page.getByRole("button", { name: "AI connected" })).toBeVisible();
  const read = (await client.callTool({ name: "get_character", arguments: { id: "ayla" } })).structuredContent as { version: string; item: { level: number } };
  expect(read.item.level).toBe(4);

  const notes = await client.callTool({
    name: "update_character",
    arguments: { id: "ayla", version: read.version, patch: [{ op: "replace", path: "/notes", value: "Leveled up by an AI." }] },
  });
  expect(notes.isError).toBeFalsy();
  await expect(page.getByText("Leveled up by an AI.")).toBeVisible();

  await client.callTool({ name: "undo_last_change", arguments: {} });
  await expect(page.getByText("Leveled up by an AI.")).toHaveCount(0);
  await client.close();
});

test("a wrong passphrase is refused in the popup", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Connect AI" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill(new URL(RELAY).host);
  await dialog.getByRole("button", { name: "Continue" }).click();
  const popupOpened = page.waitForEvent("popup");
  await dialog.getByRole("button", { name: "Connect this browser" }).click();
  const popup = await popupOpened;
  await expect(popup.locator("#origin")).toHaveText(DEMO);
  await popup.getByLabel("Owner passphrase").fill("not-the-passphrase");
  await popup.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(popup.getByText("That passphrase isn't right.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Connect this browser" })).toBeVisible();
});

test("forgetting the browser disconnects it, and the relay no longer accepts its token", async ({ page }) => {
  const dialog = await connectThroughDialog(page);
  const token = await page.evaluate((key) => localStorage.getItem(key), `tabwire:token:${APP}@${RELAY}`);
  expect(token).toBeTruthy();

  page.once("dialog", (confirmation) => confirmation.accept());
  await dialog.getByRole("button", { name: "Forget this browser" }).click();
  await expect(dialog.getByRole("button", { name: "Connect this browser" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Connect AI" })).toBeVisible();

  // The same token, from the same origin, is now refused by the relay itself.
  const replay = connectPage(RELAY, APP, token!, { origin: DEMO });
  expect(await replay.welcome).toMatchObject({ ok: false, reason: "bad-token" });
});

test("the app can refuse an AI's changes, through beforeAgentCall", async ({ page }) => {
  const dialog = await connectThroughDialog(page);
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Let the AI make changes").uncheck();

  const client = await mcpClient();
  const refused = await client.callTool({ name: "level_up", arguments: { id: "ayla" } });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused.content)).toContain("The app didn't run this call: The user has paused AI changes");
  await expect(page.getByRole("status")).toHaveText("Integration test is making changes…");
  await expect(page.getByRole("heading", { name: "Ayla, level 3 fighter" })).toBeVisible();

  // Reads still go through.
  expect((await client.callTool({ name: "get_character", arguments: { id: "ayla" } })).isError).toBeFalsy();
  await client.close();
});

test("one tab at a time: another tab waits, and takes over only when asked", async ({ context }) => {
  const first = await context.newPage();
  const dialog = await connectThroughDialog(first);
  await dialog.getByRole("button", { name: "Close" }).click();

  // The same app in a second tab doesn't take the connection.
  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByRole("button", { name: "AI in another tab" })).toBeVisible();

  const client = await mcpClient();
  await client.callTool({ name: "level_up", arguments: { id: "bren" } });
  await expect(first.getByRole("heading", { name: "Bren, level 3 wizard" })).toBeVisible();
  await expect(second.getByRole("heading", { name: "Bren, level 2 wizard" })).toBeVisible();

  // "Use here" moves it; the first tab stays disconnected until asked back.
  await second.getByRole("button", { name: "AI in another tab" }).click();
  await second.getByRole("dialog").getByRole("button", { name: "Use here" }).click();
  await expect(second.getByRole("button", { name: "AI connected" })).toBeVisible();
  await expect(first.getByRole("button", { name: "AI in another tab" })).toBeVisible();

  await client.callTool({ name: "level_up", arguments: { id: "bren" } });
  await expect(second.getByRole("heading", { name: "Bren, level 3 wizard" })).toBeVisible();
  await expect(first.getByRole("heading", { name: "Bren, level 3 wizard" })).toBeVisible(); // unchanged: the call went to the second tab

  await first.getByRole("button", { name: "AI in another tab" }).click();
  await first.getByRole("dialog").getByRole("button", { name: "Use here" }).click();
  await expect(first.getByRole("button", { name: "AI connected" })).toBeVisible();
  await expect(second.getByRole("button", { name: "AI in another tab" })).toBeVisible();
  await client.close();
});

