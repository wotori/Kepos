//! Offline art program shared by terminal and GPU clients.
//!
//! A frame is a pure function of (seed, index), so the renderer can pause,
//! seek or redraw without starting an agent or saving any state. Only the
//! mathematical examples are generated. Poetry is quoted from published texts.
use serde::Serialize;
#[cfg(feature = "web-host")]
pub mod live;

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
            && (SHELVES.iter().any(|(name, _)| self.topic == *name)
                || matches!(
                    self.topic.as_str(),
                    "Математика" | "Открытие" | "За горизонтом"
                ))
            && [&self.title, &self.source, &self.body].iter().all(|s| {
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
        title: "О сколько нам открытий…",
        body: "О сколько нам открытий чудных\nГотовят просвещенья дух",
        source: "А. С. Пушкин · 1829",
    },
    Entry {
        title: "Поэту",
        body: "Ты царь: живи один. Дорогою свободной\nИди, куда влечет тебя свободный ум,",
        source: "А. С. Пушкин · 1830",
    },
    Entry {
        title: "Эхо",
        body: "Тебе ж нет отзыва… Таков\nИ ты, поэт!",
        source: "А. С. Пушкин · 1831",
    },
    Entry {
        title: "Осень",
        body: "И мысли в голове волнуются в отваге,\nИ рифмы лёгкие навстречу им бегут,",
        source: "А. С. Пушкин · 1833",
    },
];

const CULTURE: &[Entry] = &[
    Entry {
        title: "Цвет ушедшего времени",
        body: "Посмотрите на стены и двери в Спальне Ван Гога. Сейчас они кажутся голубыми. Когда художник закончил картину, они были фиолетовыми.",
        source: "Музей Ван Гога · Амстердам",
    },
    Entry {
        title: "За волной",
        body: "Под гребнем Большой волны Хокусая виден маленький треугольник. Это гора Фудзи. Издали её снежная вершина похожа на ещё одну волну.",
        source: "Метрополитен-музей · Хокусай",
    },
    Entry {
        title: "Дерево под краской",
        body: "Основа портрета Моны Лизы — тонкая доска из тополя. Под пейзажем и складками одежды скрыты волокна дерева.",
        source: "Лувр · Леонардо да Винчи",
    },
];

const SHELVES: &[(&str, &[Entry])] = &[
    ("Философия", PHILOSOPHY),
    ("Музыка", MUSIC),
    ("История", HISTORY),
    ("Поэзия", POETRY),
    ("Культура", CULTURE),
];

/// One full rotation visits every topic once. A shelf plays through all
/// of its entries before repeating. The same seed gives both clients the
/// same sequence, including the numeric examples.
pub fn card(seed: u32, index: u32) -> Card {
    let period = SHELVES.len() as u32 + 1;
    let accent = ((seed % period + index % period) % period) as u8;
    let round = index / period;
    let offset = seed ^ 42;
    let (topic, title, body, source) = if let Some(&(topic, entries)) = SHELVES.get(accent as usize)
    {
        let start = offset.rotate_left(u32::from(accent) * 5);
        let i = (u64::from(start) + u64::from(round)) % entries.len() as u64;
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
