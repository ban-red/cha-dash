import { expect, test, type Page } from '@playwright/test';

// Settings → Stacks in a real browser, on the Demo Home's hub. The demo
// doesn't serve stacks (GET /api/stacks is a 404), so the first test sees
// the page a demo visitor gets. The second feeds the list, the webhooks and
// the secrets through page.route, at phone width, and checks that nothing
// runs past the screen's edge or is clipped: layout jsdom can't see.

test('the Demo Home shows one note for stacks, and no alert or form', async ({ page }) => {
  await page.goto('/settings/stacks');
  const pane = page.locator('section[aria-labelledby="sk-h"]');
  await expect(pane.getByText('Stacks aren’t part of the Demo Home.', { exact: false })).toBeVisible();
  await expect(page.getByText('no such endpoint')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Deploy webhooks' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Stack secrets' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
});

const LONG = 'a-rather-long-stack-name-for-a-phone';
const NODES = [
  {
    node: 'local',
    name: 'jupiter',
    online: true,
    error: null,
    root: '/opt/stacks',
    stacks: [
      {
        name: LONG,
        status: 'partial',
        services: 3,
        running: 2,
        location: 'external',
        path: '/srv/compose/some/deeply/nested/folder/for/this/stack',
        protected: false,
        drift: true,
        draft: true,
        head: { commit: 'a'.repeat(40), short: 'aaaaaaa', subject: 'Deploy it: recreate web, worker and the scheduler', at: '2026-10-03T12:00:00Z' },
      },
      { name: 'fresh', status: 'down', services: 0, running: 0, location: 'root', path: '/opt/stacks/fresh', protected: false, drift: false, draft: true, head: null },
    ],
    detected: [
      { name: 'pihole', status: 'running', services: 1, running: 1, path: '/srv/pihole', config_files: ['/srv/pihole/compose.yaml'], adoptable: true, reason: null, moveable: true },
    ],
  },
];
const HOOKS = [
  {
    id: 'hk_1',
    url: 'https://git.example/someone/a-homelab-repository-with-a-long-name.git',
    branch: 'main',
    sender: 'gitea',
    path: '/api/hooks/stacks/hk_1',
    created_at: '2026-10-01T12:00:00Z',
    created_by: 'owner',
    last_used_at: null,
    failures: 0,
    syncs: [],
  },
];

async function feed(page: Page): Promise<void> {
  const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/stacks', (r) => r.fulfill(json({ nodes: NODES })));
  await page.route('**/api/stacks/hooks', (r) => r.fulfill(json({ hooks: HOOKS })));
  await page.route('**/api/stacks/secrets', (r) => r.fulfill(json({ secrets: [{ name: 'db_password', set: true, updated_at: '2026-10-03T10:00:00Z', used_by: [] }] })));
}

/** Elements of the pane that end past the viewport's right edge (a table's scroll box keeps its own). */
async function overflowing(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('.st-section *')) {
      if (el.closest('.st-scroll') && !el.classList.contains('st-scroll')) continue;
      const r = el.getBoundingClientRect();
      if (r.width && r.right > w + 1) out.push(`${el.tagName.toLowerCase()}.${el.className}: ${Math.round(r.right)} > ${w}`);
    }
    return out;
  });
}

test.describe('at phone width', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('list rows and webhook rows stay inside the screen, their words not clipped', async ({ page }) => {
    await feed(page);
    await page.goto('/settings/stacks');
    await expect(page.locator('a.sk-row').first()).toBeVisible();
    await expect(page.getByText('a-homelab-repository-with-a-long-name', { exact: false })).toBeVisible();

    expect(await overflowing(page)).toEqual([]);
    // The meta line isn't cut short: "not deployed yet", a long path, the commit.
    const clipped = await page.$$eval('.sk-row .m', (els) => els.filter((e) => e.scrollHeight > e.clientHeight + 1).map((e) => e.textContent));
    expect(clipped).toEqual([]);
    await expect(page.getByText('draft · not deployed yet')).toBeVisible();
    // The page itself doesn't scroll sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });

  test('Move’s plan table scrolls in its own box, not the page', async ({ page }) => {
    await feed(page);
    await page.route('**/api/stacks/local/pihole/move/preview', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          rewrites: [],
          plan: { services: [{ name: 'dns', action: 'recreate', image: 'ghcr.io/someone/pihole-with-a-long-image-name:2026.10.1', reason: 'the file now lives somewhere else' }], downtime_s: 1 },
          path: '/opt/stacks/pihole',
          refusal: null,
        }),
      }),
    );
    await page.goto('/settings/stacks');
    await page.getByRole('button', { name: 'Move pihole into the stacks root' }).click();
    const dlg = page.locator('dialog.skm');
    await expect(dlg.locator('.st-scroll table')).toBeVisible();
    const fits = await dlg.evaluate((d) => {
      const box = d.getBoundingClientRect();
      const scroll = d.querySelector('.st-scroll')!.getBoundingClientRect();
      return scroll.right <= box.right + 1 && d.scrollWidth <= d.clientWidth + 1;
    });
    expect(fits).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
});
