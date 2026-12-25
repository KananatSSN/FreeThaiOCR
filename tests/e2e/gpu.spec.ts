import path from 'node:path'
import { expect, type Page, test } from '@playwright/test'

const fixture = (f: string) => path.join(import.meta.dirname, '..', 'fixtures', f)
const ocrWorker = (page: Page) => page.workers().find((w) => /worker/.test(w.url()) && !/ort-wasm/.test(w.url()))

/** Opens the app with the GPU switched on, counting the work the OCR worker submits to it. */
async function openWithGpu(page: Page) {
  page.on('worker', (w) => {
    if (/ort-wasm/.test(w.url())) return // ONNX Runtime's own threads never answer
    w.evaluate(() => {
      const g = self as unknown as { submits: number; GPUQueue?: { prototype: { submit: (...a: unknown[]) => unknown } } }
      g.submits = 0
      if (!g.GPUQueue) return
      const submit = g.GPUQueue.prototype.submit
      g.GPUQueue.prototype.submit = function (...a) {
        g.submits++
        return submit.apply(this, a)
      }
    }).catch(() => {})
  })
  await page.addInitScript(() => localStorage.setItem('freethaiocr.backend', 'webgpu'))
  await page.goto('/?lng=en')
  const adapter = await page.evaluate(async () => !!(await (navigator as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu?.requestAdapter()))
  test.skip(!adapter, 'no WebGPU adapter on this machine')
}
// A silent fallback to the CPU would still read the page correctly, so check the GPU did the work.
const gpuSubmits = (page: Page) => ocrWorker(page)!.evaluate(() => (self as unknown as { submits: number }).submits)

test('GPU mode reads a page on the GPU', async ({ page }) => {
  await openWithGpu(page)
  await page.locator('input[type=file]').first().setInputFiles(fixture('th_doc.png'))
  await expect(page.locator('textarea').first()).toHaveValue(/ประกาศเรื่องการปรับปรุงระบบบริการออนไลน์/)
  expect(await gpuSubmits(page)).toBeGreaterThan(0)
})

test('GPU mode: AksonOCR document mode', async ({ page }) => {
  await openWithGpu(page)
  await page.locator('input[type=file]').first().setInputFiles(fixture('invoice.png'))
  await page.getByRole('tab', { name: 'AksonOCR' }).click()
  await page.getByRole('button', { name: 'Load AksonOCR (22 MB)' }).click()
  await page.getByRole('switch', { name: 'Document mode' }).click()
  await page.getByRole('button', { name: 'Download and use' }).click()
  const text = page.getByRole('textbox', { name: 'Text read by AksonOCR-Lite' })
  await expect(text).toHaveValue(/<td colspan="2">ภาษีมูลค่าเพิ่ม 7%<\/td>/)
  expect(await gpuSubmits(page)).toBeGreaterThan(0)
})
