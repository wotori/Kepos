import { expect, test } from '@playwright/test'
import { mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { browser } from '../../../../kepos-core/tests/fixtures/browser.mjs'

test('character graph and identity survive private backup, public template omits episodes and speech', async ({
  page,
}) => {
  const home = realpathSync(mkdtempSync('/tmp/keplab-test-'))
  let resume!: () => void
  const pause = new Promise<void>((r) => (resume = r))
  const prompts: string[] = []
  const app = await browser(
    home,
    async (
      _model: string,
      messages: { content: string }[],
      _signal: AbortSignal,
      emit: (s: string) => void,
    ) => {
      prompts.push(messages.at(-1)!.content)
      await pause
      emit(
        JSON.stringify({ target: 1, action: 'ask', signal: 'help', reply: 'Куда отправимся?', memory: '' }),
      )
    },
  )
  app.resident()
  try {
    await page.goto(app.url)
    await expect(page.locator('#model')).toHaveValue('ollama:fixture')
    await page.locator('#openStudio').click()
    const studio = page.locator('#agentStudio')
    const button = (name: string) => studio.getByRole('button', { name, exact: true })
    await button('Спутники').click()
    await studio.getByLabel('Имя спутника').fill('Лиора')
    await button('Создать спутника').click()
    await button('Опыт').click()
    await studio.getByLabel('Темперамент').fill('Живая')
    await studio.getByLabel('Ценности').fill('Смелость')
    await button('Сохранить ориентиры').click()
    await button('Харнес').click()
    await button('Открыть граф').click()
    const graph = page.locator('#characterGraph')
    await graph.getByLabel('Выбрать узел').selectOption('prepare')
    await graph.getByLabel('Сколько записей читать').fill('2')
    await graph.getByRole('button', { name: 'Вставить в харнес' }).click()
    await expect(graph).not.toBeVisible()
    await expect(studio.locator('.lab-cycle')).toContainText('v2')
    await button('В библиотеку').click()
    await button('Применить к спутнику').click()
    await button('Разговор').click()
    await studio.getByLabel('Сообщение спутнику').fill('Секрет песчаного замка')
    await button('Отправить').click()
    await expect(studio.locator('.lab-live')).toContainText('choose')
    await studio.locator('.lab-live button').click()
    await expect(page.locator('#currentCycle .sg-step[data-current="true"]')).toContainText('npc.decide')
    resume()
    await expect(page.locator('#currentCycle')).toHaveCount(0)
    await expect(studio.locator('.lab-route')).toContainText('Модель')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('Смелость')
    await button('Перенос').click()
    async function download(name: string) {
      const p = page.waitForEvent('download')
      await button(name).click()
      return JSON.parse(readFileSync(await (await p).path(), 'utf8'))
    }
    const template = await download('Скачать персонажа')
    expect(template.outlook.values).toBe('Смелость')
    expect(template.harness.graph.nodes.find((n: { id: string }) => n.id === 'prepare').limit).toBe(2)
    expect(JSON.stringify(template)).not.toMatch(
      /memory|memories|episodes|Секрет|Куда отправимся|ollama|bonds/,
    )
    page.once('dialog', (d) => void d.accept())
    const backup = await download('Личная копия с памятью')
    expect(backup.format).toBe('kepos.private/1')
    expect(backup.mind.episodes.at(-1).source).toMatchObject({ kind: 'model', model: 'ollama:fixture' })
    await button('Новый спутник').click()
    await studio.getByLabel('Файл персонажа').setInputFiles({
      name: 'copy.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(backup)),
    })
    await expect(studio.locator('.lab-backup')).toContainText('Последний вывод · ollama:fixture')
    await expect(studio.getByText('Ekza Space')).not.toBeVisible()
    await studio.getByLabel('Новое имя').fill('Рея')
    await expect(button('Создать из шаблона')).toBeDisabled()
    await studio.locator('.lab-backup input').check()
    await button('Создать из шаблона').click()
    await expect(studio.getByLabel('Выбрать спутника').locator('option:checked')).toHaveText('Рея')
    await button('Опыт').click()
    await expect(studio.locator('.lab-experience')).toContainText('Эпизоды')
    await expect(studio.locator('.lab-experience')).toContainText('Последний вывод · ollama:fixture')
    await expect(studio.getByLabel('Темперамент')).toHaveValue('Живая')
    await button('Архив').click()
    page.once('dialog', (d) => void d.accept())
    await button('Перенести в архив').click()
    await expect(studio.getByLabel('Выбрать спутника').locator('option')).toHaveCount(1)
    await button('Архив').click()
    page.once('dialog', (d) => void d.accept())
    await button('Вернуть в каталог').click()
    await expect(studio.getByLabel('Выбрать спутника').locator('option:checked')).toHaveText('Рея')
    await button('Опыт').click()
    await expect(studio.getByLabel('Темперамент')).toHaveValue('Живая')
  } finally {
    resume()
    await app.stop()
    rmSync(home, { recursive: true, force: true })
  }
})
