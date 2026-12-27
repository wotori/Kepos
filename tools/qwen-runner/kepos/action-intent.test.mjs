import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actionIntent } from './action-intent.mjs'

test('a direct action names its own destination and distinguishes programs from documents', () => {
  for (const [question, name, explicit, run] of [
    [
      'а ты можешь создать файлик и туда положить игру в ~/game-of-life.py ?',
      '~/game-of-life.py',
      true,
      true,
    ],
    [
      'Можешь на питоне написать мини игру? файлик создай в ~/main-game-life.py',
      '~/main-game-life.py',
      true,
      true,
    ],
    ['Создай игру «Жизнь» в `~/game-of-life.py`', '~/game-of-life.py', true, true],
    ['Создай скрипт в ~/Desktop/таймер.py.', '~/Desktop/таймер.py', true, true],
    ['Создай /Users/demo/my-code/run.mjs', '/Users/demo/my-code/run.mjs', true, true],
    ['Please create /home/demo/x.js', '/home/demo/x.js', true, true],
    ['Создайте, пожалуйста, файл hello.txt', 'hello.txt', true, false],
    ['Создай файл main.py, но не запускай', 'main.py', true, false],
    ['Создай файл app.py и не показывай мне код', 'app.py', true, true],
    ['Напиши программу, не выводя код в чат', 'main.py', false, true],
    ['Напиши программу без вывода кода в чат, но не запускай', 'main.py', false, false],
    ['Напиши программу на питоне', 'main.py', false, true],
    ['Can you write a Python game?', 'main.py', false, true],
    ['Сделай сайт с таймером', 'index.html', false, false],
    ['Напиши скрипт на JavaScript без запуска', 'main.js', false, false],
  ])
    assert.deepEqual(actionIntent(question), { name, explicit, operation: 'create', run }, question)
})

test('follow-ups can only use the named file or the current authorized file', () => {
  for (const [question, name, operation, run] of [
    ['А теперь добавь кнопку', '', 'edit', true],
    ['Исправь код', '', 'edit', true],
    ['Исправь ошибку, не работает', '', 'edit', true],
    ['Исправь ошибку', '', 'edit', true],
    ['добавь кнопку', '', 'edit', true],
    ['Поправь этот код без запуска', '', 'edit', false],
    ['Измени ~/Desktop/hello.js', '~/Desktop/hello.js', 'edit', true],
    ['Обнови текст в notes.md', 'notes.md', 'edit', false],
    ['Запусти и проверь', '', 'run', true],
    ['А ты можешь запустить файл ~/Desktop/demo.py?', '~/Desktop/demo.py', 'run', true],
    ['Запусти', '', 'run', true],
    ['Проверь запуск', '', 'run', true],
    ['запусти эту игру.', '', 'run', true],
    ['run script foo.py', 'foo.py', 'run', true],
  ])
    assert.deepEqual(actionIntent(question), { name, explicit: !!name, operation, run }, question)
})

test('discussion, denials, pasted commands and ambiguous or unsafe paths grant no action', () => {
  for (const question of [
    null,
    '',
    'Что такое Python?',
    'Как мне создать программу?',
    'Расскажи, как создать файл hello.py',
    'Покажи код',
    'Напиши программу и покажи код',
    'Напиши программу, только код',
    'Создай пример в чате',
    'Объясни как запустить файл foo.py',
    'Не создавай файл hello.py',
    'Напиши программу, но файл не создавай',
    'Напиши программу тренировок',
    'Напиши что такое Node.js',
    'Напиши, как работает hello.py',
    'Создай файл «my game.py»',
    'Создал программу hello.py, что дальше?',
    'Создай файл без сохранения test.py',
    'Напиши программу и выведи код в чат',
    'Write a program and show the code',
    'Исправь',
    'Запусти команду ls',
    'Запусти install.sh',
    'Запусти foo.py && bar',
    'Создай файл ../hello.py',
    'Создай ~/.ssh/config.py',
    'Создай ~/dir/../hello.py',
    'Создай ~/Library/demo.py',
    'Создай программу в /tmp/app.py',
    'Создай файл /etc/config.json',
    'Создай /home/app.py',
    'Создай заготовку в ./app.py',
    'Создай игру в /tmp/ и назови start.py',
    'Создай файл https://example.org/a.py',
    'Создай файл ~/a.py и b.txt',
    'Напиши программу в .env',
    'Создай файл в ~/Desktop/.hidden/name.py',
    'Создай файл из этого кода: ```python\nprint(1)\n```',
  ])
    assert.equal(actionIntent(question), undefined, question)
})
