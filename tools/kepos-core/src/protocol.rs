//! Public embedding API. Select one executor on the first task event.
//! A request cannot switch the purpose of an active or completed task.
use crate::{generation, session};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Request {
    Edit(session::Request),
    Generate(generation::Request),
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Response {
    Edit(session::Response),
    Generate(generation::Response),
}

#[derive(Default)]
pub enum Engine {
    #[default]
    Idle,
    Edit(session::Session),
    Generate(generation::Generation),
}

impl Engine {
    /// None signals a protocol violation. The transport must close the stream.
    pub fn handle(&mut self, req: Request) -> Option<Response> {
        if let Self::Idle = self {
            *self = match req {
                Request::Edit(session::Request::Ping {}) => {
                    return Some(Response::Edit(session::Response::Pong));
                }
                Request::Edit(_) => Self::Edit(session::Session::default()),
                Request::Generate(_) => Self::Generate(generation::Generation::default()),
            }
        }
        match (self, req) {
            (Self::Edit(editor), Request::Edit(event)) => {
                Some(Response::Edit(editor.handle(event)))
            }
            (Self::Generate(generator), Request::Generate(event)) => {
                Some(Response::Generate(generator.handle(event)))
            }
            _ => None,
        }
    }
}
