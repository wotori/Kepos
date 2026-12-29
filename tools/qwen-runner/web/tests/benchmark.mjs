// Measure the same path a click takes: server read, transfer, React and layout.
// No timing thresholds. The bounded DOM is the stable regression check.
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { start } from './browser/server.mjs'

const app = await start()
let browser
try {
  const cases = [10, 50, 100, 200]
  for (const count of cases) app.seed(count, 'Вопросов ' + count)
  browser = await chromium.launch({ channel: process.env.KEPOS_BROWSER || 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1360, height: 850 } })
  await page.goto(app.url)
  await page.waitForFunction(() => document.querySelectorAll('.tree').length === 4)
  await page.evaluate(() => document.fonts.ready)
  const results = []
  for (const count of cases) {
    const data = await page.evaluate(async (n) => {
      const title = [...document.querySelectorAll('.tree .title')].find(
        (b) => b.textContent === 'Вопросов ' + n,
      )
      const sample = []
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => requestAnimationFrame(resolve))
        const previous = document.querySelector('#messages article')
        const start = performance.now()
        await new Promise((resolve) => {
          const observer = new MutationObserver(() => {
            if (previous?.isConnected || document.querySelectorAll('#map button').length !== n) return
            observer.disconnect()
            resolve()
          })
          observer.observe(document.getElementById('workspace').parentNode, {
            childList: true,
            subtree: true,
          })
          title.click()
        })
        void document.body.offsetHeight
        if (i >= 3) sample.push(performance.now() - start)
      }
      return {
        questions: n,
        medianMs: +sample.sort((a, b) => a - b)[3].toFixed(2),
        mounted: document.querySelectorAll('article.answer').length,
        elements: document.querySelectorAll('#messages *').length,
      }
    }, count)
    assert.equal(data.mounted, Math.min(count, 24))
    results.push(data)
  }
  console.log('Chromium', browser.version())
  console.table(results)
} finally {
  await browser?.close()
  await app.stop()
}
