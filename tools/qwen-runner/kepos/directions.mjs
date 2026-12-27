// Small, deterministic suggestions for the library, including trees that have
// never been reflected. Use questions and labels only. Do not infer from replies.
const goals = [
  [
    'Образование',
    /(?:что (?:это|такое|значит|означает)|кто так|как (?:работа|устро|науч|поня|изуч|это)|зачем|объясн|обьясн|расскаж|простыми словами|научи|образован|обуч|изуч|урок|учеб|курс |туториал|объяснение|explain|tutorial|learn|what is|how (?:does|do))/u,
  ],
  [
    'Исследование',
    /(?:исслед|сравн|разниц|отлич|различ|почему|вариант|альтернатив|аналог|гипотез|анализ|причин|влия|эксперимент|какие |что если|чем лучше|разбер|рассмотр|рассужд|research|compare|why |difference)/u,
  ],
  [
    'Проекты',
    /(?:проект|разработ|реализ|прототип|созда|сдела|добав|почин|исправ|баг |дизайн|настро|рефактор|приложени|постро|собра|напиши|помоги|планирован|практика|project|implement|build |create |debug|fix )/u,
  ],
  [
    'Творчество',
    /(?:творче|придум|нарис|сочин|сюжет|сценари|стих|сгенерируй|эскиз|рисунк|иллюстр|creative|draw |design )/u,
  ],
]

const areas = [
  ['Технологии', '', /(?:технолог|техническ|инженер|компьют|ноутбук|смартфон|гаджет|устройств|technology)/u],
  [
    'Электроника',
    'Технологии',
    /(?:электрон|электрич|электротех|напряжен|микросхем|микроконтрол|датчик|передач[аи] сигнал|осциллограф|печатн\p{L}* плат|modbus|модбас|модбус|rs[ \-]?(?:232|422|485)|arduino|raspberry pi|esp32|stm32|(?:^| )(?:uart|iot|gpio|i2c|plc|usb|плк)(?: |$))/u,
  ],
  [
    'Программирование',
    'Технологии',
    /(?:программир|разработк|фреймворк|приложени|баз[аыу] данных|алгоритм|репозитор|сайт|веб |кода |скрипт|компил|python|javascript|typescript|react|sqlite|postgres|github|docker|linux|(?:^| )(?:код|api|sql|rust|git|swift|node js)(?: |$))/u,
  ],
  [
    'Сети и связь',
    'Технологии',
    /(?:протокол|интернет|сетев|маршрутиз|передач[аи] данных|локальн\p{L}* сет|ethernet|wi fi|wifi|tcp|http|mqtt|vpn|bluetooth|tailscale)/u,
  ],
  [
    'Искусственный интеллект',
    'Технологии',
    /(?:искусственн\p{L}* интеллект|нейро(?:сет|нк)|языков\p{L}* модел|локальн\p{L}* модел|машинн\p{L}* обуч|ollama|llama|gemma|qwen|gpt|(?:^| )(?:ии|ai|llm|mlx)(?: |$))/u,
  ],
  ['Наука', '', /(?:наук|научн|science)/u],
  [
    'Математика',
    'Наука',
    /(?:математ|матан|уравнен|интеграл|алгебр|геометр|производн|теорем|исчислен|вероятност|логарифм|матриц|тригонометр|calculus|algebra)/u,
  ],
  ['Физика', 'Наука', /(?:физик|квантов|гравитац|магнитн|термодинамик|механик|космос|фотон|оптик|physics)/u],
  ['Биология', 'Наука', /(?:биолог|растени|организм|генетик|эколог|ботаник|biolog)/u],
  ['Человек и общество', '', /(?:обществ|социолог|социальн|человек|культур|религи|политик)/u],
  [
    'Философия',
    'Человек и общество',
    /(?:философ|смысл жизни|эпикур|стоицизм|платон|сократ|познани|этик[аиу]|philosoph)/u,
  ],
  [
    'Психология',
    'Человек и общество',
    /(?:психолог|отношени|эмоци|мотивац|привычк|внимани|сознани|тревож|семье|семь[яи]|самопознан)/u,
  ],
  ['История', 'Человек и общество', /(?:истори[яич]|античн|средневек|историк|цивилизац)/u],
  [
    'Искусство и дизайн',
    '',
    /(?:искусств[аоу]|дизайн|музык|живопис|рисован|кино|фотограф|литератур|анимаци|компьютерн\p{L}* график|иллюстр|типограф|3d|blender|design)/u,
  ],
  ['Языки', '', /(?:английск|китайск|японск|греческ|французск|перев[ео]д|грамматик|произношени|english)/u],
  [
    'Бизнес и финансы',
    '',
    /(?:бизнес|маркетинг|экономик|финанс|бюджет|инвестиц|продаж|предпринимат|стартап|капитал)/u,
  ],
  ['Быт и здоровье', '', /(?:здоров|питани|трениров|рецепт|спорт|медицин|лечение|ремонт|садовод|бытов)/u],
]

export const purposes = goals.map(([name]) => String(name))
export const subjects = areas.map(([name, parent]) => ({ name: String(name), parent: String(parent) }))

export function classifyTree(chat) {
  const normalize = (text) =>
    text
      .toLowerCase()
      .replaceAll('ё', 'е')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
  const topics = (chat.topics ?? []).flatMap((t) => [
    t.title,
    t.type,
    t.category,
    ...(Array.isArray(t.tags) ? t.tags : []),
  ])
  const parts = [
    chat.title,
    ...chat.branches.map((b) => b.title),
    ...topics,
    ...chat.turns.map((t) => t.question),
  ]
  const source = normalize(parts.filter(Boolean).join(' '))
  return {
    goals: goals.filter(([, rule]) => rule.test(source)).map(([name]) => name),
    areas: areas.filter(([, , rule]) => rule.test(source)).map(([name]) => name),
  }
}

export function validateDirections(input) {
  function list(items, allowed) {
    if (!Array.isArray(items) || items.length > 32) throw Error('directions')
    const labels = new Map()
    for (const item of items) {
      if (typeof item !== 'string') throw Error('directions')
      const name = item.normalize('NFC').trim().replace(/\s+/gu, ' ')
      const key = name.toLowerCase().replaceAll('ё', 'е')
      if (
        !name ||
        name.length > 48 ||
        /\p{C}/u.test(name) ||
        key === 'без области' ||
        (allowed && !allowed.includes(name))
      )
        throw Error('directions')
      if (!labels.has(key)) labels.set(key, subjects.find((s) => s.name.toLowerCase() === key)?.name ?? name)
    }
    return [...labels.values()]
  }
  return { goals: list(input?.goals, purposes), areas: list(input?.areas) }
}
