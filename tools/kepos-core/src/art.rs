//! Offline art program shared by terminal and GPU clients.
//!
//! A frame is a pure function of (seed, index), so the renderer can pause,
//! seek or redraw without starting an agent or saving any state. Only the
//! mathematical examples are generated. See ART.md for the public-domain editions used for readings.
use serde::Serialize;
#[cfg(feature = "web-host")]
pub(crate) mod collection;
#[cfg(feature = "web-host")]
pub(crate) mod dialogue;
#[cfg(feature = "web-host")]
mod discovery;
#[cfg(feature = "web-host")]
pub mod live;
#[cfg(feature = "web-host")]
mod trail;

pub const DURATION_SECS: u32 = 20;

#[derive(Clone, Debug, Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Card {
    pub topic: String,
    pub title: String,
    pub body: String,
    pub source: String,
    pub accent: u8,
    pub duration_secs: u32,
}

#[cfg(feature = "web-host")]
impl Card {
    pub(crate) fn valid(&self) -> bool {
        self.duration_secs == DURATION_SECS
            && (self.accent as usize) <= SHELVES.len()
            && live::subject(&self.topic).as_ref() == Some(&self.topic)
            && !self.body.trim().is_empty()
            && !self.body.chars().any(|c| c.is_control() && c != '\n')
            && self.body.chars().count()
                <= match self.source.as_str() {
                    "Диалог · локальная модель" => dialogue::MAX_REPLY,
                    "Локальная модель · без проверки" => live::MAX_BODY,
                    _ => 175,
                }
            && [&self.title, &self.source].iter().all(|s| {
                !s.trim().is_empty()
                    && s.chars().count() <= 175
                    && !s.chars().any(|c| c.is_control() && c != '\n')
            })
            && !self.title.contains('\n')
            && !self.source.contains('\n')
    }
}

struct Entry {
    title: &'static str,
    body: &'static str,
    source: &'static str,
}

// Each editorial entry has a corresponding source in ART.md. Keep the
// repertoire within the shared terminal and GPU glyph set.
const PHILOSOPHY: &[Entry] = &[
    Entry {
        title: "Сад Эпикура",
        body: "Что даёт мудрость для счастливой жизни? Главным из её даров Эпикур считал дружбу.",
        source: "Эпикур · Главные мысли, XXVII",
    },
    Entry {
        title: "Рождение мысли",
        body: "Сократ сравнивает себя с повитухой. Вопросами он помогает собеседнику родить мысль, а потом вместе с ним проверяет, верна ли она.",
        source: "Платон · Теэтет, 150b-150c",
    },
    Entry {
        title: "Лира и мужество",
        body: "Как научиться играть на лире? Играть. Аристотель так же объяснял, как воспитать мужество в себе. Для этого нужны мужественные поступки.",
        source: "Аристотель · Никомахова этика, II",
    },
    Entry {
        title: "Ступица",
        body: "Тридцать спиц сходятся в ступице. А где место для оси? Колесо служит нам благодаря пустоте, которую спицы оставляют в центре.",
        source: "Лао-цзы · Дао дэ цзин, 11",
    },
    Entry {
        title: "Два несчастья",
        body: "Сенека предлагает проверить тревогу. Что мучит тебя в эту минуту? А какая часть беды случилась пока только в воображении?",
        source: "Сенека · Письма к Луцилию, XIII",
    },
    Entry {
        title: "Куда уехать на час",
        body: "Кто-то ищет уединения у моря, кто-то в горах. Марк Аврелий напоминает себе о месте, куда можно уйти даже в толпе, — о собственных мыслях.",
        source: "Марк Аврелий · Размышления, IV, 3",
    },
    Entry {
        title: "Философ за ужином",
        body: "Как показать за ужином, что ты философ? Эпиктет советует обойтись без речи о застольных манерах. Пусть за тебя скажет то, как ты ешь.",
        source: "Эпиктет · Энхиридион, 46",
    },
    Entry {
        title: "Сон бабочки",
        body: "Чжуан Чжоу приснилось, что он бабочка. Проснувшись, он задумался, не снится ли сейчас бабочке, что она Чжуан Чжоу.",
        source: "Чжуан-цзы · Глава II",
    },
    Entry {
        title: "Мыслящий тростник",
        body: "Паскаль сравнивает человека с тростником. Вселенная легко его сломает, но лишь один из них понимает, что произошло.",
        source: "Б. Паскаль · Мысли, 347",
    },
];

const MUSIC: &[Entry] = &[
    Entry {
        title: "Два пульса в секунду",
        body: "Если одновременно звучат тоны 440 и 442 Гц, громкость пульсирует дважды в секунду. Частота этих биений равна разности частот двух тонов.",
        source: "OpenStax · University Physics, 17.6",
    },
    Entry {
        title: "Шаг в полтона",
        body: "В равномерной темперации октаву делят на 12 полутонов. С каждым шагом вверх частота умножается примерно на 1,05946. За октаву она удваивается.",
        source: "LibreTexts · Understanding Sound, 2.4",
    },
    Entry {
        title: "Половина струны",
        body: "Прижмите струну точно посередине. Если натяжение не изменилось, основная частота её звучащей половины удвоится. Это целая октава.",
        source: "Калифорнийский университет · 44.18",
    },
];

const HISTORY: &[Entry] = &[
    Entry {
        title: "Один указ, три письма",
        body: "На Розеттском камне один указ высекли тремя видами письма. Сопоставление греческого текста и египетских надписей помогло прочитать иероглифы.",
        source: "Британский музей · Розеттский камень",
    },
    Entry {
        title: "Две даты июля и августа",
        body: "Декларацию независимости США приняли 4 июля 1776 года. На пергаментном экземпляре подписи начали ставить почти месяц спустя, 2 августа.",
        source: "Национальный архив США",
    },
    Entry {
        title: "Паутина для всех",
        body: "30 апреля 1993 года ЦЕРН передал программное обеспечение Всемирной паутины в общественное достояние.",
        source: "ЦЕРН · Рождение Всемирной паутины",
    },
];

const POETRY: &[Entry] = &[
    Entry {
        title: "Пророк",
        body: "И внял я неба содроганье,\nИ горний ангелов полет,\nИ гад морских подводный ход,\nИ дольней лозы прозябанье.",
        source: "А. С. Пушкин · 1826",
    },
    Entry {
        title: "Фауст · Мефистофель",
        body: "Суха, мой друг, теория везде,\nА древо жизни пышно зеленеет!",
        source: "И. В. Гёте · перевод Н. А. Холодковского",
    },
    Entry {
        title: "Сонет 66",
        body: "Всем этим утомлен, я бредил бы могилой,\nКогда бы не пришлось тогда проститься с милой.",
        source: "У. Шекспир · перевод Н. В. Гербеля",
    },
    Entry {
        title: "Невыразимое",
        body: "Она рассыпала повсюду красоту\nИ разновидное с единством согласила!",
        source: "В. А. Жуковский",
    },
    Entry {
        title: "Творчество",
        body: "Полусонно чертят звуки\nВ звонко-звучной тишине.",
        source: "В. Я. Брюсов",
    },
    Entry {
        title: "Поэту",
        body: "Ты царь: живи один. Дорогою свободной\nИди, куда влечет тебя свободный ум,",
        source: "А. С. Пушкин · 1830",
    },
    Entry {
        title: "Ты, уцелевший в сердце нищем…",
        body: "Сойди к избраннице ты снова,\nО роковая благодать!",
        source: "К. К. Павлова",
    },
    Entry {
        title: "Парус",
        body: "А он, мятежный, просит бури,\nКак будто в бурях есть покой!",
        source: "М. Ю. Лермонтов",
    },
    Entry {
        title: "Нам не дано предугадать…",
        body: "Нам не дано предугадать\nКак слово наше отзовётся —\nИ нам сочувствие даётся,\nКак нам даётся благодать…",
        source: "Ф. И. Тютчев",
    },
    Entry {
        title: "Ларчик",
        body: "И, как открыть его, никак не догадался:\nА Ларчик просто открывался.",
        source: "И. А. Крылов",
    },
    Entry {
        title: "Эхо",
        body: "Тебе ж нет отзыва… Таков\nИ ты, поэт!",
        source: "А. С. Пушкин · 1831",
    },
    Entry {
        title: "Милый друг, иль ты не видишь…",
        body: "Милый друг, иль ты не чуешь,\nЧто одно на целом свете —\nТолько то, что сердце к сердцу\nГоворит в немом привете?",
        source: "В. С. Соловьёв",
    },
    Entry {
        title: "Река времён…",
        body: "Река времён в своём стремленьи\nУносит все дела людей",
        source: "Г. Р. Державин",
    },
    Entry {
        title: "Одним толчком…",
        body: "Одним толчком согнать ладью живую\nС наглаженных отливами песков,\nОдной волной подняться в жизнь иную,\nУчуять ветр с цветущих берегов,",
        source: "А. А. Фет",
    },
    Entry {
        title: "С чужой стороны",
        body: "На севере мрачном, на дикой скале\nКедр одинокий под снегом белеет,\nИ сладко заснул он в инистой мгле,\nИ сон его вьюга лелеет.",
        source: "Г. Гейне · перевод Ф. И. Тютчева",
    },
    Entry {
        title: "Осень",
        body: "И мысли в голове волнуются в отваге,\nИ рифмы лёгкие навстречу им бегут,",
        source: "А. С. Пушкин · 1833",
    },
    Entry {
        title: "Ночь, улица, фонарь, аптека",
        body: "Живи еще хоть четверть века —\nВсё будет так. Исхода нет.",
        source: "А. А. Блок",
    },
    Entry {
        title: "Мой дар убог…",
        body: "И как нашёл я друга в поколеньи,\nЧитателя найду в потомстве я.",
        source: "Е. А. Баратынский",
    },
    Entry {
        title: "Элегия",
        body: "Я лиру посвятил народу своему.\nБыть может, я умру неведомый ему,\nНо я ему служил — и сердцем я спокоен…",
        source: "Н. А. Некрасов",
    },
    Entry {
        title: "Ад · Фортуна",
        body: "Ваш разум ей не пресечет дороги:\nОна провидит, правит, судит свет,\nКак сферами другие правят боги.",
        source: "Данте Алигьери · перевод Д. Е. Мина",
    },
];

const CULTURE: &[Entry] = &[
    Entry {
        title: "Цвет ушедшего времени",
        body: "Посмотрите на стены и двери в Спальне Ван Гога. Сейчас они кажутся голубыми. Когда художник закончил картину, они были фиолетовыми.",
        source: "Музей Ван Гога · Амстердам",
    },
    Entry {
        title: "Студент",
        body: "И ему казалось, что он только что видел оба конца этой цепи: дотронулся до одного конца, как дрогнул другой.",
        source: "А. П. Чехов · проза",
    },
    Entry {
        title: "За волной",
        body: "Под гребнем Большой волны Хокусая виден маленький треугольник. Это гора Фудзи. Издали её снежная вершина похожа на ещё одну волну.",
        source: "Метрополитен-музей · Хокусай",
    },
    Entry {
        title: "Белые ночи",
        body: "Я промечтаю об вас целую ночь, целую неделю, весь год.",
        source: "Ф. М. Достоевский · проза",
    },
    Entry {
        title: "Дерево под краской",
        body: "Основа портрета Моны Лизы — тонкая доска из тополя. Под пейзажем и складками одежды скрыты волокна дерева.",
        source: "Лувр · Леонардо да Винчи",
    },
    Entry {
        title: "Воробей",
        body: "Только ею, только любовью держится и движется жизнь.",
        source: "И. С. Тургенев · стихотворение в прозе",
    },
    Entry {
        title: "Серьга без крючка",
        body: "У девушки Вермеера жемчужина будто висит в воздухе. Художник наметил её белой краской, а крючок вовсе не написал.",
        source: "Маурицхёйс · Ян Вермеер",
    },
    Entry {
        title: "Невский проспект",
        body: "Всё обман, всё мечта, всё не то, чем кажется!",
        source: "Н. В. Гоголь · проза",
    },
];

const SHELVES: &[(&str, &[Entry])] = &[
    ("Философия", PHILOSOPHY),
    ("Музыка", MUSIC),
    ("История", HISTORY),
    ("Поэзия", POETRY),
    ("Культура", CULTURE),
];

pub const TOPIC_COUNT: u32 = SHELVES.len() as u32 + 1;

/// One full rotation visits every topic once. A shelf plays through all
/// of its entries before repeating. The same seed gives both clients the
/// same sequence, including the numeric examples.
pub fn card(seed: u32, index: u32) -> Card {
    let period = TOPIC_COUNT;
    let accent = ((seed % period + index % period) % period) as u8;
    let round = index / period;
    let offset = seed ^ 42;
    let (topic, title, body, source) = if let Some(&(topic, entries)) = SHELVES.get(accent as usize)
    {
        // Mix small terminal seeds too. A coprime stride visits each entry
        // once and keeps the evenly spaced Pushkin excerpts apart.
        let start = offset
            .wrapping_mul(0x9e37_79b9)
            .rotate_left(u32::from(accent) * 5);
        let count = entries.len() as u64;
        let mut step = u64::from(start >> 16) % count + 1;
        while gcd(step, count) != 1 {
            step -= 1;
        }
        let i = (u64::from(start) + u64::from(round) * step) % count;
        let entry = &entries[i as usize];
        (topic, entry.title, entry.body.to_owned(), entry.source)
    } else {
        let (title, body) = equation(offset, round);
        ("Математика", title, body, "Kepos · генератор уравнений")
    };
    Card {
        topic: topic.into(),
        title: title.into(),
        body,
        source: source.into(),
        accent,
        duration_secs: DURATION_SECS,
    }
}

fn gcd(mut a: u64, mut b: u64) -> u64 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

// Construct the problem from known solutions. Small positive values keep
// the arithmetic readable and all intermediate products in range.
fn equation(offset: u32, round: u32) -> (&'static str, String) {
    let n = offset.wrapping_add(round.wrapping_mul(2_654_435_761));
    let a = 2 + n % 17;
    let b = a + 1 + (n / 17) % 9;
    match (offset % 4 + round % 4) % 4 {
        0 => (
            "Два корня",
            format!(
                "x^2 - {}x + {} = 0\n\nx = {a}   или   x = {b}",
                a + b,
                a * b
            ),
        ),
        1 => (
            "Прямоугольный треугольник",
            format!(
                "{}^2 + {}^2 = c^2\n\nc = {}",
                b * b - a * a,
                2 * a * b,
                a * a + b * b
            ),
        ),
        2 => ("Степени двойки", format!("2^x = {}\n\nx = {a}", 1_u32 << a)),
        _ => (
            "Сумма и разность",
            format!(
                "x + y = {}\ny - x = {}\n\nx = {a}   ·   y = {b}",
                a + b,
                b - a
            ),
        ),
    }
}
