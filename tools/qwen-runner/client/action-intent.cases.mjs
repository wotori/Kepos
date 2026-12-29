import assert from 'node:assert/strict'

// Shared by the standalone host tests and the native language adapter.
export function instructionCases(test, actionIntent) {
  test('the quickstart authorizes one replacement without granting a launch', () => {
    const created = actionIntent('Создай demo.py с выводом числа 42, не запускай')
    assert.deepEqual(created, { name: 'demo.py', explicit: true, operation: 'create', run: false })
    assert.deepEqual(actionIntent('Замени 42 на 43, не запускай'), {
      name: '',
      explicit: false,
      operation: 'edit',
      run: false,
    })
    assert.equal(actionIntent('Replace 42 with 43 in demo.py')?.operation, 'edit')
    assert.equal(actionIntent('Не заменяй 42 на 43'), undefined)
    assert.equal(actionIntent('Как заменить 42 на 43?'), undefined)
  })

  test('a function input constraint is distinct from a prohibition on file operations', () => {
    const create = 'Создай файл demo.py. Реализуй функцию rotate(values, k). '
    const contract = 'Не изменяй исходный список.'
    assert.deepEqual(actionIntent(create + contract), {
      name: 'demo.py',
      explicit: true,
      operation: 'create',
      run: true,
    })
    assert.equal(actionIntent(create + 'Не меняй входной массив. Не запускай.')?.run, false)
    for (const request of [
      create + 'Не изменяй исходный файл.',
      create + 'Не изменяй исходный список и файл.',
      create + contract + ' Ничего не сохраняй.',
      create + contract + ' Только код.',
      'Создай demo.py. ' + contract,
      'Исправь demo.py. Реализуй функцию rotate(values, k). ' + contract,
      'Создай функцию rotate(values, k). ' + contract,
    ])
      assert.equal(actionIntent(request), undefined, request)
  })

  const failure = [
    'Last login: Mon Dec 28 09:15:11 on ttys000',
    '➜  ~ python3 ~/viewer.py',
    'Traceback (most recent call last):',
    '  File "/Users/demo/viewer.py", line 143, in <module>',
    '    curses.wrapper(main)',
    '  File "/Applications/Python.framework/Versions/3.9/lib/python3.9/curses/__init__.py", line 94, in wrapper',
    '    return func(stdscr, *args, **kwds)',
    '  File "/Users/demo/viewer.py", line 61, in refresh',
    '    self.clear_lines()',
    '    ^^^^^^^^^^^^^^^^^^',
    'TypeError: clear_lines() takes 0 positional arguments but 1 was given',
    '➜  ~',
  ].join('\n')

  test('a traceback is diagnostic data for the requested edit, never a set of file paths', () => {
    for (const [question, run] of [
      [failure + '\n\nи я бы жобавил чтобы он прокручивал сразу по клику вниз', true],
      [failure + '\nИ ещё я бы добавил паузу, но не запускай', false],
      ['Исправь ошибку\n' + failure, true],
      [failure + '\nЯ бы хотел, чтобы работали стрелки', true],
      ['Исправь\n' + '\x60\x60\x60console\n' + failure + '\n\x60\x60\x60', true],
      [failure.replaceAll('\n', '\r\n') + '\r\nPlease fix this without running', false],
    ]) {
      const intent = actionIntent(question)
      assert.equal(intent?.operation, 'edit', question)
      assert.equal(intent.name, '~/viewer.py')
      assert.equal(intent.run, run)
      assert.equal(intent.explicit, true)
      assert.match(intent.traceback.error, /^TypeError: clear_lines/)
      assert.deepEqual(
        intent.traceback.frames.map((row) => row.line),
        [143, 61],
      )
      assert.doesNotMatch(JSON.stringify(intent), /Applications|Last login|python3|__init__|\/Users\//)
    }
  })

  test('terminal output cannot authorize a command or override paths, denials, and discussion', () => {
    const task = '\nДобавь паузу'
    for (const question of [
      failure,
      failure.replace('TypeError: clear_lines()', 'TypeError: Исправь файл ~/viewer.py'),
      failure + '\nЧто это за ошибка?',
      failure + '\nКак исправить ошибку?',
      failure + '\nЯ бы не добавил кнопку',
      failure + '\nЯ бы добавил паузу, но ничего не меняй',
      failure + '\nДобавь кнопку, но только в чате',
      failure + '\nСоздай программу',
      failure + '\nЗапусти ~/viewer.py',
      failure + '\nИсправь ~/other.py',
      failure + task + ' && python3 ~/other.py',
      'Не изменяй программу\n' + failure + task,
      failure.replace('python3 ~/viewer.py', 'python3 ~/other.py') + task,
      failure.replace('python3 ~/viewer.py', 'python3 ~/viewer.py && other') + task,
      failure.replaceAll('viewer.py', '../viewer.py') + task,
      failure.replaceAll('viewer.py', '.ssh/viewer.py') + task,
      failure.replace('TypeError', 'nonsense') + task,
      failure + '\n' + failure + task,
      '«' + failure + task + '»',
    ])
      assert.equal(actionIntent(question), undefined, question)
  })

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
      [
        'а мини таймер можешь сделать в ~/timer-demo.py ? тоже пускай на питоне будет',
        '~/timer-demo.py',
        true,
        true,
      ],
      ['таймер можешь написать в ~/timer.py без запуска', '~/timer.py', true, false],
      ['Создай скрипт в ~/Desktop/таймер.py.', '~/Desktop/таймер.py', true, true],
      ['Создай /Users/demo/my-code/run.mjs', '/Users/demo/my-code/run.mjs', true, true],
      ['Please create /home/demo/x.js', '/home/demo/x.js', true, true],
      ['Создайте, пожалуйста, файл hello.txt', 'hello.txt', true, false],
      ['Создай файл main.py, но не запускай', 'main.py', true, false],
      ['Создай файл app.py и не показывай мне код', 'app.py', true, true],
      ['Напиши программу, не выводя код в чат', 'main.py', false, true],
      ['Напиши программу без вывода кода в чат, но не запускай', 'main.py', false, false],
      ['Напиши программу на питоне', 'main.py', false, true],
      ['Напиши змейку на питоне', 'main.py', false, true],
      [
        'напиши мне мини змейку на питоне без зависимостей чтобы можно было в терминале прямо поиграть',
        'main.py',
        false,
        true,
      ],
      ['Напиши в терминале простую змейку на Python', 'main.py', false, true],
      ['Создай файл пример.py', 'пример.py', true, true],
      ['Можешь на Python написать терминальную змейку без запуска?', 'main.py', false, false],
      ['Напиши консольную змейку на Python с управлением W/A/S/D', 'main.py', false, true],
      ['Write Snake in Python for the terminal', 'main.py', false, true],
      ['Can you write a Python game?', 'main.py', false, true],
      ['Сделай сайт с таймером', 'index.html', false, false],
      ['Напиши скрипт на JavaScript без запуска', 'main.js', false, false],
    ])
      assert.deepEqual(actionIntent(question), { name, explicit, operation: 'create', run }, question)
  })

  test('follow-ups can only use the named file or the current authorized file', () => {
    for (const [question, name, operation, run] of [
      ['А теперь добавь кнопку', '', 'edit', true],
      ['А можешь, пожалуйста, доработать программу и добавить паузу?', '', 'edit', true],
      ['Давай ещё добавим счёт', '', 'edit', true],
      ['Давай еще улучшим игру, но не запускай', '', 'edit', false],
      ['Теперь, пожалуйста, улучши эту змейку без кода в чате', '', 'edit', true],
      ['Можешь поменять цвет змейки?', '', 'edit', true],
      ['Сделай чтобы в игре появился счёт', '', 'edit', true],
      ['Сделай, пожалуйста, так, чтобы пробел ставил игру на паузу', '', 'edit', true],
      ['Давайте ещё сделаем так, чтобы яблок было два', '', 'edit', true],
      ['Сделай игру интереснее', '', 'edit', true],
      ['Добавь управление W/A/S/D', '', 'edit', true],
      ['Добавь управление на W/A/S/D в ~/snake.py, не выводи код в чат', '~/snake.py', 'edit', true],
      ['Could you please improve the game?', '', 'edit', true],
      ["Let's add W/A/S/D controls", '', 'edit', true],
      ['Make it so that space pauses the game', '', 'edit', true],
      ['Please make the game faster', '', 'edit', true],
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

  test('a launch probe grants one edit only if the selected program actually fails', () => {
    for (const [question, name] of [
      ['Проверь запуск demo.py и если он падает, исправь и проверь ещё раз', 'demo.py'],
      ['Запусти demo.py, если будет ошибка — исправь её', 'demo.py'],
      ['Сначала проверь запуск demo.py, а если он не работает, исправь его и запусти снова', 'demo.py'],
      ['Проверь запуск и исправь ошибки, если они есть', ''],
      ['Проверь demo.py и если есть ошибки, исправь их', 'demo.py'],
      ['Run demo.py and fix it if it fails', 'demo.py'],
      ['Запусти demo.py и исправь его, только если он падает', 'demo.py'],
      ['Run demo.py and fix it only if it fails', 'demo.py'],
      [
        'А можешь, пожалуйста, проверить запуск \x60таймер.py\x60 и, если он упадёт, исправить его?',
        'таймер.py',
      ],
      [
        'Пожалуйста, запустите файл «~/Desktop/foo.js» и исправьте ошибку, если она есть.',
        '~/Desktop/foo.js',
      ],
      ['Проверь, пожалуйста, этот файл и если есть ошибка, то исправь её', ''],
      ['Проверь запуск этой программы, если она не запускается — почини её, пожалуйста!', ''],
      ['Запусти его и исправь, если он падает', ''],
      ['First run the script ~/demo.mjs, and if it fails, fix it and run it again!', '~/demo.mjs'],
      ['Could you please run this program and fix it if it crashes?', ''],
    ])
      assert.deepEqual(
        actionIntent(question),
        { operation: 'edit', name, explicit: !!name, run: true, condition: 'on_failure' },
        question,
      )
  })

  test('a condition cannot grant access from denials, examples, logs or unrelated clauses', () => {
    const task = 'Проверь запуск demo.py и если он падает, исправь его'
    for (const question of [
      'Пример: ' + task,
      'Как мне попросить: ' + task + '?',
      'Не изменяй программу. ' + task,
      'Не запускай, но ' + task,
      '«' + task + '»',
      '> ' + task,
      'Проверь запуск «demo.py и если он падает, исправь его»',
      'Запусти demo.py, «если будет ошибка — исправь её»',
      task + ', но ничего не меняй',
      task + ', не запускай',
      task + ' только в чате',
      task + ' и объясни причину',
      task + ' и добавь паузу',
      task + ' && rm foo',
      task + '; запусти',
      task + '\n' + failure,
      failure + '\n' + task.replace('demo.py', '~/viewer.py'),
      'Проверь запуск demo.py\nи если он падает, исправь его',
      'Проверь запуск demo.py и если он работает, исправь',
      'Проверь запуск demo.py и если он не падает, исправь',
      'Проверь запуск demo.py и если есть ошибки, не исправляй их',
      'Запусти demo.py и исправь его, если он медленный',
      'Проверь запуск demo.py и исправь его, если они есть',
      'Проверь это и если нужно, исправь',
      'Проверь и если есть ошибки, исправь',
      'Запусти demo.py и исправь, если не получится сделать иначе',
      'Запусти demo.py и если есть ошибки, исправь их или создай новый файл',
      'Запусти demo.py, если будет ошибка — исправь её без записи',
      'Проверь запуск demo.py, если ошибка в другом файле — исправь её',
      'Проверь запуск и если он не работает, исправь demo.py',
      'Проверь demo.py и если есть ошибки, исправь other.py',
      'Запусти demo.py и если он падает, исправь и проверь запуск demo.py',
      'Проверь запуск demo.py и second.py, если есть ошибки, исправь их',
      'Run demo.py and fix it if it succeeds',
      'Run demo.py and fix it if needed',
      'Run demo.py and fix it if it fails or hangs',
      'Run demo.py and fix it if it fails, do not edit any files',
      'Run example.py and if it fails, fix it and run foo.py again',
      'Run it and fix it if demo.py fails',
      ...[
        'demo.txt',
        'demo.sh',
        'demo.ts',
        'demo.py.bak',
        '~/Library/demo.py',
        '../demo.py',
        '/tmp/demo.py',
        '~/.ssh/demo.py',
        '~/docs/../demo.py',
        'https://x.io/demo.py',
        'demo.py --help',
        'demo.py; ls',
        'demo.py | cat',
        'python demo.py',
        '"my app.py"',
        'пример demo.py',
        'demo.py и demo.py',
      ].map((file) => task.replace('demo.py', file)),
    ])
      assert.equal(actionIntent(question), undefined, question)

    assert.deepEqual(actionIntent('Запусти if.py'), {
      name: 'if.py',
      operation: 'run',
      run: true,
      explicit: true,
    })
  })

  test('a condition on editing or running is never implicit permission to probe or edit', () => {
    for (const question of [
      'Исправь demo.py, только если он падает',
      'Исправь demo.py если он не запускается',
      'Fix demo.py if it fails',
      'Fix demo.py if(it fails)',
      'Fix demo.py when it crashes',
      'Исправь demo.py, только если…',
      'Можно поправить demo.js, если он не работает?',
      'Давай исправим ошибку, если она есть',
      'Почини этот файл, если будут ошибки и скажи, как запустить',
      'Замени 42 на 43 в demo.py, если он падает.',
      'Замени 42 на 43, только если это безопасно',
      'Измени demo.py, только если это безопасно',
      'Обнови этот файл, лишь если это возможно',
      'Edit this file only if you have permission',
      'Исправь demo.py только при сбое',
      'Исправь demo.py в случае ошибки',
      'Исправь demo.py, если нужно, и запусти',
      'Fix it only when necessary',
      'Fix demo.py unless it works',
      'Запусти demo.py только если он падает, исправь его',
      'Проверь запуск demo.py, только если он падает, исправь',
      'Проверь запуск demo.py и исправь его, только если падает other.py',
      'Run demo.py only if it fails, then fix it',
      'Запусти demo.py и исправь только если он падает, но не запускай',
      'Напиши скрипт demo.py и запусти только если он работает',
      'Добавь паузу в demo.py, не запускай его, если он падает',
      'Создай demo.py и если будет ошибка, исправь',
      'Добавь кнопку, если тест провалится, исправь demo.py',
      'Исправь ошибку только если падает\n' + failure,
    ])
      assert.equal(actionIntent(question), undefined, question)

    for (const question of [
      'Добавь паузу, если нажата клавиша P',
      'Сделай так, чтобы если нажать P, игра остановилась',
      'Добавь паузу, только если нажата клавиша P',
      'Add a pause if P is pressed',
    ])
      assert.deepEqual(actionIntent(question), { name: '', explicit: false, operation: 'edit', run: true })
  })

  test('a trailing reply preference preserves the authority of the action alone', () => {
    for (const [instruction, suffix, reply] of [
      ['Добавь паузу', ' и скажи, как запустить', 'launch'],
      ['Добавь паузу', ' и дай команду запуска', 'launch'],
      ['Добавь паузу', ' и покажи команду запуска', 'launch'],
      ['Создай скрипт demo.py', ' и объясни, как запустить', 'launch'],
      ['Создай demo.py', ' и расскажи, как он работает', 'overview'],
      ['Исправь ошибку в demo.py', ' и объясни причину', 'cause'],
      ['Можешь написать программу без запуска', ', и скажи, как её запустить?', 'launch'],
      ['Создайте файл hello.txt', ' и объясните, как это работает, пожалуйста.', 'overview'],
      ['Добавь паузу, но не запускай', ' и покажи команду для запуска', 'launch'],
      ['Добавь паузу в `demo.py`', ' и покажи команду запуска', 'launch'],
      ['Создай скрипт в ~/Desktop/таймер.py', ' и расскажи как его запустить!', 'launch'],
    ]) {
      const base = actionIntent(instruction)
      assert.ok(base, instruction)
      assert.deepEqual(
        actionIntent(instruction + suffix),
        { ...base, instruction, reply },
        instruction + suffix,
      )
    }
  })

  test('a requested explanation does not change the traceback destination or grant a launch', () => {
    const intent = actionIntent(failure + '\nИсправь и объясни причину ошибки')
    assert.deepEqual(intent, { ...actionIntent(failure + '\nИсправь'), reply: 'cause' })
    assert.equal(intent.instruction, 'Исправь ошибку')
    assert.equal(actionIntent(failure + '\nДобавь паузу без запуска и скажи, как запустить').run, false)
    assert.equal(actionIntent(failure + '\nИсправь ~/other.py и объясни причину'), undefined)
    assert.equal(actionIntent(failure + '\nСоздай программу и покажи команду запуска'), undefined)
    assert.equal(actionIntent(failure.replace('clear_lines() takes', 'исправь и объясни причину')), undefined)
  })

  test('an explanation alone, an unsafe action, or additional instructions cannot be a reply preference', () => {
    for (const question of [
      'Расскажи, как он работает',
      'Покажи команду запуска',
      'Объясни, как запустить demo.py',
      'Исправь и объясни причину',
      'Запусти demo.py и скажи, как запустить',
      'Не изменяй demo.py и объясни причину',
      'Добавь паузу без изменения файла и покажи команду запуска',
      'Добавь паузу только в чате и скажи, как запустить',
      'Создай пример и расскажи, как он работает',
      'Создай файл ../demo.py и объясни, как запустить',
      'Создай demo.py и other.py и расскажи, как он работает',
      '«Создай demo.py» и объясни, как запустить',
      '«Создай demo.py и объясни, как запустить»',
      'Напиши «Создай demo.py и объясни причину',
      'Напиши “Создай demo.py” и объясни причину',
      'Создай demo.py и скажи, как запустить other.py',
      'Создай demo.py и объясни, как запустить, но не создавай файл',
      'Создай demo.py и дай команду запуска && python3 other.py',
      'Создай demo.py и дай команду запуска, затем запусти',
      'Создай demo.py и покажи код',
      'Создай demo.py и объясни причину и скажи, как запустить',
      'Создай demo.py; запусти ls и скажи, как запустить',
      'Создай demo.py\nзапусти команду ls и скажи, как запустить',
    ])
      assert.equal(actionIntent(question), undefined, question)
  })

  test('discussion, denials, pasted commands and ambiguous or unsafe paths grant no action', () => {
    for (const question of [
      null,
      '',
      'Что такое Python?',
      'Как таймер можешь сделать в ~/demo.py?',
      'Таймер можешь сделать в ~/demo.py только в чате?',
      'Таймер не можешь сделать в ~/demo.py?',
      '«таймер можешь сделать в ~/demo.py»',
      'Таймер можешь сделать в ~/../demo.py?',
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
      'Напиши про змейку на питоне',
      'Напиши змейку из бумаги',
      'Как доработать программу?',
      'Можешь подсказать, как улучшить змейку?',
      'Можешь доработать программу, но только предложи идеи?',
      'Добавь пример управления в чате',
      'Давай ещё добавим пример',
      'Сделай демонстрацию игры в snake.py',
      'Improve the script in chat',
      'Сделай так, чтобы показать, как добавить паузу',
      'Давай ещё не будем менять игру',
      'Улучши игру без изменения файла',
      'Доработай программу, но ничего не записывай',
      'Could you improve this game without changing any files?',
      'Can you give advice on how to improve the game?',
      'Добавим кнопку?',
      'Давай ещё',
      'Можешь улучшить?',
      'Сделай, чтобы...',
      'Доработай W/A/S/D',
      'Добавь управление W/A/S/D.py',
      'Добавь управление W/A/S/D/secret.py',
      'Добавь управление W/A/S/D в ../snake.py',
      'Добавь управление W/A/S/D в ~/one.py и ~/two.py',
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
}
