import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { HTTP, TOKEN } from "./constants";

// A workspace's folder is local metadata: editing it rebuilds its own file view
// and gives new tasks the new root, while already-running tasks keep going.
let dirA: string;
let dirB: string;

test.beforeEach(async ({ page }) => {
  dirA = mkdtempSync(join(tmpdir(), "swb-e2e-wsa-"));
  dirB = mkdtempSync(join(tmpdir(), "swb-e2e-wsb-"));
  writeFileSync(join(dirA, "old.txt"), "old");
  writeFileSync(join(dirB, "new.txt"), "new");

  await page.addInitScript(
    ([http, token, cwd]) => {
      localStorage.setItem(
        "switchboard",
        JSON.stringify({
          state: {
            services: [{ id: "pw-svc", name: "PW Host", url: http, token }],
            workspaces: [
              { id: "pw-ws-edit", serviceId: "pw-svc", name: "proj", cwd },
            ],
            selectedWorkspaceId: "pw-ws-edit",
            editorState: {},
          },
          version: 0,
        }),
      );
      localStorage.setItem("switchboard-client-id", "pw-edit-client");
    },
    [HTTP, TOKEN, dirA],
  );
  await page.goto("/");
  await expect(page.locator(".dot--online")).toBeVisible({ timeout: 15000 });
});

test.afterEach(() => {
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
});

async function openWorkspaceMenu(page: Page, workspace: string) {
  const head = page.locator(".workspace__head").filter({ hasText: workspace });
  await head.hover();
  await head.getByTitle("Workspace actions").click();
}

test("editing a workspace changes its file view and new task root only", async ({
  page,
}) => {
  await expect(
    page.locator(".weditor__row--file", { hasText: "old.txt" }),
  ).toHaveCount(1);

  // Start a task before the edit; it must survive under the same workspace.
  await openWorkspaceMenu(page, "proj");
  await page.getByRole("menuitem", { name: "New task" }).click();
  let dialog = page.getByRole("dialog", { name: "New task" });
  await dialog
    .getByPlaceholder("claude, bash, python3 -m http.server, …")
    .fill("claude");
  await dialog.getByLabel("Title (optional)").fill("keep-me");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog).toBeHidden({ timeout: 15000 });
  const conv = page.locator(".conv", { hasText: "keep-me" });
  await expect(conv).toBeVisible({ timeout: 15000 });

  // Return to the workspace's file view, then edit it: rename and point at dirB.
  await page.locator(".workspace__head", { hasText: "proj" }).click();
  await expect(
    page.locator(".weditor__row--file", { hasText: "old.txt" }),
  ).toHaveCount(1);
  await openWorkspaceMenu(page, "proj");
  await page.getByRole("menuitem", { name: "Edit workspace" }).click();
  dialog = page.getByRole("dialog", { name: "Edit workspace" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByPlaceholder("my-project")).toHaveValue("proj");
  await expect(dialog.getByPlaceholder("/path/to/project")).toHaveValue(dirA);
  await dialog.getByPlaceholder("my-project").fill("renamed");
  await dialog.getByPlaceholder("/path/to/project").fill(dirB);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();

  // The open file view immediately lists the new folder; the persisted cwd follows.
  await expect(
    page.locator(".weditor__row--file", { hasText: "new.txt" }),
  ).toHaveCount(1);
  await expect(
    page.locator(".weditor__row--file", { hasText: "old.txt" }),
  ).toHaveCount(0);
  const persisted = await page.evaluate(
    () => JSON.parse(localStorage.getItem("switchboard") ?? "{}").state,
  );
  expect(persisted.workspaces[0]).toMatchObject({
    id: "pw-ws-edit",
    name: "renamed",
    cwd: dirB,
  });

  // The running task is still grouped under this workspace and its terminal works.
  await expect(
    page.locator(".workspace", { hasText: "renamed" }).locator(".conv", {
      hasText: "keep-me",
    }),
  ).toBeVisible();
  await conv.click();
  await expect(page.locator(".xterm-rows")).toContainText("AGENT-READY", {
    timeout: 15000,
  });

  // A task created after the edit inherits the new folder.
  await openWorkspaceMenu(page, "renamed");
  await page.getByRole("menuitem", { name: "New task" }).click();
  dialog = page.getByRole("dialog", { name: "New task" });
  await expect(dialog.getByText(dirB)).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
});
