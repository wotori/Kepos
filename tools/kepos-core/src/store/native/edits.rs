//! Library edits exposed by native clients. Never
//! deserialize a wire request directly into a writer command.
use super::{Host, now, uuid};
use crate::{
    library::tree::{Anchor, Operation},
    store::{
        Error, browse,
        writer::{Change, Edit, Project},
    },
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Filing {
    Create { name: String },
    Move { chat: String, id: String },
    Rename { id: String, name: String },
    Remove { id: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Directions {
    areas: Vec<String>,
    goals: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Underline {
    id: String,
    branch: String,
    note: String,
    underline: bool,
}

#[derive(Deserialize)]
#[serde(tag = "route", content = "data", deny_unknown_fields)]
enum Request {
    #[serde(rename = "/rename")]
    Rename {
        id: String,
        branch: String,
        title: String,
    },
    #[serde(rename = "/branch")]
    Fork {
        id: String,
        branch: String,
        at: String,
        side: String,
        start: usize,
        quote: String,
        title: Option<String>,
        question: Option<String>,
        #[serde(default)]
        variant: bool,
    },
    #[serde(rename = "/directions")]
    Label {
        id: String,
        #[serde(default = "root")]
        branch: String,
        value: Option<Directions>,
    },
    #[serde(rename = "/note")]
    Note {
        id: String,
        branch: String,
        at: Option<String>,
        side: Option<String>,
        start: Option<usize>,
        quote: Option<String>,
        note: Option<String>,
        text: Option<String>,
        parent: Option<String>,
        marker: Option<String>,
        insight: Option<bool>,
    },
}

fn root() -> String {
    "root".into()
}

impl Host {
    fn project(&self, action: Filing) -> Result<Value, Error> {
        let guard = self.writer.begin()?;
        match action {
            Filing::Move { chat, id } => {
                guard.commit(
                    Some(Change::Edit {
                        id: chat,
                        updated: now()?,
                        edit: Edit::Project { project: id },
                    }),
                    None,
                )?;
                Ok(json!({}))
            }
            other => {
                if self.terminal && !matches!(other, Filing::Create { .. }) {
                    return Err(Error::Invalid);
                }
                // Read the registry only after taking the write lock. Never
                // replace a damaged catalog with the empty display fallback.
                let mut sessions = self.reader.browse(browse::Request::Sessions {
                    include_archive: false,
                })?;
                if sessions["projectError"] == true {
                    return Err(Error::Incompatible);
                }
                let mut rows: Vec<Project> = serde_json::from_value(sessions["projects"].take())?;
                let (id, name, position) = match other {
                    Filing::Create { name } => (uuid()?, name, 0),
                    Filing::Rename { id, name } => {
                        let pos = rows.iter().position(|p| p.id == id).ok_or(Error::Stale)?;
                        rows.remove(pos);
                        (id, name, pos)
                    }
                    Filing::Remove { id } => {
                        let pos = rows.iter().position(|p| p.id == id).ok_or(Error::Stale)?;
                        rows.remove(pos);
                        guard.commit(Some(Change::Projects { rows }), None)?;
                        return Ok(json!({}));
                    }
                    Filing::Move { .. } => unreachable!(),
                };
                let project = Project {
                    id,
                    name: name.split_whitespace().collect::<Vec<_>>().join(" "),
                };
                project.validate()?;
                if rows
                    .iter()
                    .any(|r| r.name.to_lowercase() == project.name.to_lowercase())
                {
                    return Err(Error::Invalid);
                }
                let result = json!({"project":{"id":project.id,"name":project.name}});
                rows.insert(position, project);
                guard.commit(Some(Change::Projects { rows }), None)?;
                Ok(result)
            }
        }
    }

    pub(super) fn edit(&self, route: &str, data: Value) -> Result<Value, Error> {
        if route == "/projects" {
            return self.project(serde_json::from_value(data).map_err(|_| Error::Invalid)?);
        }
        if route == "/note" && data.get("underline").is_some() {
            let Underline {
                id,
                branch,
                note,
                underline: enabled,
            } = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
            let edit = Edit::Tree {
                branch: branch.clone(),
                operation: Box::new(Operation::Underline { note, enabled }),
            };
            return self.apply(id, branch, edit);
        }
        let request: Request = serde_json::from_value(json!({"route":route,"data":data}))
            .map_err(|_| Error::Invalid)?;
        let (id, branch, edit) = match request {
            Request::Rename { id, branch, title } => {
                (id, branch.clone(), Edit::Rename { branch, title })
            }
            Request::Label { id, branch, value } => {
                let edit = match value {
                    Some(Directions { goals, areas }) => Edit::Directions {
                        branch: branch.clone(),
                        goals,
                        areas,
                    },
                    None => Edit::ResetDirections {
                        branch: branch.clone(),
                    },
                };
                (id, branch, edit)
            }
            Request::Fork {
                id,
                branch,
                at,
                side,
                start,
                quote,
                title,
                question,
                variant,
            } => {
                if question.is_some() == title.is_some() {
                    return Err(Error::Invalid);
                }
                let target = uuid()?;
                let operation = Operation::Fork {
                    id: target.clone(),
                    anchor: Anchor {
                        at,
                        side,
                        start,
                        quote,
                    },
                    title,
                    question,
                    variant,
                };
                (
                    id,
                    target,
                    Edit::Tree {
                        branch,
                        operation: Box::new(operation),
                    },
                )
            }
            Request::Note {
                id,
                branch,
                at,
                side,
                start,
                quote,
                note,
                text,
                parent,
                marker,
                insight,
            } => {
                let edit = match (note, at, side, start, quote, parent, text, marker, insight) {
                    (Some(note), None, None, None, None, None, None, None, Some(enabled)) => {
                        Edit::Insight {
                            branch: branch.clone(),
                            note,
                            enabled,
                        }
                    }
                    (Some(note), None, None, None, None, None, Some(text), marker, insight) => {
                        Edit::Tree {
                            branch: branch.clone(),
                            operation: Box::new(Operation::UpdateNote {
                                note,
                                text,
                                marker,
                                insight,
                            }),
                        }
                    }
                    (
                        None,
                        Some(at),
                        Some(side),
                        Some(start),
                        Some(quote),
                        parent,
                        Some(text),
                        marker,
                        insight,
                    ) => Edit::Tree {
                        branch: branch.clone(),
                        operation: Box::new(Operation::AddNote {
                            id: uuid()?,
                            anchor: Anchor {
                                at,
                                side,
                                start,
                                quote,
                            },
                            parent: parent.unwrap_or_default(),
                            text,
                            marker,
                            insight,
                        }),
                    },
                    _ => return Err(Error::Invalid),
                };
                (id, branch, edit)
            }
        };
        self.apply(id, branch, edit)
    }

    fn apply(&self, id: String, branch: String, edit: Edit) -> Result<Value, Error> {
        self.writer.begin()?.commit(
            Some(Change::Edit {
                id: id.clone(),
                updated: now()?,
                edit,
            }),
            None,
        )?;
        self.reader.browse(browse::Request::Read { id, branch })
    }
}
