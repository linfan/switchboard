import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { HTTP, TOKEN } from "./constants";

// The filter searches only what the tree is showing: rows of folders the user
// expanded. A collapsed folder holds nothing to match, and typing a filter must
// not list it — or anything else — behind the user's back.
let dir: string;

test.beforeEach(async ({ page }) => {
  dir = mkdtempSync(join(tmpdir(), "swb-e2e-filter-"));
  mkdirSync(join(dir, "open"), { recursive: true });
  writeFileSync(join(dir, "open", "needle-open.txt"), "x");
  mkdirSync(join(dir, "closed"), { recursive: true });
  writeFileSync(join(dir, "closed", "needle-closed.txt"), "x");
  mkdirSync(join(dir, "needle-folder"), { recursive: true });
  writeFileSync(join(dir, "needle-folder", "needle-inside.txt"), "x");
  writeFileSync(join(dir, "top.txt"), "y");

  await page.addInitScript(
    ([http, token, cwd]) => {
      localStorage.setItem(
        "switchboard",
        JSON.stringify({
          state: {
            services: [{ id: "pw-svc", name: "PW Host", url: http, token }],
            workspaces: [
              { id: "pw-ws", serviceId: "pw-svc", name: "flt", cwd },
            ],
            selectedWorkspaceId: "pw-ws",
            editorState: {},
          },
          version: 0,
        }),
      );
      localStorage.setItem("switchboard-client-id", "pw-filter-client");
    },
    [HTTP, TOKEN, dir],
  );
  await page.goto("/");
  await expect(page.locator(".dot--online")).toBeVisible({ timeout: 15000 });
});

test.afterEach(() => rmSync(dir, { recursive: true, force: true }));

const fileRow = (page: Page, name: string) =>
  page.locator(".weditor__row--file", { hasText: name });

const dirRow = (page: Page, name: string) =>
  page.locator(".weditor__row--dir", { hasText: name });

const filter = (page: Page) => page.getByLabel("Filter files");

test("filter matches only the folders that are open", async ({ page }) => {
  await dirRow(page, "open").click();
  await expect(fileRow(page, "needle-open.txt")).toHaveCount(1);

  const listed: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/fs")) listed.push(r.url());
  });

  await filter(page).fill("needle");

  // The open folder's own match stays, and the folder row that leads to it.
  await expect(fileRow(page, "needle-open.txt")).toHaveCount(1);
  await expect(dirRow(page, "open")).toBeVisible();

  // The collapsed folder's match is not on screen, so it is not searched.
  await expect(fileRow(page, "needle-closed.txt")).toHaveCount(0);
  await expect(dirRow(page, "closed")).toHaveCount(0);
  await expect(fileRow(page, "top.txt")).toHaveCount(0);

  // Nothing was listed to find those out.
  expect(listed.filter((u) => u.includes("search"))).toEqual([]);
  expect(listed.filter((u) => u.includes("closed"))).toEqual([]);
});

test("a folder opened while filtering joins the search", async ({ page }) => {
  await filter(page).fill("needle");
  // The folder's own name matches, so its row is there to click while collapsed.
  await expect(dirRow(page, "needle-folder")).toBeVisible();
  await expect(fileRow(page, "needle-inside.txt")).toHaveCount(0);

  await dirRow(page, "needle-folder").click();
  await expect(fileRow(page, "needle-inside.txt")).toHaveCount(1);
});

test("collapsing a folder drops its matches from the filter", async ({
  page,
}) => {
  await dirRow(page, "open").click();
  await expect(fileRow(page, "needle-open.txt")).toHaveCount(1);

  await filter(page).fill("needle");
  await expect(fileRow(page, "needle-open.txt")).toHaveCount(1);

  await dirRow(page, "open").click();
  await expect(fileRow(page, "needle-open.txt")).toHaveCount(0);

  // Clearing the filter brings the collapsed tree back.
  await page.getByRole("button", { name: "Clear filter" }).click();
  await expect(fileRow(page, "top.txt")).toHaveCount(1);
  await expect(fileRow(page, "needle-open.txt")).toHaveCount(0);
});
