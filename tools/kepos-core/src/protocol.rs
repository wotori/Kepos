//! Public embedding API. Select one executor on the first task event.
//! A request cannot switch the purpose of an active or completed task.
use crate::{
    admission, batch, control, generation, inference, intent, jobs, lineage, policy, provider,
    recall, reflection, reservation, schedule, screen, session, shape, workflow,
};
use serde::{Deserialize, Serialize};

/// Feature negotiation is independent of the wire version. An older binary
/// may support framed requests while lacking commands required by the host.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Meta {
    Describe {},
    Skills {},
    ConfigureSkills { manifest: String },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Probe {
    #[cfg(feature = "library")]
    ParseInstruction {
        question: String,
    },
    CompareScreen {
        sample: screen::Sample,
    },
    CompareOutput {
        sample: crate::output::Sample,
    },
    Shape {
        tree: lineage::Tree,
    },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Description {
    Capabilities { features: &'static [&'static str] },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ContextRequest {
    ChatPlan {
        preferences: crate::chat::Preferences,
    },
    RoutePrompt {
        preview: bool,
    },
    ReserveTool {
        probe: reservation::Probe,
    },
    ResolveIntent {
        probe: intent::Probe,
    },
    ConfirmIntent {
        #[serde(deserialize_with = "workflow::label")]
        decision: policy::Decision,
    },
    Reserve {
        probe: reservation::Probe,
    },
    Recall {
        probe: recall::Probe,
    },
    Lineage {
        tree: lineage::Tree,
    },
    Admit {
        probe: admission::Probe,
    },
    Plan {
        task: policy::Task,
    },
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Request {
    Meta(Meta),
    Inference(inference::Request),
    Provider(provider::Request),
    Probe(Probe),
    Jobs(jobs::Request),
    Schedule(schedule::Request),
    Reflection(reflection::Request),
    Context(ContextRequest),
    Work(workflow::Request),
    Batch(batch::Request),
    Edit(session::Request),
    Generate(generation::Request),
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Response {
    #[cfg(feature = "library")]
    Instruction(Box<crate::instruction::Response>),
    Chat(ChatResponse),
    RoutePrompt(crate::prompts::Route),
    Reduction(Reduction),
    Meta(Description),
    Skills(serde_json::Value),
    Inference(inference::Response),
    Provider(provider::Response),
    Probe(screen::Observation),
    Output(crate::output::Verdict),
    Shape(shape::Response),
    Jobs(jobs::Response),
    Schedule(schedule::Response),
    Reflection(reflection::Response),
    Context(reservation::Decision),
    Recall(recall::Selection),
    Lineage(lineage::Selection),
    Admission(admission::Decision),
    Batch(batch::Response),
    Policy(policy::Plan),
    Intent(intent::Resolution),
    Work(workflow::Response),
    Edit(session::Response),
    Generate(generation::Response),
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatResponse {
    ChatReady { plan: crate::chat::Plan },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Reduction {
    ReduceView {},
}

#[derive(Default)]
pub enum Engine {
    #[default]
    Idle,
    Inspected,
    Provider(provider::Stream),
    Context(control::Controller),
    Edit(session::Session),
    Generate(generation::Generation),
}

impl Engine {
    /// None signals a protocol violation. The transport must close the stream.
    pub fn handle(&mut self, req: Request) -> Option<Response> {
        if let Self::Idle = self {
            *self = match req {
                Request::Meta(Meta::ConfigureSkills { manifest }) => {
                    let pack = crate::skills::readers::ReaderPack::parse(&manifest).ok()?;
                    let catalog = pack.catalog();
                    *self = Self::Edit(session::Session::with_readers(pack));
                    return Some(Response::Skills(catalog));
                }
                Request::Meta(Meta::Skills {}) => {
                    return Some(Response::Skills(crate::skills::catalog()));
                }
                Request::Meta(Meta::Describe {}) => {
                    return Some(Response::Meta(Description::Capabilities {
                        features: &[
                            "edit",
                            "generate",
                            "lineage",
                            "shape",
                            "reserve",
                            "recall",
                            "admit",
                            "plan",
                            "workflow",
                            "review_workflow",
                            "intent",
                            #[cfg(feature = "library")]
                            "parse_instruction",
                            "adaptive_context",
                            "skills",
                            "reader_packs",
                            "edit_review",
                            "agent_prompts",
                            "edit_memory",
                            "edit_checklist",
                            "chat_plan",
                            "batch",
                            "compare_screen",
                            "compare_output",
                            "recover",
                            "queue_control",
                            "schedule",
                            "resolve",
                            "observe",
                            "inference",
                            "provider_stream",
                            "sessions",
                            "reflect",
                            "partition",
                        ],
                    }));
                }
                #[cfg(feature = "library")]
                Request::Probe(Probe::ParseInstruction { question }) => {
                    *self = Self::Inspected;
                    return Some(Response::Instruction(Box::new(
                        crate::instruction::inspect(&question),
                    )));
                }
                Request::Probe(Probe::CompareScreen { sample }) => {
                    *self = Self::Inspected;
                    return Some(Response::Probe(screen::compare(sample)));
                }
                Request::Probe(Probe::CompareOutput { sample }) => {
                    *self = Self::Inspected;
                    return Some(Response::Output(crate::output::compare(sample)));
                }
                Request::Probe(Probe::Shape { tree }) => {
                    *self = Self::Inspected;
                    return Some(Response::Shape(shape::project(tree)));
                }
                Request::Jobs(event) => {
                    *self = Self::Inspected;
                    return jobs::decide(event).map(Response::Jobs);
                }
                Request::Schedule(event) => {
                    *self = Self::Inspected;
                    return schedule::decide(event).map(Response::Schedule);
                }
                Request::Reflection(event) => {
                    *self = Self::Inspected;
                    return Some(Response::Reflection(reflection::decide(event)));
                }
                Request::Inference(inference::Request::Inference { settings }) => {
                    let provider = settings.provider;
                    let ready = inference::configure(settings)?;
                    let inference::Response::InferenceReady { thinking, .. } = ready;
                    let mut stream = provider::Stream::default();
                    stream.handle(provider::Request::ProviderStart {
                        provider,
                        preview: thinking == Some(true),
                    })?;
                    *self = Self::Provider(stream);
                    return Some(Response::Inference(ready));
                }
                // Standalone parsers may use provider_start via the Rust API.
                // The wire always starts with the bounded inference settings.
                Request::Provider(_) => return None,
                Request::Context(_) | Request::Batch(_) | Request::Work(_) => {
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
            (Self::Provider(stream), Request::Provider(event)) => {
                stream.handle(event).map(Response::Provider)
            }
            (Self::Context(controller), Request::Context(event)) => controller.handle(event),
            (Self::Context(controller), Request::Work(event)) => controller.workflow(event),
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
