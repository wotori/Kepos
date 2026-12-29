use hyper::{
    Response,
    body::{Body as HttpBody, Bytes, Frame},
};
use std::{
    convert::Infallible,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::sync::mpsc::Receiver;

pub(super) enum Reply {
    Result(u16, Bytes),
    Line(Bytes),
}
pub(super) struct Body {
    first: Option<Bytes>,
    stream: Option<Receiver<Reply>>,
}
impl Body {
    pub fn one(bytes: Bytes) -> Self {
        Self {
            first: Some(bytes),
            stream: None,
        }
    }
}
impl HttpBody for Body {
    type Data = Bytes;
    type Error = Infallible;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        if let Some(first) = self.first.take() {
            return Poll::Ready(Some(Ok(Frame::data(first))));
        }
        let Some(rx) = self.stream.as_mut() else {
            return Poll::Ready(None);
        };
        rx.poll_recv(cx).map(|event| match event {
            Some(Reply::Line(line)) => Some(Ok(Frame::data(line))),
            _ => None,
        })
    }
}
pub(super) fn answer(status: u16, mime: &str, body: Body) -> Response<Body> {
    Response::builder().status(status)
        .header("Content-Type",format!("{mime}; charset=utf-8"))
        .header("Cache-Control","no-store")
        .header("Referrer-Policy","no-referrer")
        .header("X-Content-Type-Options","nosniff")
        .header("Content-Security-Policy","default-src 'none'; script-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        .body(body).expect("fixed response headers")
}
pub(super) fn problem(status: u16) -> Response<Body> {
    answer(
        status,
        "application/json",
        Body::one(Bytes::from_static(b"{}")),
    )
}
pub(super) async fn first(mut rx: Receiver<Reply>) -> Response<Body> {
    match rx.recv().await {
        Some(Reply::Line(line)) => answer(
            200,
            "application/x-ndjson",
            Body {
                first: Some(line),
                stream: Some(rx),
            },
        ),
        Some(Reply::Result(status, body)) => answer(status, "application/json", Body::one(body)),
        None => problem(503),
    }
}
