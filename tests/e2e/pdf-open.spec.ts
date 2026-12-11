import path from 'node:path'
import { expect, test } from '@playwright/test'

const fixture = (f: string) => path.join(import.meta.dirname, '..', 'fixtures', f)
// The worker script itself. Vite's dev server adds "?import" when pdf.js falls back to loading it
// with import(); "?url" is only the module holding its address, so that one is left alone.
const WORKER = /pdf\.worker[^/?]*\.mjs(\?import)?$/

// page.route can't see requests a service worker makes.
test.use({ serviceWorkers: 'block' })

// Recent JavaScript features pdf.js's default build relies on; older browsers lack them.
const OLD_BROWSER = `
  for (const k of ['toHex', 'toBase64', 'setFromHex', 'setFromBase64']) delete Uint8Array.prototype[k];
  for (const k of ['fromHex', 'fromBase64']) delete Uint8Array[k];
  for (const C of [Map, WeakMap]) { delete C.prototype.getOrInsert; delete C.prototype.getOrInsertComputed; }
  delete Math.sumPrecise;
  delete Promise.try;
`

test('PDF opens in a browser without the newest JavaScript features', async ({ page }) => {
  await page.addInitScript(OLD_BROWSER)
  let patched = false
  await page.route(WORKER, async (route) => {
    const response = await route.fetch()
    patched = true
    await route.fulfill({ response, body: `${OLD_BROWSER};${await response.text()}` })
  })
  await page.goto('/?lng=en')
  await page.getByTestId('pick-files').first().setInputFiles(fixture('sample.pdf'))
  await expect(page.getByText('Page 1 of 3')).toBeVisible()
  await expect(page.locator('textarea').first()).toHaveValue(/ใบแจ้งค่าบริการ/, { timeout: 90_000 })
  expect(patched).toBe(true)
})

test('a PDF that cannot be opened says so instead of showing a blank page', async ({ page }) => {
  await page.goto('/?lng=en')
  await page.getByTestId('pick-files').first().setInputFiles({ name: 'broken.pdf', mimeType: 'application/pdf', buffer: Buffer.from('not a pdf') })
  await expect(page.getByRole('alert').filter({ hasText: "Couldn't open broken.pdf" })).toBeVisible()
})

test('a blocked pdf.js worker shows the error too', async ({ page }) => {
  await page.route(WORKER, (route) => route.abort())
  await page.goto('/?lng=en')
  await page.getByTestId('pick-files').first().setInputFiles(fixture('sample.pdf'))
  await expect(page.getByRole('alert').filter({ hasText: "Couldn't open sample.pdf" })).toBeVisible()
})
