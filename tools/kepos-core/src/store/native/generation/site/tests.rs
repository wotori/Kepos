use super::*;

#[test]
fn the_url_must_be_in_the_instruction() {
    for q in [
        "О чём мы говорили?",
        "https://example.org/",
        "Не открывай https://example.org/",
        "Процитируй: найди на https://example.org/",
        "> Найди цены на https://example.org/",
        "Найди причину ошибки в коде",
    ] {
        assert!(request(q).is_none(), "{q}");
    }
    for q in [
        "/site",
        "/site http://localhost/",
        "/site https://example.org/ https://second.example.org",
        "/site https://127.0.0.1",
        "/site https://a:b@docs.example.org",
        "/site https://docs.example.org/?token=x",
    ] {
        assert!(request(q).unwrap().is_err(), "{q}");
    }
    for q in [
        "Найди на сайте https://example.org/ часы работы",
        "https://example.org/\nНайди раздел «часы работы»",
        "/site https://example.org/#top часы работы",
        "а ты можешь посмотреть сайт https://example.org/ и найти часы работы?",
    ] {
        let req = request(q).unwrap().unwrap();
        assert_eq!(req.url.as_str(), "https://example.org/");
        assert!(req.task.contains("часы работы"));
    }
}

#[test]
fn follows_relevant_links_within_two_hops_and_reports_only_successes() {
    let req = request("/site https://docs.example.org/ Найди цены и скидки")
        .unwrap()
        .unwrap();
    let mut seen = Vec::new();
    let (progress, mut events) = tokio::sync::mpsc::channel(10);
    let pages = walk(
        &req,
        &mut |event| progress.blocking_send(event).is_ok(),
        Instant::now() + Duration::from_secs(2),
        |url| {
            seen.push(url.path().to_string());
            let html = match url.path() {
                "/" => {
                    r#"<a href="/news">Новости</a><a href="/plans">Цены</a>
                <a href="/plans#x">Цены</a><a href="https://ads.example.org/ad">Реклама</a>
                <a href="/other">FAQ</a><a href="/more">Ещё</a><a href="/ignored">Лишнее</a>"#
                }
                "/plans" => return Ok(Response::Redirect(fetch::follow(url, "/prices").unwrap())),
                "/prices" => r#"<a href="/">Назад</a><a href="/sale">Скидки</a>План 500 ₽"#,
                "/sale" => r#"50% <a href="/too-deep">Скидки</a>"#,
                "/news" => return Err("offline"),
                "/other" | "/more" => "Другой раздел",
                _ => panic!("unexpected fetch {url}"),
            };
            Ok(Response::Html(html.into()))
        },
    )
    .unwrap();
    assert_eq!(
        seen,
        [
            "/", "/plans", "/prices", "/sale", "/news", "/other", "/more"
        ]
    );
    assert!(events.try_recv().is_ok());
    assert!(pages.incomplete);
    assert_eq!(pages.pages.len(), MAX_PAGES);
    let ctx = pages.context(&req.task, 2000);
    assert!(ctx.contains("50%") && ctx.contains("500 ₽"));
    let footer = pages.sources();
    assert!(footer.contains("[2] https://docs.example.org/prices"));
    assert!(!footer.contains("news") && !footer.contains("plans"));
}

#[test]
fn cancellation_empty_html_and_timeout_do_not_invent_answers() {
    let req = request("/site https://docs.example.org/").unwrap().unwrap();
    let deadline = Instant::now() + Duration::from_secs(1);
    assert!(matches!(
        walk(&req, &mut |_| false, deadline, |_| panic!()),
        Err(Problem::Stopped)
    ));
    assert!(matches!(
        walk(&req, &mut |_| true, Instant::now(), |_| panic!()),
        Err(Problem::Notice(DEADLINE))
    ));
    assert!(matches!(
        walk(&req, &mut |_| true, deadline, |_| Ok(Response::Html(
            "<script>secret</script>".into()
        ))),
        Err(Problem::Notice(EMPTY))
    ));
}
