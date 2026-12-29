import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectLanguage, language, setLanguage, tr, uiText } from '../src/i18n'
import { reviewError, stageLabel } from '../src/i18n/stage'
import { Answer } from '../src/state/answer'
import { directions } from '../src/owner/directions'
import { replyLengths } from '../../client/prompt.mjs'
import { subjects, purposes } from '../../client/directions.mjs'
import { markerLabels } from '../../client/markers.mjs'
import { profiles } from '../src/state/energy'
import chinese from '../src/i18n/zh-CN.json' with { type: 'json' }

test('review errors localize the diagnostic and stop reason while preserving the approved name', (t) => {
  const prior = language()
  t.after(() => setLanguage(prior))
  const message =
    'Настройки.py · Ошибка синтаксиса. Строка 17. Модель повторила уже проверенный набор файлов. Исправление остановлено.'
  setLanguage('ru')
  assert.equal(reviewError(message), message)
  setLanguage('zh-CN')
  assert.equal(
    reviewError(message),
    'Настройки.py · 语法错误。行号 17。模型再次生成了已检查过的同一组文件。已停止自动修复。',
  )
  assert.equal(reviewError('a.json · Ошибка синтаксиса JSON.'), 'a.json · JSON 语法错误。')
  assert.equal(reviewError('a.py · unknown'), 'a.py · unknown')
})

test('a saved interface language takes precedence over the device, with Russian as fallback', () => {
  assert.equal(detectLanguage('ru', 'zh-Hans'), 'ru')
  assert.equal(detectLanguage('zh-CN', 'en'), 'zh-CN')
  assert.equal(detectLanguage(null, 'zh-Hans-CN'), 'zh-CN')
  assert.equal(detectLanguage('invalid', 'fr'), 'ru')
})

test('localized built-in categories keep their original filter keys and server labels', (t) => {
  const prior = language()
  t.after(() => setLanguage(prior))
  setLanguage('ru')
  const original = directions([])
  setLanguage('zh-CN')
  for (const [source, translated] of Object.entries(chinese)) {
    assert.ok(source.trim() && translated.trim(), source)
    assert.doesNotMatch(translated, /[а-яё]/i, source)
  }
  for (const name of [
    ...purposes,
    ...subjects.map(({ name }) => name),
    ...Object.values(markerLabels),
    ...Object.values(replyLengths).flatMap(({ label, hint }) => [label, hint]),
    ...Object.values(profiles).map(({ name }) => name),
  ]) {
    if (/[а-яё]/i.test(name)) assert.notEqual(uiText(name), name)
  }
  assert.equal(tr('Настройки'), '设置')
  assert.equal(uiText('Незнакомый сервер'), 'Незнакомый сервер')
  assert.equal(uiText('__proto__'), '__proto__')
  assert.deepEqual(
    directions([]).map((a) => a.items.map((i) => i.key)),
    original.map((a) => a.items.map((i) => i.key)),
  )
})

test('only agent stages are localized, leaving filenames and model output untouched', (t) => {
  const prior = language()
  t.after(() => setLanguage(prior))
  const answer = new Answer()
  const status = 'Rust · Готовлю файл · Настройки.py'
  answer.stage(status)
  setLanguage('zh-CN')
  assert.equal(answer.snapshot(), 'Rust · 正在准备文件 · Настройки.py')
  assert.equal(
    stageLabel('Rust · Исправляю · 1 из 2 · строки 1–3 из 8 · правок 1'),
    'Rust · 正在修复 · 1/2 · 行号 1–3/8 · 修改次数 1',
  )
  assert.equal(stageLabel('Сверяю вывод · имя.py'), '正在核对输出 · имя.py')
  assert.equal(stageLabel('Готовлю · 2 из 4 · имя.js'), '正在准备 · 2/4 · имя.js')
  assert.equal(stageLabel('Rust · Уточняю список замен…'), 'Rust · 正在确认替换清单…')
  assert.equal(
    stageLabel('Rust · По плану · 1 из 2 · строки 2–3 из 8 · правок 1'),
    'Rust · 计划进度 · 1/2 · 行号 2–3/8 · 修改次数 1',
  )
  assert.equal(stageLabel('Rust · План сверен · 2 из 2'), 'Rust · 计划已核对 · 2/2')
  assert.equal(
    stageLabel('Rust · Замен выполнено · 0 из 2 · строки 1–3 из 8 · правок 0'),
    'Rust · 已完成替换 · 0/2 · 行号 1–3/8 · 修改次数 0',
  )
  assert.equal(
    stageLabel('Rust · Контекст сжат · Исправляю · 1 из 2 · строки 3–4 из 8 · правок 1'),
    'Rust · 上下文已压缩 · 正在修复 · 1/2 · 行号 3–4/8 · 修改次数 1',
  )
  assert.equal(stageLabel('Rust · Сжимаю сводку файла · имя.py'), 'Rust · 正在压缩文件摘要 · имя.py')
  setLanguage('ru')
  assert.equal(answer.snapshot(), status)
  setLanguage('zh-CN')
  const original = globalThis.requestAnimationFrame
  t.after(() => {
    if (original) globalThis.requestAnimationFrame = original
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
  })
  globalThis.requestAnimationFrame = () => 1
  answer.append(status)
  assert.equal(answer.snapshot(), status)
})
