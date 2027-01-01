//! Evidence-driven, bounded memory. A lesson summarises a tactic and an
//! observed response. No free-form model text or attributed quote is stored
//! here. The next decision sees its own channel and visible relationships only.
use super::{Action, Companion, Error, Result, Source, View, world::line};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const WINDOW: usize = 8;
const CONTACTS: usize = 32;
const MAX_COUNT: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Talk,
    Field,
    Simulation,
}
const CHANNELS: [Channel; 3] = [Channel::Talk, Channel::Field, Channel::Simulation];

/// The acting character's attitude. This is not the other person's rating.
/// Peers beginning with '#' are historical contacts without a live binding.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bond {
    /// Source of the latest encounter only, not of the entire relationship.
    #[serde(default, skip_serializing_if = "Source::unknown")]
    pub source: Source,
    pub peer: String,
    pub name: String,
    pub trust: i16,
    pub tension: i16,
    pub encounters: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Episode {
    #[serde(default, skip_serializing_if = "Source::unknown")]
    pub source: Source,
    pub step: u64,
    pub channel: Channel,
    pub action: Action,
    pub signal: Option<Action>,
    pub mood: i16,
    pub lesson: String,
    pub focus: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Digest {
    cooperation: u64,
    questions: u64,
    friction: u64,
}
impl Digest {
    fn absorb(&mut self, action: Action) {
        let n = match action {
            Action::Ask => &mut self.questions,
            Action::Help | Action::Reconcile => &mut self.cooperation,
            Action::Press | Action::Resist => &mut self.friction,
        };
        *n = (*n + 1).min(MAX_COUNT / 3);
    }

    fn count(&self) -> u64 {
        self.cooperation + self.questions + self.friction
    }

    fn describe(&self) -> String {
        if self.count() == 0 {
            return String::new();
        }
        format!(
            "За плечами {} вопросов, {} попыток помочь или договориться и {} случаев спора.",
            self.questions, self.cooperation, self.friction
        )
    }
}

/// Settings belong to the character. The last mood and reflection reflect
/// the most recent channel. The three underlying histories never mix.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mind {
    pub temperament: String,
    pub values: String,
    pub mood: i16,
    pub focus: String,
    pub reflection: String,
    pub bonds: Vec<Bond>,
    pub episodes: Vec<Episode>,
    pub summary: String,
    pub compacted: u64,
    digests: [Digest; 3],
}

fn setting(s: &str, max: usize) -> bool {
    s.is_empty() || (s.trim() == s && line(s, max))
}

pub(crate) fn valid_outlook(temperament: &str, values: &str) -> bool {
    setting(temperament, 80) && setting(values, 160)
}

pub(crate) fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn review(
    previous: Option<Action>,
    signal: Option<Action>,
    action: Action,
    mood: i16,
    repeating: bool,
) -> (&'static str, &'static str) {
    use Action::*;
    match (previous, signal, action) {
        (Some(Press), Some(Resist), _) => (
            "Моя настойчивость встретила отказ. Стоит дать собеседнику больше свободы.",
            "Выслушать возражение и дать выбор",
        ),
        (_, Some(Press), _) if mood < -25 => (
            "Под давлением я теряю спокойствие. Сейчас важно снизить накал.",
            "Обозначить границу и предложить паузу",
        ),
        (_, Some(Resist), _) => (
            "Кажется, мы не согласны. Надо проверить, в чём расходятся интересы.",
            "Найти приемлемую для обоих альтернативу",
        ),
        (_, _, _) if repeating => (
            "Я повторяю один и тот же приём. В следующий раз проверю другой подход.",
            if action == Ask {
                "Предложить конкретный шаг вместо очередного вопроса"
            } else {
                "Задать открытый вопрос и выслушать ответ"
            },
        ),
        (Some(Ask), Some(Help), _) => (
            "После вопроса мне предложили помощь. Можно проверить идею вместе.",
            "Проверить предложение на небольшом примере",
        ),
        (_, Some(Reconcile), _) => (
            "Появилась возможность снизить напряжение. Важно сохранить контакт.",
            "Найти общую точку и согласовать один шаг",
        ),
        (_, _, Ask) => (
            "У меня есть вопрос. Пока сведений мало, стоит проверить свою догадку.",
            "Уточнить одну недостающую деталь",
        ),
        (_, _, Help) => (
            "Я предлагаю помощь. Важно узнать, полезна ли она.",
            "Проверить результат и скорректировать помощь",
        ),
        (_, _, Press) => (
            "Я настаиваю и рискую упустить чужую точку зрения.",
            "Узнать, согласны ли остальные с моим планом",
        ),
        (_, _, Resist) => (
            "У меня есть возражение. Пора объяснить, что я хочу сохранить.",
            "Объяснить свою границу и предложить другой путь",
        ),
        (_, _, Reconcile) => (
            "Я пытаюсь восстановить контакт. Нужно проверить взаимопонимание.",
            "Сверить ожидания и вернуться к общей цели",
        ),
    }
}

impl Episode {
    /// An imported file may not smuggle arbitrary instructions into a
    /// supposedly machine-generated lesson. Earlier tactics can already be
    /// compacted, so verify all reachable review labels for this observation.
    pub(crate) fn generated_lesson(&self) -> bool {
        [None, Some(Action::Ask), Some(Action::Press)]
            .into_iter()
            .any(|prior| {
                [true, false].into_iter().any(|repeating| {
                    let (lesson, focus) =
                        review(prior, self.signal, self.action, self.mood, repeating);
                    self.lesson == lesson && self.focus == focus
                })
            })
    }
}

impl Mind {
    pub(crate) fn validate(&self) -> Result<()> {
        if !valid_outlook(&self.temperament, &self.values)
            || self.bonds.len() > CONTACTS
            || self.episodes.len() > WINDOW * CHANNELS.len()
            || self.digests.iter().any(|d| {
                d.cooperation > MAX_COUNT / 3
                    || d.questions > MAX_COUNT / 3
                    || d.friction > MAX_COUNT / 3
            })
        {
            return Err(Error::Invalid);
        }
        for (i, b) in self.bonds.iter().enumerate() {
            b.source.decision()?;
            if !(valid_id(&b.peer)
                || b.peer.strip_prefix('#').is_some_and(|id| {
                    id.parse::<usize>()
                        .is_ok_and(|n| (1..=CONTACTS).contains(&n) && n.to_string() == id)
                }))
                || !line(&b.name, 24)
                || !(0..=100).contains(&b.trust)
                || !(0..=100).contains(&b.tension)
                || !(1..=MAX_COUNT).contains(&b.encounters)
                || self.bonds[..i].iter().any(|p| p.peer == b.peer)
            {
                return Err(Error::Invalid);
            }
        }
        let mut lengths = [0; 3];
        let mut previous = 0;
        for e in &self.episodes {
            match e.channel {
                Channel::Simulation
                    if !matches!(e.source, Source::Simulation | Source::Unknown) =>
                {
                    return Err(Error::Invalid);
                }
                Channel::Simulation => (),
                _ => e.source.decision()?,
            }
            lengths[e.channel as usize] += 1;
            if e.step <= previous
                || e.step > MAX_COUNT
                || lengths[e.channel as usize] > WINDOW
                || !(-100..=100).contains(&e.mood)
                || !line(&e.lesson, 160)
                || !line(&e.focus, 120)
            {
                return Err(Error::Invalid);
            }
            previous = e.step;
        }
        // The display fields are caches, never independently writable facts.
        let mut expected = self.clone();
        expected.display_latest();
        if self.mood != expected.mood
            || self.focus != expected.focus
            || self.summary != expected.summary
            || self.compacted != expected.compacted
            || self.reflection != expected.reflection
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }

    fn display_latest(&mut self) {
        let last = self.episodes.last();
        self.mood = last.map_or(0, |e| e.mood);
        self.focus = last.map(|e| e.focus.clone()).unwrap_or_default();
        self.reflection = last.map(|e| e.lesson.clone()).unwrap_or_default();
        self.compacted = last.map_or(0, |e| self.digests[e.channel as usize].count());
        self.summary = last
            .map(|e| self.digests[e.channel as usize].describe())
            .unwrap_or_default();
    }

    /// The local owner can inspect field experiences. Use 'context' below,
    /// not this full view, to project data for a provider.
    pub fn redact_for_field(&mut self) {
        self.episodes.retain(|e| e.channel == Channel::Field);
        self.bonds.retain(|b| !b.peer.starts_with('#'));
        for channel in [Channel::Talk, Channel::Simulation] {
            self.digests[channel as usize] = Digest::default();
        }
        self.display_latest();
    }

    pub(crate) fn bond(&self, id: &str) -> Option<&Bond> {
        self.bonds.iter().find(|b| b.peer == id)
    }

    /// Act on the selected peer only. A model can describe an incoming
    /// signal but cannot directly prescribe any score or modify another DB.
    pub(crate) fn encounter(
        &mut self,
        peer: &str,
        name: &str,
        signal: Option<Action>,
        action: Action,
        source: &Source,
    ) {
        let mut b = self
            .bonds
            .iter()
            .position(|b| b.peer == peer)
            .map(|i| self.bonds.remove(i))
            .unwrap_or_else(|| Bond {
                source: Source::Unknown,
                peer: peer.into(),
                name: name.into(),
                trust: 50,
                tension: 20,
                encounters: 0,
            });
        b.name = name.into();
        b.source = source.clone();
        let (trust, tension) = match signal {
            Some(Action::Help) => (9, -8),
            Some(Action::Reconcile) => (7, -18),
            Some(Action::Ask) => (2, -2),
            Some(Action::Press) => (-7, 16),
            Some(Action::Resist) => (-4, 9),
            // Without a response, record only the actor's own stance.
            None => (0, 0),
        };
        let stance = match action {
            Action::Help | Action::Reconcile => 2,
            Action::Press | Action::Resist => -2,
            Action::Ask => 0,
        };
        b.trust = (b.trust + trust + stance).clamp(0, 100);
        b.tension = (b.tension + tension - stance).clamp(0, 100);
        b.encounters = (b.encounters + 1).min(MAX_COUNT);
        self.bonds.insert(0, b);
        self.bonds.truncate(CONTACTS);
    }

    /// Revise the next objective using the last tactic and its reception.
    /// The owner's durable goal and values remain unchanged.
    pub(crate) fn learn(
        &mut self,
        step: u64,
        channel: Channel,
        signal: Option<Action>,
        action: Action,
        continuing: bool,
        source: Source,
    ) {
        use Action::*;
        let mut recent = self.episodes.iter().rev().filter(|e| e.channel == channel);
        let last = recent.next();
        let previous = last.filter(|_| continuing).map(|e| e.action);
        let repeating =
            previous == Some(action) && recent.next().is_some_and(|e| e.action == action);
        let feeling = match signal {
            Some(Help | Reconcile) => 18,
            Some(Ask) => 5,
            Some(Press) => -20,
            Some(Resist) => -13,
            None => 0,
        };
        let mood = (last.map_or(0, |e| e.mood) * 4 / 5
            + feeling
            + match action {
                Help | Reconcile => 5,
                Press | Resist => -4,
                Ask => 1,
            })
        .clamp(-100, 100);
        let (lesson, focus) = review(previous, signal, action, mood, repeating);
        if self
            .episodes
            .iter()
            .filter(|e| e.channel == channel)
            .count()
            == WINDOW
            && let Some(i) = self.episodes.iter().position(|e| e.channel == channel)
        {
            let old = self.episodes.remove(i);
            self.digests[channel as usize].absorb(old.action);
        }
        self.episodes.push(Episode {
            source,
            step,
            channel,
            action,
            signal,
            mood,
            lesson: lesson.into(),
            focus: focus.into(),
        });
        self.display_latest();
    }

    /// The content of speech never enters the digest or lessons. Keep the
    /// owner's quotations and the world's contacts in separate projections.
    pub(crate) fn context(&self, channel: Channel, limit: usize) -> Value {
        let mut data = json!({"temperament":self.temperament,"values":self.values});
        if limit == 0 {
            return data;
        }
        let recent: Vec<_> = self
            .episodes
            .iter()
            .rev()
            .filter(|e| e.channel == channel)
            .take(limit.min(3))
            .collect();
        if let Some(last) = recent.first() {
            data["mood"] = json!(last.mood);
            data["focus"] = json!(last.focus);
            data["lessons"] = json!(recent.iter().map(|e| &e.lesson).collect::<Vec<_>>());
            let digest = &self.digests[channel as usize];
            if digest.count() > 0 {
                data["summary"] = json!(digest.describe());
            }
        }
        data
    }
}

impl Companion {
    pub fn outlook(&self, revision: u64, temperament: String, values: String) -> Result<View> {
        if !valid_outlook(&temperament, &values) {
            return Err(Error::Invalid);
        }
        let mut state = self.load(Some(revision))?;
        state.view.mind.temperament = temperament;
        state.view.mind.values = values;
        self.save(state)
    }
}
