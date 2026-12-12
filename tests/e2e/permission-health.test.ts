import { test, expect } from "../support/fixtures";
import {
  getInvokeCount,
  installTauriMock,
} from "../support/helpers/tauriMock";

const APP = "/main-window.html#/dashboard";

test("[P0] 側欄權限警示可導覽至健康卡、設定與字典警示", async ({ page }) => {
  await installTauriMock(page, {
    storeValues: { selectedLocale: "zh-TW" },
    permissionStatus: {
      accessibility: "denied",
      inputMonitoring: "denied",
      microphone: "denied",
      monitorsReady: false,
    },
  });
  await page.goto(APP);

  const sidebarAlert = page.getByTestId("sidebar-permission-alert");
  await expect(sidebarAlert).toBeVisible();
  await sidebarAlert.click();
  await expect(page).toHaveURL(
    /#\/settings\?section=general#permission-health$/,
  );
  await expect(page.getByTestId("permission-health-card")).toBeInViewport();
  await expect(
    page.getByTestId("permission-health-row-accessibility"),
  ).toBeVisible();

  await page
    .getByTestId("permission-health-row-microphone")
    .getByRole("button")
    .click();
  await expect
    .poll(() => getInvokeCount(page, "open_privacy_settings"))
    .toBe(1);

  await page
    .getByTestId("permission-health-row-dictionary")
    .getByRole("button")
    .click();
  await expect(page).toHaveURL(
    /#\/settings\?section=ai#smart-dictionary-toggle$/,
  );
  await expect(page.getByTestId("settings-section-ai")).toBeVisible();

  await page.getByRole("link", { name: "自訂字典", exact: true }).click();
  await expect(page).toHaveURL(/#\/dictionary$/);
  await expect(
    page.getByTestId("dictionary-permission-warning-accessibility"),
  ).toBeVisible();
  await expect(
    page.getByTestId("dictionary-permission-warning-input-monitoring"),
  ).toBeVisible();
  await expect(
    page.getByTestId("dictionary-permission-warning-monitors"),
  ).toHaveCount(0);
});
