import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { HTTP, TOKEN } from "./constants";

// Text tabs zoom independently, like the image preview: the toolbar group
// scales the active tab only, 100% is the settings font size, and closing the
// tab forgets the zoom. The rendered Markdown pane shares its tab's factor, and
// pinch (WebKit gesture events) / Ctrl+wheel (Chromium) drive the same value.
let dir: string;

/** Seed one service + workspace over `dir` and open the app on it. */
async function boot(page: Page) {
  await page.addInitScript(
    ([http, token, cwd]) => {
      if (localStorage.getItem("switchboard")) return;
      localStorage.setItem(
        "switchboard",
        JSON.stringify({
          state: {
            services: [{ id: "pw-svc", name: "PW Host", url: http, token }],
            workspaces: [
              { id: "pw-ws", serviceId: "pw-svc", name: "zoom", cwd },
            ],
            selectedWorkspaceId: "pw-ws",
            editorState: {},
          },
          version: 0,
        }),
      );
      localStorage.setItem("switchboard-client-id", "pw-zoom-client");
    },
    [HTTP, TOKEN, dir],
  );
  await page.goto("/");
  await expect(page.locator(".dot--online")).toBeVisible({ timeout: 15000 });
}

const zoomGroup = (page: Page): Locator =>
  page.getByRole("group", { name: "Text zoom" });
const pct = (page: Page): Locator =>
  zoomGroup(page).locator(".weditor__zoom-pct");
const content = (page: Page): Locator =>
  page.locator(".weditor__cm .cm-content");

const cmFont = (page: Page) =>
  page
    .locator(".weditor__cm .cm-editor")
    .evaluate((el) => getComputedStyle(el).fontSize);
const mdFont = (page: Page) =>
  page.locator(".weditor__md").evaluate((el) => getComputedStyle(el).fontSize);

const openFile = async (page: Page, name: string) => {
  await page
    .locator(".weditor__panel--tree .weditor__row--file", { hasText: name })
    .click();
};

const zoomIn = async (page: Page) => {
  await zoomGroup(page).getByRole("button", { name: "Zoom in text" }).click();
};

test.beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "swb-e2e-zoom-"));
});

test.afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("zooms the active text tab independently", async ({ page }) => {
  writeFileSync(join(dir, "alpha.txt"), "alpha\n");
  writeFileSync(join(dir, "beta.txt"), "beta\n");
  await boot(page);

  await openFile(page, "alpha.txt");
  await expect(content(page)).toBeVisible();
  await expect(pct(page)).toHaveText("100%");
  await expect.poll(() => cmFont(page)).toBe("13px");

  await zoomIn(page);
  await expect(pct(page)).toHaveText("110%");
  await expect.poll(() => cmFont(page)).toBe("14px");

  // beta starts at 100%, untouched by alpha's choice.
  await openFile(page, "beta.txt");
  await expect(pct(page)).toHaveText("100%");
  await expect.poll(() => cmFont(page)).toBe("13px");

  // alpha kept its zoom across the switch (its view is re-parented).
  await page.locator(".weditor__tab", { hasText: "alpha.txt" }).click();
  await expect(pct(page)).toHaveText("110%");
  await expect.poll(() => cmFont(page)).toBe("14px");

  // Clicking the percentage snaps back to the settings size.
  await pct(page).click();
  await expect(pct(page)).toHaveText("100%");
  await expect.poll(() => cmFont(page)).toBe("13px");

  // Closing the tab forgets it: a reopen starts at 100% again.
  await zoomIn(page);
  await expect(pct(page)).toHaveText("110%");
  await page
    .locator(".weditor__tab", { hasText: "alpha.txt" })
    .locator(".weditor__tab-close")
    .click();
  await openFile(page, "alpha.txt");
  await expect(content(page)).toBeVisible();
  await expect(pct(page)).toHaveText("100%");
  await expect.poll(() => cmFont(page)).toBe("13px");
});

test("Markdown preview and source share the tab's zoom", async ({ page }) => {
  writeFileSync(join(dir, "README.md"), "# Title\n\nBody text.\n");
  await boot(page);

  await openFile(page, "README.md");
  await expect(page.locator(".weditor__md h1")).toHaveText("Title");
  await expect.poll(() => mdFont(page)).toBe("14px");
  await expect(pct(page)).toHaveText("100%");

  await zoomIn(page);
  await expect(pct(page)).toHaveText("110%");
  await expect.poll(() => mdFont(page)).toBe("15px");

  // The source keeps the same factor, and so does returning to the preview.
  await page.getByRole("radio", { name: "Source" }).click();
  await expect(content(page)).toBeVisible();
  await expect(pct(page)).toHaveText("110%");
  await expect.poll(() => cmFont(page)).toBe("14px");
  await page.getByRole("radio", { name: "Preview" }).click();
  await expect.poll(() => mdFont(page)).toBe("15px");

  // Closing the tab resets the factor along with the view.
  await page
    .locator(".weditor__tab", { hasText: "README.md" })
    .locator(".weditor__tab-close")
    .click();
  await openFile(page, "README.md");
  await expect(page.locator(".weditor__md h1")).toHaveText("Title");
  await expect(pct(page)).toHaveText("100%");
  await expect.poll(() => mdFont(page)).toBe("14px");
});

test("pinch and Ctrl+wheel zoom the text", async ({ page }) => {
  writeFileSync(join(dir, "alpha.txt"), "alpha\n");
  await boot(page);
  await openFile(page, "alpha.txt");
  await expect(content(page)).toBeVisible();
  await expect(pct(page)).toHaveText("100%");

  // A plain wheel scrolls; it must not zoom.
  await content(page).dispatchEvent("wheel", {
    deltaY: -120,
    bubbles: true,
    cancelable: true,
  });
  await expect(pct(page)).toHaveText("100%");

  // Chromium/Firefox surface trackpad pinch as Ctrl+wheel.
  await content(page).dispatchEvent("wheel", {
    ctrlKey: true,
    deltaY: -120,
    bubbles: true,
    cancelable: true,
  });
  await expect(pct(page)).not.toHaveText("100%");
  expect(parseInt(await pct(page).innerText(), 10)).toBeGreaterThan(100);

  await pct(page).click();
  await expect(pct(page)).toHaveText("100%");

  // WebKit (macOS webview) reports the pinch itself.
  await content(page).evaluate((el) => {
    el.dispatchEvent(
      new Event("gesturestart", { bubbles: true, cancelable: true }),
    );
    const change = new Event("gesturechange", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(change, "scale", { value: 1.5 });
    el.dispatchEvent(change);
    el.dispatchEvent(
      new Event("gestureend", { bubbles: true, cancelable: true }),
    );
  });
  await expect(pct(page)).toHaveText("150%");
  await expect.poll(() => cmFont(page)).toBe("20px");
});

test("a diff tab keeps its zoom across a layout switch", async ({ page }) => {
  writeFileSync(join(dir, "alpha.txt"), "one\n");
  execSync(
    "git init -q . && git add -A && " +
      "git -c user.email=pw@local -c user.name=pw commit -qm init",
    { cwd: dir },
  );
  writeFileSync(join(dir, "alpha.txt"), "one\ntwo\n");
  await boot(page);

  await page
    .locator(".weditor__commit", { hasText: "Uncommitted changes" })
    .click();
  await page
    .locator(".weditor__panel--changes .weditor__row--file", {
      hasText: "alpha.txt",
    })
    .click();
  await expect(content(page)).toBeVisible();
  await expect(pct(page)).toHaveText("100%");

  await zoomIn(page);
  await expect(pct(page)).toHaveText("110%");

  // The layout switch rebuilds both views from cache; the factor comes with it.
  await page.getByRole("radio", { name: "Side-by-side" }).click();
  await expect(content(page)).toHaveCount(2);
  await expect(pct(page)).toHaveText("110%");
  await expect
    .poll(() =>
      page
        .locator(".weditor__cm .cm-editor")
        .evaluateAll((els) => els.map((el) => getComputedStyle(el).fontSize)),
    )
    .toEqual(["14px", "14px"]);

  await page.getByRole("radio", { name: "Inline" }).click();
  await expect(content(page)).toHaveCount(1);
  await expect(pct(page)).toHaveText("110%");
});
