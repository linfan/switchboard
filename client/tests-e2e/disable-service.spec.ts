import { expect, test } from "@playwright/test";

import { HTTP, TOKEN } from "./constants";

// One pre-registered service, so the spec exercises only the Disable/Enable
// control rather than the Add dialog. Seeded once (not via addInitScript, which
// would re-seed on every navigation and wipe the state under test).
test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.evaluate(
    ([http, token]) => {
      localStorage.setItem("switchboard-client-id", "pw-client");
      localStorage.setItem(
        "switchboard",
        JSON.stringify({
          state: {
            services: [
              {
                id: "pw-svc",
                name: "PW Host",
                url: http,
                token,
                tag: "worker-A",
              },
            ],
            workspaces: [
              { id: "pw-ws", serviceId: "pw-svc", name: "proj", cwd: "/tmp" },
            ],
          },
          version: 0,
        }),
      );
    },
    [HTTP, TOKEN],
  );
  await page.reload();
});

test("Disable parks a service: gray dot, no reconnect, metadata kept; Enable dials again", async ({
  page,
}) => {
  const service = page.locator(".service", { hasText: "PW Host" });
  await expect(service.locator(".dot--online")).toBeVisible({ timeout: 15000 });

  await service.locator(".service__name").click();
  const panel = page.locator(".service-panel");
  await expect(panel.getByRole("button", { name: "Disable" })).toBeVisible();

  await panel.getByRole("button", { name: "Disable" }).click();

  // Disconnected, and the dot is gray rather than red.
  await expect(service.locator(".dot--disabled")).toBeVisible();
  await expect(page.locator(".dot--online")).toHaveCount(0);
  await expect(page.locator(".dot--offline")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Enable" })).toBeVisible();
  await expect(panel.locator(".service-panel__conn")).toContainText("Disabled");
  // Metadata survives: name, URL, TAG.
  await expect(panel.locator(".panel__title")).toHaveText("PW Host");
  await expect(panel.locator(".service-panel__url")).toContainText(HTTP);
  await expect(
    panel.locator(".service-panel__row", { hasText: "TAG" }),
  ).toContainText("worker-A");

  // It stays down: no reconnect attempt is scheduled or running.
  await page.waitForTimeout(4000);
  await expect(page.locator(".dot--online")).toHaveCount(0);
  await expect(service.locator(".dot--disabled")).toBeVisible();

  // A parked service receives nothing at all: browsing one of its workspaces
  // must not put a single request on the wire, REST included.
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(HTTP)) sent.push(request.url());
  });
  await page.locator(".workspace__head", { hasText: "proj" }).click();
  await expect(page.locator(".weditor")).toBeVisible();
  await page.waitForTimeout(1500);
  expect(sent).toEqual([]);

  // Every other surface that reports a link state must say "disabled" rather
  // than call a parked service offline.
  await expect(page.locator(".weditor__offline")).toHaveText("disabled");

  await service.locator(".service__head").hover();
  await service.getByTitle("Service actions").click();
  await page.getByRole("menuitem", { name: "Add workspace" }).click();
  const addWorkspace = page.getByRole("dialog", { name: "Add workspace" });
  await expect(addWorkspace.locator(".hint")).toContainText(
    "This service is disabled",
  );
  await addWorkspace.getByRole("button", { name: "Cancel" }).click();

  // Editing a parked service is blocked up front: Save is dead on arrival and
  // the dialog says why, rather than failing after a click.
  await service.locator(".service__head").hover();
  await service.getByTitle("Service actions").click();
  await page.getByRole("menuitem", { name: "Edit service" }).click();
  const edit = page.getByRole("dialog", { name: "Edit hosting service" });
  await expect(edit.getByRole("button", { name: "Save" })).toBeDisabled();
  await expect(edit.locator(".hint").first()).toContainText(
    "enable it before saving",
  );
  await edit.getByRole("button", { name: "Cancel" }).click();
  expect(sent).toEqual([]);

  // The parked state is persisted, so a restart does not dial it either.
  const stored = await page.evaluate(() => {
    const state = JSON.parse(localStorage.getItem("switchboard")!).state;
    return state.services[0];
  });
  expect(stored).toMatchObject({
    name: "PW Host",
    tag: "worker-A",
    disabled: true,
  });

  await page.reload();
  const reloaded = page.locator(".service", { hasText: "PW Host" });
  await expect(reloaded.locator(".dot--disabled")).toBeVisible();
  await expect(page.locator(".dot--online")).toHaveCount(0);

  // Enable reconnects with everything still in place.
  await reloaded.locator(".service__name").click();
  await page.getByRole("button", { name: "Enable" }).click();
  await expect(reloaded.locator(".dot--online")).toBeVisible({
    timeout: 15000,
  });
  await expect(
    page.locator(".service-panel__row", { hasText: "TAG" }),
  ).toContainText("worker-A");
});
