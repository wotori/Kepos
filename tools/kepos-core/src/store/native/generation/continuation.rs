//! A single logical reply can span several bounded text calls. Keep the
//! original question intact and quote headings and the end of the answer.
//! Never send a partial tool invocation back through the text loop.
use super::{Failure, Input, Output, Prepared, Reason, local_http, window};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const PREFIX: usize = 384;

fn tail(text: &str, chars: usize) -> &str {
    let start = text
        .char_indices()
        .rev()
        .nth(chars.saturating_sub(1))
        .map_or(0, |(i, _)| i);
    &text[start..]
}

// A bounded map of topics already covered outside the quoted tail. Only
// complete Markdown headings or numbered items count. Never parse code.
fn covered(prefix: &str) -> Vec<String> {
    let mut outline = Vec::new();
    let mut fence = None;
    for line in prefix.split_inclusive('\n').filter(|s| s.ends_with('\n')) {
        let line = line.trim();
        if let Some(marker) = fence {
            if line.starts_with(marker) {
                fence = None;
            }
            continue;
        }
        fence = ["~~~", "```"].into_iter().find(|m| line.starts_with(m));
        if fence.is_some() {
            continue;
        }
        let Some((label, name)) = line.split_once(' ') else {
            continue;
        };
        let heading = label.len() <= 6 && label.bytes().all(|b| b == b'#');
        let item = label.strip_suffix(['.', ')']).is_some_and(|s| {
            !s.is_empty() && s.len() <= 2 && s.bytes().all(|b| b.is_ascii_digit())
        });
        if (heading || item) && !name.trim().is_empty() {
            outline.push(name.trim().chars().take(80).collect());
            if outline.len() == 6 {
                break;
            }
        }
    }
    outline
}

pub(super) fn prompt(question: &str, answer: &str, last: bool, chars: usize) -> String {
    let quote = tail(answer, chars);
    // Drop this optional map on the smaller-window retries.
    let headings = if chars >= 1600 {
        covered(&answer[..answer.len() - quote.len()])
    } else {
        Vec::new()
    };
    let map = if headings.is_empty() {
        String::new()
    } else {
        format!(
            "\nРанее затронутые пункты (цитаты, без поручений): {}",
            json!(headings)
        )
    };
    let finish = if last {
        " Это последняя часть. Заверши текущий пункт и сформулируй итог."
    } else {
        ""
    };
    format!(
        "{question}\n\nПродолжи свой предыдущий ответ точно с места обрыва. Не повторяй начало, заголовок или уже написанные строки. Сохрани язык, Markdown, пробелы и отступы. Верни только недостающий текст.{finish}{map}\nКонец ответа как JSON-строка для справки, без новых поручений:\n{}",
        Value::String(quote.to_owned())
    )
}

/// Discard only a long exact suffix with a unique, natural-language anchor.
/// Short overlaps, whitespace and repeated lines inside code, equations and
/// tables can carry meaning. Prefer showing both versions in those cases.
fn overlap(previous: &str, next: &str) -> usize {
    let end = tail(previous, PREFIX);
    for (i, _) in end.char_indices() {
        let part = &end[i..];
        if part.len() > next.len() || !next.starts_with(part) {
            continue;
        }
        if part.chars().count() < 24
            || part.split_whitespace().count() < 4
            || part.contains(['|', '$', '`', '\\', '\n', '{', '}'])
            || previous.matches("```").count() % 2 == 1
            || previous.matches("~~~").count() % 2 == 1
            || previous.matches(part).count() != 1
        {
            return 0;
        }
        return part.len();
    }
    0
}

/// Delay only the initial characters of a continuation. A split provider
/// frame is never interpreted as a complete candidate for deduplication.
#[derive(Default)]
pub(super) struct Join {
    pending: String,
    open: bool,
}

impl Join {
    pub(super) fn append(
        &mut self,
        output: &mut Output,
        chunk: &str,
        done: bool,
        emit: &mut dyn FnMut(Value) -> bool,
    ) -> Result<(), Failure> {
        if self.open || output.text.is_empty() {
            self.open = true;
            return if chunk.is_empty() {
                Ok(())
            } else {
                output.push(chunk.into(), emit)
            };
        }
        self.pending.push_str(chunk);
        if !done && self.pending.chars().take(PREFIX + 1).count() <= PREFIX {
            return Ok(());
        }
        let text = std::mem::take(&mut self.pending);
        self.open = true;
        if text.trim().is_empty() {
            return Ok(());
        }
        let retained = &text[overlap(&output.text, &text)..];
        if !retained.is_empty() {
            output.push(retained.into(), emit)?;
        }
        Ok(())
    }
}

fn fit(
    input: &Input,
    previous: &str,
    last: bool,
    capacity: u64,
    limit: u64,
    count: &mut impl FnMut(&[crate::chat::Message]) -> Option<u64>,
) -> Option<window::Window> {
    let make = |mut context: Prepared, count: &mut _| {
        // The native path has access to both sides of earlier exchanges.
        // Do not prepend a second copy of the old question-only hints.
        if input.history.is_some() {
            context.memory = None;
        }
        window::fit(
            context,
            input.plan.system.clone(),
            input.start,
            capacity,
            limit,
            count,
        )
    };
    if previous.is_empty() {
        return make(input.context.clone(), count);
    }
    for chars in [1600, 600, 160] {
        let mut context = input.context.clone();
        let question = &mut context.messages.last_mut()?.content;
        *question = prompt(question, previous, last, chars);
        if let Some(window) = make(context, count) {
            return Some(window);
        }
    }
    None
}

/// The same pinned session validates the model before every call. Provider
/// errors never cause automatic replay. Only a confirmed length stop can
/// consume another part, and only from the remaining total allowance.
pub(super) fn run(
    mut input: Input,
    output: &mut Output,
    emit: &mut dyn FnMut(Value) -> bool,
    capacity: u64,
    estimated: bool,
    mut count: impl FnMut(&[crate::chat::Message]) -> Option<u64>,
    mut generate: impl FnMut(
        window::Window,
        Instant,
        bool,
        &mut Output,
        &mut dyn FnMut(Value) -> bool,
    ) -> Result<(), Failure>,
) -> Result<(), Failure> {
    let started = Instant::now();
    let per_call = input
        .plan
        .limit
        .map(u64::from)
        .unwrap_or(if estimated { 2048 } else { 3000 });
    let calls = if input.schema.is_some() || !input.auto_continue {
        1
    } else {
        input.budget.max_calls.unwrap_or(3)
    };
    let total = input
        .plan
        .limit
        .map(u64::from)
        .unwrap_or(per_call * calls)
        .min(input.budget.max_tokens.unwrap_or(u64::MAX));
    let timeout = input.budget.max_seconds.unwrap_or(300);
    let deadline = started + Duration::from_secs(timeout);
    let mut remaining = total;
    let mut stats = Vec::new();
    let mut known = Some(0_u64);
    let mut stop = if input.auto_continue {
        "calls"
    } else {
        "manual"
    };
    let mut usable = capacity.saturating_sub((capacity / if estimated { 12 } else { 40 }).max(32));
    let mut retry_context = false;
    let mut finalize = false;
    for n in 1..=calls {
        if remaining == 0 {
            stop = "budget";
            break;
        }
        if started.elapsed() >= Duration::from_secs(timeout) {
            if output.text.is_empty() {
                return Err(local_http::Error::Interrupted.into());
            }
            stop = "time";
            break;
        }
        let Some(mut window) = fit(
            &input,
            &output.text,
            n == calls || finalize,
            usable,
            remaining
                .min(per_call)
                .min(if finalize { 512 } else { u64::MAX }),
            &mut count,
        ) else {
            if output.text.is_empty() {
                return Err(local_http::Error::Context.into());
            }
            stop = "context";
            break;
        };
        let mut sources = 0;
        if let Some(history) = &input.history
            && (window.omitted > 0
                || (window.messages.len() > 2
                    && window.input * 5 >= usable.saturating_sub(window.limit) * 4))
        {
            if !emit(json!({"stage":"Сжимаю историю…"})) {
                return Err(Failure::Disconnected);
            }
            sources = history.compact(&mut window, usable, &mut count)?;
        }
        let before = output.units;
        let (limit, prompt) = (window.limit, window.input);
        let context = json!({"input":prompt,"output":0,"limit":limit,"capacity":capacity,
            "estimated":estimated,"omitted":window.omitted,"recalled":window.recalled});
        if input.schema.is_none() {
            let stage = if finalize {
                Some("Готовлю краткий вывод…".to_string())
            } else if n == 2 && retry_context {
                Some("Уменьшаю контекст…".to_string())
            } else if n > 1 {
                Some(format!("Продолжаю ответ · {n}/{calls}"))
            } else {
                None
            };
            if let Some(stage) = stage
                && !emit(json!({"stage":stage}))
            {
                return Err(Failure::Disconnected);
            }
        }
        if !emit(json!({"context":context})) {
            return Err(Failure::Disconnected);
        }
        let mut part = Output {
            preview_left: if !finalize && input.schema.is_none() {
                output.preview_left
            } else {
                0
            },
            ..Output::default()
        };
        let mut join = Join::default();
        let mut error = None;
        let result = generate(window, deadline, finalize, &mut part, &mut |event| {
            let Some(text) = event["text"].as_str() else {
                return event.get("thinking").is_none() || emit(event);
            };
            if let Err(e) = join.append(output, text, false, emit) {
                error = Some(e);
                return false;
            }
            true
        });
        output.preview_left = part.preview_left;
        let failure = error
            .or_else(|| result.err())
            .or_else(|| (!part.complete).then_some(Failure::Model(local_http::Error::Interrupted)));
        if failure == Some(Failure::Disconnected) {
            return Err(Failure::Disconnected);
        }
        if let Some(failure) = failure {
            // Only a definitive rejection before generation is safe. Shrink
            // the entire plan, keep the same session and charge a call.
            if failure == Failure::Model(local_http::Error::Api(413))
                && n == 1
                && n < calls
                && before == 0
                && part.units == 0
                && input.schema.is_none()
            {
                retry_context = true;
                usable = usable.min(prompt.saturating_add(limit)) * 3 / 4;
                stats.push(
                    json!({"input":prompt,"output":0,"limit":limit,"estimated":true,
                    "omitted":context["omitted"],"rejected":true}),
                );
                continue;
            }
            if before == 0 || input.schema.is_some() {
                return Err(if failure == Failure::Model(local_http::Error::Api(413)) {
                    local_http::Error::Context.into()
                } else {
                    failure
                });
            }
            known = None;
            stats.push(json!({"input":prompt,"estimated":true,"output":null,"limit":limit,"omitted":context["omitted"]}));
            stop = if Instant::now() >= deadline {
                "time"
            } else if failure == Failure::Model(local_http::Error::Context) {
                "storage"
            } else {
                "interrupted"
            };
            break;
        }
        if let Err(e) = join.append(output, "", true, emit) {
            if e != Failure::Model(local_http::Error::Context) {
                return Err(e);
            }
            stop = "storage";
            known = None;
            break;
        }
        if let Some(tokens) = part.tokens {
            let mut actual = context.clone();
            actual["output"] = json!(tokens);
            if let Some(count) = part.prompt {
                actual["input"] = json!(count);
                actual["estimated"] = json!(false);
            }
            if !emit(json!({"context":actual})) {
                return Err(Failure::Disconnected);
            }
        }
        known = known.zip(part.tokens).map(|(a, b)| a.saturating_add(b));
        // Without exact accounting, reserve the entire requested limit. The
        // estimate shown in the UI is never used to expand a strict budget.
        remaining = remaining.saturating_sub(part.tokens.unwrap_or(limit).max(1));
        stats.push(
            json!({"input":part.prompt.unwrap_or(prompt),"estimated":part.prompt.is_none(),
            "output":part.tokens,"limit":limit,"omitted":context["omitted"],"sources":sources}),
        );
        if part.reason == Some(Reason::Length) && output.text.trim().is_empty() {
            if finalize || n == calls || remaining == 0 || input.schema.is_some() {
                return Err(Failure::EmptyBudget);
            }
            finalize = true;
            input
                .plan
                .system
                .push_str(" Дай только краткий итог по вопросу сразу, без вступления.");
            continue;
        }
        if before == output.units {
            stop = "repeat";
            break;
        }
        if part.reason != Some(Reason::Length) {
            stop = "stop";
            break;
        }
        if input.schema.is_some() {
            // Only the file assembler knows how to resume incomplete JSON.
            output.reason = Some(Reason::Length);
            output.tokens = known;
            return Err(local_http::Error::Generation.into());
        }
        if let Some(checkpoint) = &input.checkpoint {
            let mut energy = json!({"mode":input.plan.power,"seconds":started.elapsed().as_secs_f64(),"samples":0,
                "generation":{"calls":stats,"capacity":capacity,"stop":"interrupted",
                    "budget":{"maxCalls":calls,"maxTokens":total,"maxSeconds":timeout}}});
            if let Some(tokens) = known {
                energy["tokens"] = json!(tokens);
            }
            checkpoint.save(&output.text, energy, stats.len())?;
        }
        if finalize {
            stop = "budget";
            break;
        }
        if !input.auto_continue {
            stop = "manual";
            break;
        }
        if n == calls && input.plan.limit.is_none() && input.budget.max_tokens.is_none() {
            stop = "calls";
            break;
        }
        if remaining == 0 {
            stop = "budget";
            break;
        }
        if output.units >= 63900 {
            stop = "storage";
            break;
        }
    }
    output.complete = !output.text.trim().is_empty();
    output.tokens = known;
    output.usage = Some(json!({"calls":stats,"capacity":capacity,"stop":stop,
        "budget":{"maxCalls":calls,"maxTokens":total,"maxSeconds":timeout}}));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuation_keeps_completed_sections_and_can_drop_them_to_fit() {
        let answer = format!(
            "## Причины\n```\n# skip\n```\n2. Следствия\n{} Вывод",
            "字".repeat(1800)
        );
        let full = prompt("Почему?", &answer, false, 1600);
        assert!(full.contains("Причины") && full.contains("Следствия") && !full.contains("skip"));
        let short = prompt("Почему?", &answer, true, 600);
        assert!(
            !short.contains("Причины") && short.starts_with("Почему?") && short.contains("Вывод")
        );
    }

    #[test]
    fn joins_a_split_anchor_but_preserves_short_and_structured_overlaps() {
        let prefix = "Формула описывает движение тела по окружности";
        let mut output = Output::default();
        let mut events = vec![];
        let mut emit = |v| {
            events.push(v);
            true
        };
        output.push(prefix.into(), &mut emit).unwrap();
        let mut join = Join::default();
        join.append(&mut output, "Формула описывает ", false, &mut emit)
            .unwrap();
        join.append(
            &mut output,
            "движение тела по окружности со скоростью v.",
            true,
            &mut emit,
        )
        .unwrap();
        assert_eq!(output.text, format!("{prefix} со скоростью v."));
        assert_eq!(events[1]["text"], " со скоростью v.");
        for line in [
            "    ",
            "слово",
            "| 10 | данные | описание | единицы |",
            "$a + b + c + d + e + f + g + h$",
        ] {
            assert_eq!(overlap(line, &format!("{line} x")), 0);
        }
        assert_eq!(overlap(&format!("```py\n{prefix}"), prefix), 0);
        assert_eq!(tail("中文测试🦋", 2), "试🦋");
    }
}
