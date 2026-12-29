//! One invitation, one peer and one in-memory transcript. The LAN handler
//! receives a pinned model capability and its own UI, never an owner router.
mod network;
use super::{
    Assets, Body, BodyExt, Bytes, Duration, Incoming, Infallible, Limited, Method, Reply, Request,
    TokioIo, TokioTimer, Value, answer, http1, json, personal::unique, problem, response,
    service_fn, session, timeout, transport,
};
use hyper::Response;
use kepos_core::store::native::GuestModel;
use network::Network;
use std::{
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    task::{JoinHandle, JoinSet},
    time::Instant,
};

#[derive(Default)]
pub(super) struct Sharing(tokio::sync::Mutex<Option<Live>>);
struct Live {
    app: std::sync::Weak<Guest>,
    task: JoinHandle<()>,
}
impl Drop for Live {
    fn drop(&mut self) {
        self.task.abort()
    }
}
struct Guest {
    assets: Assets,
    auth: Mutex<Auth>,
    authority: String,
    origin: String,
    end: Instant,
    meta: Value,
    model: GuestModel,
    turns: Mutex<Vec<Value>>,
}
enum Auth {
    Invitation { key: String, code: Option<String> },
    Joined { key: String, peer: Ipv4Addr },
}
impl Auth {
    fn join(&mut self, key: &str, peer: Ipv4Addr, token: String) -> bool {
        if let Self::Invitation {
            key: invitation, ..
        } = self
            && bool::from(invitation.as_bytes().ct_eq(key.as_bytes()))
        {
            *self = Self::Joined { key: token, peer };
            return true;
        }
        false
    }
    fn accepts(&self, key: &str, peer: Ipv4Addr) -> bool {
        matches!(self,Self::Joined{key:k,peer:p} if *p==peer && bool::from(k.as_bytes().ct_eq(key.as_bytes())))
    }
}
fn ok(data: Value) -> Response<Body> {
    answer(
        200,
        "application/json",
        Body::one(Bytes::from(data.to_string())),
    )
}
const UNAVAILABLE: &str = "Не удалось открыть гостевой доступ. Проверьте сеть и модель.";
impl Sharing {
    pub async fn active(&self) -> bool {
        self.0.lock().await.as_ref().is_some_and(|s| {
            !s.task.is_finished() && s.app.upgrade().is_some_and(|a| Instant::now() < a.end)
        })
    }
    pub async fn control(
        &self,
        service: &transport::Service,
        data: &Value,
    ) -> Result<Value, &'static str> {
        let mut current = self.0.lock().await;
        if current.as_ref().is_some_and(|s| {
            s.task.is_finished() || s.app.upgrade().is_none_or(|a| Instant::now() >= a.end)
        }) {
            current.take();
        }
        match data["action"].as_str() {
            Some("close") => {
                current.take();
            }
            Some("open") => {
                let model = data["model"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or("Выберите локальную модель.")?
                    .to_owned();
                let network = network::local()
                    .await
                    .ok_or("Подключите компьютер к домашней сети Wi-Fi или Ethernet.")?;
                let service = service.clone();
                let capability = tokio::task::spawn_blocking(move || service.guest(model))
                    .await
                    .map_err(|_| UNAVAILABLE)?
                    .map_err(|_| "Выберите доступную модель и проверьте, что она свободна.")?;
                let next = Live::start(network, capability).await?;
                *current = Some(next);
            }
            Some("status") => {}
            _ => return Err(UNAVAILABLE),
        }
        let Some(live) = current.as_ref() else {
            return Ok(json!({}));
        };
        let Some(app) = live.app.upgrade() else {
            return Ok(json!({}));
        };
        let mut data = app.meta.clone();
        let auth = app.auth.lock().map_err(|_| UNAVAILABLE)?;
        if let Auth::Invitation { key, code } = &*auth {
            data["url"] = json!(format!("{}/#{key}", app.origin));
            data["code"] = json!(code);
            data["used"] = json!(false);
        } else {
            data["used"] = json!(true)
        }
        Ok(data)
    }
}

impl Live {
    async fn start(network: Network, model: GuestModel) -> Result<Self, &'static str> {
        let assets = Assets::guest().map_err(|_| UNAVAILABLE)?;
        let listener = TcpListener::bind((network.ip, 0))
            .await
            .map_err(|_| UNAVAILABLE)?;
        let authority = listener.local_addr().map_err(|_| UNAVAILABLE)?.to_string();
        let origin = format!("http://{authority}");
        let key = session().map_err(|_| UNAVAILABLE)?;
        let code = network::qr(&format!("{origin}/#{key}")).await;
        let lifetime = Duration::from_secs(30 * 60);
        let end = Instant::now() + lifetime;
        let expires = (SystemTime::now() + lifetime)
            .duration_since(UNIX_EPOCH)
            .map_err(|_| UNAVAILABLE)?
            .as_millis() as u64;
        let meta = json!({"expires":expires,"label":model.label(),"ceiling":model.ceiling()});
        let app = Arc::new(Guest {
            assets,
            auth: Mutex::new(Auth::Invitation { key, code }),
            authority,
            origin,
            end,
            meta,
            model,
            turns: Mutex::default(),
        });
        let server = app.clone();
        let task = tokio::spawn(async move {
            let _ = tokio::time::timeout_at(end, server.listen(listener, network)).await;
        });
        Ok(Self {
            app: Arc::downgrade(&app),
            task,
        })
    }
}
impl Guest {
    async fn listen(self: Arc<Self>, listener: TcpListener, network: Network) {
        let mut clients = JoinSet::new();
        loop {
            tokio::select! {
                _=clients.join_next(),if !clients.is_empty()=>continue,
                accepted=listener.accept()=>{
                    let Ok((socket,peer))=accepted else{return};
                    let std::net::IpAddr::V4(peer)=peer.ip() else{continue};
                    if !network.allows(peer) || clients.len()>=16 {continue}
                    let app=self.clone();
                    clients.spawn(async move{
                        let handler=service_fn(move|req|{
                            let app=app.clone();
                            async move{Ok::<_,Infallible>(app.route(peer,req).await)}
                        });
                        let conn=http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(8))
                            .max_buf_size(8192).keep_alive(false).serve_connection(TokioIo::new(socket),handler);
                        let _=timeout(Duration::from_secs(195),conn).await;
                    });
                }
            }
        }
    }

    async fn route(self: Arc<Self>, peer: Ipv4Addr, request: Request<Incoming>) -> Response<Body> {
        let (parts, body) = request.into_parts();
        let h = |name: &str| unique(&parts.headers, name);
        if Instant::now() >= self.end
            || h("host") != Some(&self.authority)
            || parts.uri.authority().is_some()
        {
            return problem(403);
        }
        let Some(route) = parts.uri.path_and_query().map(|s| s.as_str()) else {
            return problem(400);
        };
        if parts.method == Method::GET {
            return match self.assets.get(route) {
                Some((mime, bytes)) => answer(200, mime, Body::one(bytes)),
                None => problem(404),
            };
        }
        if parts.method != Method::POST || h("origin") != Some(&self.origin) {
            return problem(403);
        }
        let Some(key) = h("x-guest") else {
            return problem(403);
        };
        {
            let Ok(mut auth) = self.auth.lock() else {
                return problem(503);
            };
            if route == "/join" {
                let Ok(token) = session() else {
                    return problem(503);
                };
                if !auth.join(key, peer, token.clone()) {
                    return problem(403);
                }
                let mut data = self.meta.clone();
                data["session"] = json!(token);
                return ok(data);
            }
            if !auth.accepts(key, peer) {
                return problem(403);
            }
        }
        match route {
            "/clear" | "/state" => {
                let Ok(mut turns) = self.turns.try_lock() else {
                    return problem(409);
                };
                if route == "/clear" {
                    turns.clear();
                    return ok(json!({}));
                }
                let mut data = self.meta.clone();
                data["turns"] = json!(*turns);
                return ok(data);
            }
            "/send" => {}
            _ => return problem(403),
        }
        let Ok(Ok(bytes)) =
            timeout(Duration::from_secs(10), Limited::new(body, 16000).collect()).await
        else {
            return problem(413);
        };
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct Ask {
            question: String,
            #[serde(default)]
            reply_length: Value,
        }
        let Ok(Ask {
            question,
            reply_length,
        }) = serde_json::from_slice(&bytes.to_bytes())
        else {
            return problem(400);
        };
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tokio::task::spawn_blocking(move || {
            let error = |status| {
                let _ = tx.blocking_send(Reply::Result(status, Bytes::from_static(b"{}")));
            };
            let Ok(mut turns) = self.turns.try_lock() else {
                return error(409);
            };
            let line = |value: Value| {
                tx.blocking_send(Reply::Line(Bytes::from(value.to_string() + "\n")))
                    .is_ok()
            };
            if tx.is_closed() || Instant::now() >= self.end {
                return;
            }
            let mut started = false;
            let result = self.model.answer(&turns, &question, reply_length, |s| {
                if tx.is_closed() || Instant::now() >= self.end {
                    return false;
                }
                if s.is_empty() {
                    return true;
                }
                started = true;
                line(json!({"text":s}))
            });
            if tx.is_closed() || Instant::now() >= self.end {
                return;
            }
            match result {
                Ok(answer) => {
                    turns.push(json!({"question":question.trim(),"answer":answer}));
                    if turns.len() > 12 {
                        turns.remove(0);
                    }
                    line(json!({"id":"guest"}));
                }
                Err(_) if started => {
                    line(json!({"error":"Модель не смогла завершить ответ."}));
                }
                Err(e) => error(match e.status() {
                    400 | 413 | 409 => e.status(),
                    _ => 503,
                }),
            }
        });
        response::first(rx).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_invite_one_peer() {
        let mut auth = Auth::Invitation {
            key: "invitation".into(),
            code: None,
        };
        let peer = [192, 168, 0, 2].into();
        assert!(!auth.join("wrong", peer, "ignored".into()));
        assert!(auth.join("invitation", peer, "session".into()));
        assert!(!auth.join("invitation", peer, "again".into()));
        assert!(!auth.accepts("invitation", peer));
        assert!(auth.accepts("session", peer));
        assert!(!auth.accepts("session", [192, 168, 0, 3].into()));
    }
}
