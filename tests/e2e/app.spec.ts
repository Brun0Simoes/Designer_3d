import { expect, test } from "@playwright/test";

test("dashboard loads completed fixture and exposes viewer modes", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByText("Designer 3D Local")).toBeVisible();
  await expect(page.getByRole("heading", { name: /Capture as fotos/i })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Novo processamento" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fixture Interior" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reconstrucao fiel" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Layout limpo" })).toBeVisible();
  await expect(page.locator(".viewer-canvas canvas")).toBeVisible();
  await expect(page.getByText("Cobertura", { exact: true })).toBeVisible();
  await expect(page.getByText("Cobertura interna", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Layout limpo" }).click();
  await page.mouse.move(700, 420);
  await page.mouse.down();
  await page.mouse.move(820, 460);
  await page.mouse.up();
  await page.mouse.wheel(0, -300);

  await expect(page.getByText("Modo arquitetonico limpo", { exact: false })).toBeVisible();
});
