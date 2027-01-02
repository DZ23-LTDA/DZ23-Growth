import { expect } from "@playwright/test";
import { test } from "./helpers/jornada";

test('registration plan cards remain inside the viewport', async ({ page }) => {
  await page.route('**/api/billing/plans', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        data: { plans: [
          { code: 'starter', name: 'Essencial', checkout: { provider: 'stripe', monthly: true, yearly: true } },
          { code: 'professional', name: 'Controle', checkout: { provider: 'stripe', monthly: true, yearly: true } },
          { code: 'business', name: 'Avançado', checkout: { provider: 'stripe', monthly: true, yearly: true } },
        ] },
        error: null,
        meta: {},
        requestId: 'responsive-test',
        timestamp: '2026-08-13T00:00:00.000Z',
      }),
    });
  });

  await page.goto('/auth/register');
  await expect(page.getByRole('heading', { name: 'Criar workspace DZ23' })).toBeVisible();
  await expect(page.getByRole('link', { name: /essencial/i })).toBeVisible();

  const widths = await page.evaluate(() => ({
    viewport: window.innerWidth,
    content: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    plans: [...document.querySelectorAll('a[href^="/checkout?plan="]')].map((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    }),
  }));

  expect(widths.content).toBeLessThanOrEqual(widths.viewport);
  expect(widths.plans.length).toBeGreaterThan(0);
  for (const plan of widths.plans) {
    expect(plan.left).toBeGreaterThanOrEqual(0);
    expect(plan.right).toBeLessThanOrEqual(widths.viewport);
  }
});
