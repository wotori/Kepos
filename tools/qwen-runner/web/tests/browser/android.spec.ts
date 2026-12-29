import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'

const script = readFileSync(
  new URL('../../../../../mobile/android/app/src/main/res/raw/device_dictation.js', import.meta.url),
  'utf8',
)

test('phone dictation fills one unchanged Ekza draft and gives way to host Whisper', async ({ page }) => {
  const fixture =
    '<form><div id="box"><textarea id="input"></textarea><div id="bar"><button id="send"></button></div></div></form>'
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: fixture }))
  const button = page.locator('.phone-mic')
  const field = page.locator('#input')
  const result = () => page.evaluate('window.keposPhoneDraft("Какой сегодня день?")')
  await page.goto('https://www.ekza.io/login')
  await page.addScriptTag({ content: script })
  await expect(button).toHaveCount(0)
  await page.goto('https://kepos.ekza.io/')
  await page.addScriptTag({ content: script })
  await page.addScriptTag({ content: script })
  await expect(button).toHaveCount(1)
  await expect(page.locator('#bar .phone-mic + #send')).toHaveCount(1)
  await field.fill('Привет.')
  await button.evaluate((element) => (element as HTMLButtonElement).click())
  expect(await result()).toBe(false)
  await button.click()
  expect(await result()).toBe(true)
  await expect(field).toHaveValue('Привет. Какой сегодня день?')
  expect(await result()).toBe(false)
  await button.click()
  await field.fill('Другой вопрос')
  expect(await result()).toBe(false)
  await expect(field).toHaveValue('Другой вопрос')
  await button.click()
  await page.evaluate(() => history.replaceState(null, '', '?branch=other'))
  expect(await result()).toBe(false)
  await field.evaluate((element) => element.setAttribute('disabled', ''))
  await expect(button).toBeDisabled()
  await page.locator('#box').evaluate((box) => {
    const host = document.createElement('button')
    host.className = 'voice-mic'
    box.append(host)
  })
  await expect(button).toHaveCount(0)
  await expect(page.locator('.voice-mic')).toHaveCount(1)
})
