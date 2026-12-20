import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { HTTP, TOKEN } from "./constants";

// The filter must find nested matches and keep every ancestor directory row.
// A large sibling folder (like node_modules) must not starve the walk.
let dir: string;

test.beforeEach(async ({ page }) => {
  dir = mkdtempSync(join(tmpdir(), "swb-e2e-filter-"));
  mkdirSync(join(dir, "aaa_node_modules"), { recursive: true });
  for (let i = 0; i < 4200; i++) {
    mkdirSync(join(dir, "aaa_node_modules", `p${i}`));
  }
  mkdirSync(join(dir, "src", "alpha", "beta"), { recursive: true });
  writeFileSync(join(dir, "src", "alpha", "beta", "needle.txt"), "x");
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

const dirRow = (page: Page, name: string) =>
  page.locator(".weditor__row--dir", { hasText: name });

test("filter finds nested matches with their full ancestor chain", async ({
  page,
}) => {
  await expect(
    page.locator(".weditor__row--file", { hasText: "top.txt" }),
  ).toHaveCount(1);

  await page.getByLabel("Filter files").fill("needle");
  await expect(
    page.locator(".weditor__row--file", { hasText: "needle.txt" }),
  ).toHaveCount(1, { timeout: 15000 });
  await expect(dirRow(page, "src")).toBeVisible();
  await expect(dirRow(page, "alpha")).toBeVisible();
  await expect(dirRow(page, "beta")).toBeVisible();
  await expect(
    page.locator(".weditor__row--file", { hasText: "top.txt" }),
  ).toHaveCount(0);

  // Clearing the filter restores the normal root listing.
  await page.getByRole("button", { name: "Clear filter" }).click();
  await expect(
    page.locator(".weditor__row--file", { hasText: "top.txt" }),
  ).toHaveCount(1);
});
