# Kepos Art

Визуализатор получает текст, тему и время показа от одного модуля [art.rs](src/art.rs).
Сцена меняется раз в 20 секунд. На каждом круге встречаются все шесть тем.
Сначала показываются все материалы одной темы, по одному за круг, затем они
начинают повторяться. В подборке 12 коротких заметок, четыре поэтических
фрагмента и четыре вида задач с меняющимися числами.

## Запуск из репозитория

| Команда | Результат |
| --- | --- |
| `make kepos-art` | Терминал с анимациями Kepos Arcade |
| `make kepos-art-gpu` | Нативное окно Plasma Reactor |
| `make kepos-art-card ART_SEED=42 ART_INDEX=3` | Одна карточка в JSON, без открытия окна |

Передайте `ART_SEED=42` любой из первых двух команд, чтобы начать с Сада Эпикура.
На одном и том же выпуске ядра эта последовательность совпадает в обоих клиентах.
Синхронизации часов между процессами нет. Пробел останавливает и возобновляет
показ, стрелки влево и вправо перелистывают, Esc закрывает окно.

Ядро не читает историю и не обращается к модели. Интернет может понадобиться
для первой установки зависимостей. Для терминального показа из исходников
нужны Python 3.9+ с curses, UTF-8 и собранный бинарник в
`tools/kepos-core/target/release`. Один установленный пакет Python не содержит
этот бинарник. Для проверки видимости текста на разных темах используйте
`python3 dev_console.py --art --art-seed 42 --duration 60`.

## Подключить свой экран

В Rust достаточно подключить библиотеку по пути, как в [основной инструкции](README.md).
Вызывайте `card` при переходе к новой карточке. Перерисовкой, цветами
и анимацией управляет клиент. Заново получать текст для каждого кадра не нужно.

```rust
use kepos_core::art::{card, DURATION_SECS};

let seed = 42;
let elapsed_seconds = 60;
let current = card(seed, elapsed_seconds / DURATION_SECS);
assert_eq!(current.topic, "Поэзия");
println!("{}\n{}\n{}", current.title, current.body, current.source);
```

Другой язык может вызвать локальный процесс `kepos-core art 42 3`.
Оба аргумента — целые числа от 0 до 4 294 967 295. Нумерация карточек начинается
с нуля. Ошибка аргументов завершает процесс с ненулевым кодом. При успехе
в stdout приходит одна строка JSON в UTF-8.

```json
{
  "topic": "Поэзия",
  "title": "О сколько нам открытий…",
  "body": "О сколько нам открытий чудных\nГотовят просвещенья дух",
  "source": "А. С. Пушкин · 1829",
  "accent": 3,
  "durationSecs": 20
}
```

Сохраняйте вёрстку строк в стихах. Значение `accent` позволяет выбрать
визуализацию без разбора строки `topic`. Отображайте `source` рядом с текстом.
Стили не несут сведений о загрузке процессора, агента или модели.

| Акцент | Тема | Источники и способ подготовки |
| --- | --- | --- |
| 0 | Философия | [Эпикур, XXVII](https://classics.mit.edu/Epicurus/princdoc.html) · [Платон, «Теэтет»](https://classics.mit.edu/Plato/theatu.html) · [Аристотель, «Никомахова этика», II](https://classics.mit.edu/Aristotle/nicomachaen.2.ii.html) |
| 1 | Музыка | [Биения](https://openstax.org/books/university-physics-volume-1/pages/17-summary) · [Интервалы и строй](https://phys.libretexts.org/Bookshelves/Waves_and_Acoustics/Understanding_Sound_%28Abbot%29/02%3A_Perception_of_sound/2.04%3A_Musical_intervals_and_temperament) · [Струна и длина](https://web.physics.ucsb.edu/~lecturedemonstrations/Composer/Pages/44.18.html) |
| 2 | История | [Розеттский камень](https://www.britishmuseum.org/sites/default/files/2022-10/Hieroglyphs_unlocking_ancient_Egypt_large_print_guide_The_British_Museum.pdf#page=22) · [Декларация независимости](https://www.archives.gov/milestone-documents/declaration-of-independence) · [ЦЕРН и Всемирная паутина](https://home.cern/science/computing/the-birth-of-the-web/) |
| 3 | Поэзия | Фрагменты А. С. Пушкина из открытых текстов [«О сколько нам открытий чудных…»](https://ru.wikisource.org/wiki/О_сколько_нам_открытий_чудных_%28Пушкин%29), [«Поэту»](https://ru.wikisource.org/wiki/Поэту_%28Пушкин%29), [«Эхо»](https://ru.wikisource.org/wiki/Эхо_%28Пушкин%29), [«Осень»](https://ru.wikisource.org/wiki/Осень_%28Отрывок_—_Пушкин%29) |
| 4 | Культура | [Ван Гог, «Спальня»](https://www.vangoghmuseum.nl/en/collection/s0047V1962) · [Хокусай, «Большая волна»](https://www.metmuseum.org/art/collection/search/45434) · [Леонардо да Винчи, «Мона Лиза»](https://collections.louvre.fr/ark%3A/53355/cl010062370) |
| 5 | Математика | Из целых решений строятся квадратные уравнения, пифагоровы тройки, степени двойки и системы двух линейных уравнений. [Тесты](tests/art.rs) проверяют значения в готовых строках. |

Карточки с фактами изложены своими словами. Чтобы расширить подборку, добавьте
материал в соответствующий массив в `src/art.rs` и ссылку на источник в эту
таблицу. Обновите ожидаемое количество в тесте обхода, затем выполните
`cargo test --locked --test art` из каталога ядра.
