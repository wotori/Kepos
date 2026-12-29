//! Public embedding API. Select one executor on the first task event.
//! A request cannot switch the purpose of an active or completed task.
use crate::{admission, batch, control, generation, lineage, policy, reservation, session};
use serde::{Deserialize, Serialize};

/// Feature negotiation is independent of the wire version. An older binary
/// may support framed requests while lacking commands required by the host.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Meta {
    Describe {},
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Description {
    Capabilities { features: &'static [&'static str] },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ContextRequest {
    Reserve { probe: reservation::Probe },
    Lineage { tree: lineage::Tree },
    Admit { probe: admission::Probe },
    Plan { task: policy::Task },
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Request {
    Meta(Meta),
    Context(ContextRequest),
    Batch(batch::Request),
    Edit(session::Request),
    Generate(generation::Request),
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Response {
    Meta(Description),
    Context(reservation::Decision),
    Lineage(lineage::Selection),
    Admission(admission::Decision),
    Batch(batch::Response),
    Policy(policy::Plan),
    Edit(session::Response),
    Generate(generation::Response),
}

#[derive(Default)]
pub enum Engine {
    #[default]
    Idle,
    Context(control::Controller),
    Edit(session::Session),
    Generate(generation::Generation),
}

impl Engine {
    /// None signals a protocol violation. The transport must close the stream.
    pub fn handle(&mut self, req: Request) -> Option<Response> {
        if let Self::Idle = self {
            *self = match req {
                Request::Meta(Meta::Describe {}) => {
                    return Some(Response::Meta(Description::Capabilities {
                        features: &[
                            "edit", "generate", "lineage", "reserve", "admit", "plan", "batch",
                        ],
                    }));
                }
                Request::Context(_) | Request::Batch(_) => {
                    Self::Context(control::Controller::default())
                }
                Request::Edit(session::Request::Ping {}) => {
                    return Some(Response::Edit(session::Response::Pong));
                }
                Request::Edit(_) => Self::Edit(session::Session::default()),
                Request::Generate(_) => Self::Generate(generation::Generation::default()),
            }
        }
        match (self, req) {
            (Self::Context(controller), Request::Context(event)) => controller.handle(event),
            (Self::Context(controller), Request::Batch(event)) => controller.batch(event),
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
