//! Run the existing typed review workflow. A repair can replace only the
//! member implicated by the static checker. Repeated whole drafts stop.
use super::super::{Stream, send};
use super::{Driver, Error, Failure, Member, Scope, checks, workspace};
use crate::{
    generation::Purpose,
    prompts::Style,
    workflow::{Observation, Request, Response, ReviewOutcome, Step, Workflow},
};
use serde_json::json;

fn outline(row: &Member) -> String {
    let source = if row.after.is_empty() {
        row.prior.source.as_deref().unwrap_or("")
    } else {
        &row.after
    };
    source
        .lines()
        .map(str::trim)
        .filter(|line| {
            line.contains("id=")
                || [
                    "async ",
                    "def ",
                    "class ",
                    "function ",
                    "const ",
                    "import ",
                    "from ",
                    "export ",
                ]
                .iter()
                .any(|key| line.starts_with(key))
        })
        .map(|line| line.chars().take(120).collect::<String>())
        .collect::<Vec<_>>()
        .join("\n")
        .chars()
        .take(520)
        .collect()
}

pub(super) enum Review {
    Ready(Vec<Member>, Vec<&'static str>),
    Rejected(String),
}

pub(super) fn prepare(
    driver: &mut Driver<'_>,
    scope: &Scope,
    names: Vec<String>,
    emit: &mut Stream<'_>,
) -> Result<Review, Failure> {
    let host = driver.task.host;
    let count = names.len() as u8;
    let mut machine = Workflow::default();
    let mut next = machine.handle(Request::BeginReview {
        count,
        strategy: driver.task.selection.strategy,
        max_repairs: driver.task.selection.max_repairs,
    });
    let mut rows = Vec::<Member>::new();
    let mut revisions = vec![Vec::<String>::new(); names.len()];
    let mut diagnostic = String::new();
    let mut rejected = None;
    let mut report = vec![];
    while let Some(response) = next {
        let (seq, step) = match response {
            Response::Propose { seq, step, .. } => (seq, step),
            Response::ReviewReceipt {
                outcome: ReviewOutcome::Ready,
                publish: false,
                ..
            } if !report.is_empty() => return Ok(Review::Ready(rows, report)),
            Response::ReviewReceipt {
                outcome,
                publish: false,
                ..
            } if outcome != ReviewOutcome::Ready => {
                let name = &names[rejected.ok_or(Error::Invalid)?];
                let suffix = if outcome == ReviewOutcome::Repeated {
                    " Модель повторила уже проверенный набор файлов. Исправление остановлено."
                } else {
                    ""
                };
                return Ok(Review::Rejected(format!("{name} · {diagnostic}{suffix}")));
            }
            _ => return Err(Error::Invalid.into()),
        };
        let observation = match step {
            Step::BindSet => {
                send(emit, json!({"stage":"Проверяю выбранные имена…"}))?;
                for name in &names {
                    let prior = match host.snapshot_file(
                        scope,
                        workspace::Selection {
                            name: name.clone(),
                            version: None,
                        },
                    ) {
                        Err(Error::Stale) => host.read_file(scope, name)?,
                        other => other?,
                    };
                    rows.push(Member {
                        prior,
                        after: String::new(),
                    });
                }
                Observation::SetBound { count }
            }
            Step::DraftMember { index, repair } => {
                let i = usize::from(index);
                let name = &names[i];
                let neighbors = rows
                    .iter()
                    .enumerate()
                    .filter(|(j, _)| i != *j)
                    .map(|(_, r)| json!({"file":r.prior.name,"outline":outline(r)}))
                    .collect::<Vec<_>>();
                let mut data = json!({"request":format!("{}\nПодготовь только {}. Все файлы лежат в одной папке. Согласуй импорты и интерфейсы. Соседние объявления переданы как данные.",driver.task.question,name),
                    "file":name,"neighbors":neighbors,"source":rows[i].prior.source});
                if repair {
                    driver.usage.repairs += 1;
                    data["diagnostic"] = json!(diagnostic);
                    data["source"] = json!(rows[i].after);
                }
                send(
                    emit,
                    json!({"stage":format!("{} {}/{} · {}",if repair{"Исправляю"}else{"Готовлю"},i+1,count,name)}),
                )?;
                let after = driver
                    .generate(data, Style::General, Purpose::Member, emit)?
                    .ok_or(Error::Limit)?;
                let versions = &mut revisions[i];
                let revision = versions
                    .iter()
                    .position(|v| v == &after)
                    .unwrap_or_else(|| {
                        versions.push(after.clone());
                        versions.len() - 1
                    }) as u8
                    + 1;
                rows[i].after = after;
                Observation::MemberReady { index, revision }
            }
            Step::VerifySet => {
                send(
                    emit,
                    json!({"stage":"Проверяю набор без запуска…","usage":driver.usage.snapshot()}),
                )?;
                match checks::inspect(&rows)? {
                    Ok(checks) => {
                        report = checks;
                        Observation::SetPassed {}
                    }
                    Err((index, detail)) => {
                        rejected = Some(usize::from(index));
                        diagnostic = detail;
                        Observation::SetFailed { index }
                    }
                }
            }
            _ => return Err(Error::Invalid.into()),
        };
        next = machine.handle(Request::ObservedStep { seq, observation });
    }
    Err(Error::Invalid.into())
}
