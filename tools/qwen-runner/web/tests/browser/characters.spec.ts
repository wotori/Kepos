import { expect, test, type Page } from '@playwright/test'
import { browser } from '../../../../kepos-core/tests/fixtures/browser.mjs'
import { mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { start } from './server.mjs'

async function open(page: Page, url: string) {
  await page.goto(url)
  await expect(page.locator('#model')).toHaveValue('ollama:fixture')
  await page.locator('#openStudio').click()
  const studio = page.locator('#agentStudio')
  const button = (name: string) => studio.getByRole('button', { name, exact: true })
  await button('Спутники').click()
  const create = async (name: string) => {
    await studio.getByLabel('Имя спутника').fill(name)
    await button('Создать спутника').click()
    await expect(studio.getByLabel('Выбрать спутника').locator('option:checked')).toHaveText(name)
  }
  return { studio, button, create }
}

test('equip a reusable policy, copy and export a profile, then see the actor on the field', async ({
  page,
}) => {
  const app = await start()
  try {
    const { studio, button, create } = await open(page, app.url)
    await create('Ива')
    const original = await studio.getByLabel('Выбрать спутника').inputValue()
    await button('Харнес').click()
    await studio.getByLabel('Название харнеса').fill('Наблюдатель')
    await studio.getByLabel('Инициатива').selectOption('observe')
    await studio.getByLabel('Глубина контекста').press('Home')
    await button('В библиотеку').click()
    await expect(studio.locator('.lab-saved strong')).toHaveText('Наблюдатель')
    await button('Применить к спутнику').click()
    await expect(studio.locator('.lab-policy h3')).toHaveText('Наблюдатель')
    await button('Аватар').click()
    await button('Котёнок').click()
    await studio.getByLabel('Манера речи').selectOption('expressive')
    await studio.getByLabel('Публичное описание').fill('Путешественница')
    await button('Сохранить облик').click()
    await expect(studio.getByRole('status')).toContainText('Облик сохранён')
    if (await page.locator('html').getAttribute('data-field')) {
      await expect(studio.locator('.sf-stage')).toHaveAttribute('data-mode', /^(vrm|plan)$/)
      await expect.poll(() => studio.locator('.lab-looks img').count()).toBe(6)
      await button('Радость').click()
    }
    await button('Шаг мира').click()
    await expect(studio.locator('.cp-turn')).toHaveCount(1)
    await button('Перенос').click()
    const capture = async () => {
      const wait = page.waitForEvent('download')
      await button('Скачать персонажа').click()
      return JSON.parse(readFileSync(await (await wait).path(), 'utf8'))
    }
    const clean = await capture()
    expect(clean).toMatchObject({
      format: 'kepos.character/1',
      config: { name: 'Ива' },
      avatar: 'kitten',
      about: 'Путешественница',
      style: 'expressive',
      harness: { name: 'Наблюдатель', context: 0, initiative: 'observe' },
    })
    expect(Object.keys(clean).sort()).toEqual(['about', 'avatar', 'config', 'format', 'harness', 'style'])
    await button('Текущие черты').click()
    expect((await capture()).traits).toBeTruthy()
    await studio.getByLabel('Новое имя').fill('Лён')
    await button('Создать копию').click()
    await expect(studio.getByLabel('Выбрать спутника').locator('option:checked')).toHaveText('Лён')
    await expect(studio.getByLabel('Выбрать спутника')).not.toHaveValue(original)
    await expect(studio.locator('.cp-turn')).toHaveCount(0)
    await button('Харнес').click()
    await expect(studio.locator('.lab-policy h3')).toHaveText('Наблюдатель')
    await button('Снять харнес').click()
    await expect(studio.locator('.lab-policy h3')).toHaveText('Базовое поведение')
    await page.setViewportSize({ width: 390, height: 844 })
    await studio.getByLabel('Выбрать спутника').selectOption(original)
    await button('Харнес').click()
    await expect(studio.locator('.lab-policy h3')).toHaveText('Наблюдатель')
    for (const name of ['Аватар', 'Перенос', 'Модель', 'Харнес']) {
      await button(name).click()
      await expect(studio.locator('.lab')).toBeVisible()
      await expect
        .poll(() => studio.locator('.cp-scroll').evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThan(3)
    }
    await button('На поле ↗').click()
    await expect(studio.locator('.sf-who')).toContainText('Котёнок')
    await expect(studio.locator('.sf-who')).toContainText('Путешественница')
    expect(app.calls).toHaveLength(0)
  } finally {
    await app.stop()
  }
})

test('only validated templates are instantiated and personal API credentials never travel with one', async ({
  page,
}) => {
  const app = await start()
  try {
    const { studio, button } = await open(page, app.url)
    const base = { empathy: 70, resolve: 52, curiosity: 42 }
    const avatar = {
      format: 'kepos.character/1',
      config: { name: 'Маяк', role: 'Друг', goal: 'Слушать', drive: 'bond', plasticity: 42, base },
      style: 'reflective',
      avatar: 'orbit',
      about: 'Смотритель',
    }
    const file = async (value: object) =>
      studio.getByLabel('Файл персонажа').setInputFiles({
        name: 'avatar.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(value)),
      })
    await file({ ...avatar, memories: ['secret'] })
    await expect(studio.getByText(/Ожидается kepos/)).toBeVisible()
    await file(avatar)
    await expect(studio.getByLabel('Новое имя')).toHaveValue('Маяк')
    await button('Создать из шаблона').click()
    await button('Модель').click()
    await studio.getByLabel('Источник ответов').selectOption('external')
    await studio.getByLabel('Идентификатор модели').fill('vendor/engine')
    const sentinel = 'fake-credential-stays-local'
    await studio.getByLabel('Токен OpenRouter').fill(sentinel)
    await expect(button('Подключить модель')).toBeDisabled()
    await studio.getByLabel(/Разрешаю передачу/).check()
    await button('Подключить модель').click()
    await expect(studio.getByLabel('Токен OpenRouter')).toHaveValue('')
    await button('Перенос').click()
    const downloaded = page.waitForEvent('download')
    await button('Скачать персонажа').click()
    expect(JSON.parse(readFileSync(await (await downloaded).path(), 'utf8'))).toEqual(avatar)
    const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
    expect(saved).not.toContain(sentinel)
    await button('На поле ↗').click()
    await expect(studio.getByLabel('Управление спутниками')).toHaveValue('personal')
    await studio.getByLabel(/Отладка/).check()
    await expect(button('Сделать ход')).toBeDisabled()
    await expect(studio.getByRole('button', { name: /6 ходов/ })).toBeDisabled()
    expect(app.calls).toHaveLength(0)
  } finally {
    await app.stop()
  }
})

test('two starter personalities take turns and the conversation survives a trip to the library', async ({
  page,
}) => {
  const app = await start()
  try {
    const { studio, button } = await open(page, app.url)
    for (const sample of ['Ива', 'Ясень']) {
      if (sample === 'Ясень') await button('Новый спутник').click()
      await studio
        .locator('.lab-samples')
        .getByRole('button', { name: new RegExp(sample) })
        .click()
      await button('Создать из шаблона').click()
      await expect(studio.getByLabel('Выбрать спутника').locator('option:checked')).toHaveText(sample)
    }
    await button('На поле ↗').click()
    await button('＋ Добавить').click()
    await studio.locator('.sf-list').getByRole('button', { name: /Ива/ }).click()
    await studio.getByLabel('Сказать вслух').fill('Можно перейти реку здесь?')
    await button('Сказать').click()
    await button('Сделать ход').click()
    await expect(studio.locator('.sf-log p')).toHaveCount(2)
    await studio.locator('.sf-cast').getByRole('button', { name: 'Ясень' }).click()
    await expect(studio.locator('.sf-who h4')).toHaveText('Ясень')
    await button('Сделать ход').click()
    await expect(studio.locator('.sf-log p')).toHaveCount(3)
    await studio.locator('.sf-who button').first().click()
    await expect(studio.locator('.lab-policy h3')).toHaveText('Первооткрыватель')
    await button('На поле ↗').click()
    await expect(studio.locator('.sf-log p')).toHaveCount(3)
    page.once('dialog', (d) => d.accept())
    const save = page.waitForEvent('download')
    await button('Скачать диалог').click()
    const transcript = JSON.parse(readFileSync(await (await save).path(), 'utf8'))
    expect(transcript.lines.map((s: { name: string }) => s.name)).toEqual(['Вы', 'Ива', 'Ясень'])
    expect(transcript.lines[2].harness).toBe('Первооткрыватель')
    expect(JSON.stringify(transcript)).not.toMatch(/audience|config|memory|token|instruction/)
    expect(app.calls).toHaveLength(0)
  } finally {
    await app.stop()
  }
})

test('night mode persists between preview and field, model checks belong to one exact policy', async ({
  page,
}) => {
  const home = realpathSync(mkdtempSync('/tmp/kp-'))
  const app = await browser(
    home,
    (_model: string, messages: { content: string }[], _signal: AbortSignal, emit: (s: string) => void) => {
      const input = JSON.parse(messages.at(-1)!.content)
      emit(
        JSON.stringify(
          input.stimulus
            ? { target: 1, action: 'ask', signal: 'help', reply: 'Идём?', memory: '' }
            : { target: 'human', action: 'help', gesture: 'happy', dx: 0, dz: 0, reply: 'Можно начинать.' },
        ),
      )
    },
  )
  app.resident()
  try {
    const { studio, button, create } = await open(page, app.url)
    await create('Ива')
    await button('Аватар').click()
    const toggle = button('Ночной режим сцены')
    if ((await toggle.getAttribute('aria-pressed')) === 'true') await toggle.click()
    await expect(studio.locator('.sf-stage')).toHaveAttribute('data-night', 'false')
    await toggle.click()
    await expect(studio.locator('.sf-stage')).toHaveAttribute('data-night', 'true')
    await button('Харнес').click()
    const info = studio.locator('.lab-tested')
    await expect(info).toContainText('gemma4:26b')
    await expect(info).toContainText('gemma3:4b')
    await button('Применить к спутнику').click()
    await button('В библиотеку').click()
    await button('На поле ↗').click()
    await expect(studio.locator('.sf-shell')).toHaveAttribute('data-night', 'true')
    await studio.getByLabel('Управление спутниками').selectOption('ollama:fixture')
    await studio.getByLabel(/Отладка/).check()
    await button('Сделать ход').click()
    await expect(studio.locator('.sf-log p')).toHaveCount(1)
    await studio.getByLabel(/Отладка/).uncheck()
    await button('Сделать ход').click()
    await expect(studio.locator('.sf-log p')).toHaveCount(1)
    await studio.locator('.sf-who button').first().click()
    await expect(info).toContainText('ollama:fixture')
    await expect(info).toContainText('Ходов 1')
    await studio.getByLabel('Глубина контекста').press('Home')
    await expect(info).not.toContainText('ollama:fixture')
    await expect(info).not.toContainText('gemma4:26b')
    await studio.locator('.lab-saved strong').first().click()
    await expect(info).toContainText('ollama:fixture')
    await page.reload()
    await page.locator('#openStudio').click()
    await button('Поле').click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  } finally {
    await app.stop()
    rmSync(home, { recursive: true, force: true })
  }
})
