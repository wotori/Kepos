import { randomUUID } from 'node:crypto'
import { expect, test as base } from '@playwright/test'
import { start } from './server.mjs'

// Keep the ordinary note on the trunk. Only one turn inside the fork is a goal.
const question = 'Почему витая пара помогает?'
const quote = 'помехи подавляются'
const insight = 'Важна разность напряжений'
const test = base.extend<{ tree: { branch: string } }>({
  tree: async ({ page }, use) => {
    const app = await start()
    try {
      app.seed(1, 'Без звезды')
      const id = app.seed(3, 'Передача сигнала')
      const chat = app.read(id)
      const branch = randomUUID()
      chat.branches.push({
        id: branch,
        parent: 'root',
        at: 't1',
        title: 'Витая пара',
        side: 'answer',
        start: 0,
        quote: 'Разберём',
      })
      chat.turns.push(
        { id: 'goal', branch, question, answer: 'Общие помехи подавляются при вычитании.', model: 'llama' },
        {
          id: 'next',
          branch,
          question: 'Как измерить напряжение?',
          answer: 'Можно сравнить оба сигнала.',
          model: 'llama',
        },
      )
      chat.notes.push({
        id: 'spot',
        parent: '',
        at: 'goal',
        side: 'answer',
        start: 'Общие '.length,
        quote,
        text: insight,
        marker: 'note',
        insight: true,
      })
      app.save(chat)
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.goto(app.url)
      await expect(page.locator('#model option')).toHaveCount(2)
      await use({ branch })
      expect(app.calls).toHaveLength(0)
    } finally {
      await app.stop()
    }
  },
})

test('the map and both tree layouts keep the insight on the right question and return to its exact quote', async ({
  page,
  tree,
}) => {
  await page.locator('.tree .title').filter({ hasText: 'Передача сигнала' }).click()
  await page.click('#openMap')
  const card = page.locator('.map-step[data-insight]')
  await expect(card).toHaveCount(1)
  await expect(card).toContainText(question)
  await expect(card.getByRole('img', { name: 'Инсайтов 1' })).toHaveText('★')
  await card.click()
  const row = page.locator('.idea-row[data-insight]')
  await expect(row.locator('.idea-kind')).toContainText('Инсайт')
  await expect(row).toContainText(insight)
  const gold = await row.locator('.idea-kind').evaluate((node) => getComputedStyle(node).color)
  await page.getByRole('button', { name: 'Дерево 3D' }).click()
  const stalk = page.locator('.tree-lines [data-insight]')
  await expect(stalk).toHaveAttribute('data-branch', tree.branch)
  await expect(stalk).toHaveCSS('stroke', gold)
  const turn = page.locator('.tree-leaf[data-insight]')
  await expect(turn).toHaveAttribute('aria-label', 'Инсайт · ' + question)
  const star = page.locator('.tree-idea[data-insight]')
  await expect(star).toHaveAttribute('data-turn', 'goal')
  await expect(star.locator('.idea-star')).toHaveCSS('fill', gold)
  await star.locator('.idea-target').hover()
  await expect(page.locator('.tree-preview')).toContainText(insight)
  await star.locator('.idea-target').click()
  await page.getByRole('button', { name: 'Крона', exact: true }).click()
  await expect(turn.locator('.leaf-star')).toBeVisible()
  await expect(page.locator('.tree-twigs [data-insight]')).toHaveCSS('stroke', gold)
  await expect(row).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: /К источнику/ }).click()
  await expect(page).toHaveURL(new RegExp('branch=' + tree.branch))
  await expect
    .poll(() => page.evaluate(() => CSS.highlights.get('focus')?.values().next().value?.toString()))
    .toBe(quote)
})

test('both garden views orbit only the marked tree and identify its fork and preview question', async ({
  page,
  tree,
}) => {
  await page.click('#openGarden')
  const toggle = page.getByRole('button', { name: 'Ветер', exact: true })
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  for (const selector of ['.garden-tree', '.space-tree']) {
    if (selector === '.space-tree') await page.getByRole('button', { name: '3D · по дням' }).click()
    const active = page.locator(selector + '[data-insight]')
    await expect(page.locator(selector)).toHaveCount(2)
    await expect(active).toHaveAttribute('aria-label', 'Передача сигнала · Инсайтов 1')
    await expect(page.locator(selector + ' .insight-orbit')).toHaveCount(1)
    const dot = active.locator('.insight-dot')
    await expect(dot).toHaveAttribute('transform', /^translate\(/)
    const rest = await dot.getAttribute('transform')
    await toggle.click()
    await expect(dot).not.toHaveAttribute('transform', rest!)
    await toggle.click()
    await expect(dot).toHaveAttribute('transform', rest!)
  }
  await page.locator('.space-tree[data-insight]').click()
  await expect(page.locator('.garden-details .garden-star')).toHaveText('★ 1')
  const choice = page.getByLabel('Ветка беседы', { exact: true })
  await expect(choice.locator('option[value=root]')).not.toContainText('★')
  await expect(choice.locator('option[value="' + tree.branch + '"]')).toContainText('★ Витая пара')
  await choice.selectOption(tree.branch)
  const marked = page.locator('.garden-question').filter({ has: page.locator('.garden-star') })
  await expect(marked).toHaveCount(1)
  await expect(marked).toContainText(question)
})
