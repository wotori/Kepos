//! Local owner adapter. The browser can select an existing roster ID, never
//! supply a database path or provider URL. Field observations use the SDK's
//! visibility rules. Inference uses the normal foreground model slot.
pub(super) mod autonomy;
mod decision;
mod external;
mod field;
mod origins;
use super::{Failure, Host, tested, uuid};
use kepos_companion::{Avatar, Character, Companion, Config, Error, Member, Style, View};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Command {
    List,
    Archived,
    Archive {
        id: String,
        revision: u64,
        name: String,
        restore: bool,
        confirm: bool,
    },
    Life {
        request: autonomy::Request,
    },
    Progress {
        id: String,
    },
    Outlook {
        id: String,
        revision: u64,
        temperament: String,
        values: String,
    },
    Backup {
        id: String,
        revision: u64,
    },
    PreviewBackup {
        snapshot: Value,
    },
    Restore {
        snapshot: Value,
        name: String,
    },
    Field {
        request: field::Request,
    },
    Open {
        id: String,
    },
    Create {
        name: String,
    },
    Appearance {
        id: String,
        revision: u64,
        avatar: Avatar,
        about: String,
        style: Style,
    },
    Harness {
        id: String,
        revision: u64,
        harness: Value,
    },
    Template {
        id: String,
        revision: u64,
        experience: bool,
    },
    Preview {
        character: Value,
    },
    Instantiate {
        character: Value,
        name: String,
        experience: bool,
    },
    Talk {
        id: String,
        revision: u64,
        model: String,
        external: Option<external::Access>,
        message: String,
    },
    Tune {
        id: String,
        revision: u64,
        config: Config,
    },
    Tick {
        id: String,
        revision: u64,
    },
    Approve {
        id: String,
        revision: u64,
        memory_id: i64,
    },
    Forget {
        id: String,
        revision: u64,
        memory_id: i64,
    },
    Graph {
        id: String,
        revision: u64,
        include_memories: bool,
    },
}

type Result<T> = std::result::Result<T, Error>;
struct Roster {
    dir: PathBuf,
    members: Vec<Member>,
    unavailable: usize,
}
const MAX_MEMBERS: usize = 32;
static EDIT: Mutex<()> = Mutex::new(());
// Admission under EDIT closes the gap between selecting a profile, inference
// and committing a result. Autonomous turns have a durable active reservation.
static IN_FLIGHT: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
struct InFlight(PathBuf);
impl InFlight {
    fn enter(path: &Path) -> std::result::Result<Self, Failure> {
        IN_FLIGHT
            .lock()
            .map_err(|_| Failure::Busy)?
            .push(path.to_owned());
        Ok(Self(path.to_owned()))
    }
}
impl Drop for InFlight {
    fn drop(&mut self) {
        if let Ok(mut active) = IN_FLIGHT.lock()
            && let Some(i) = active.iter().position(|p| *p == self.0)
        {
            active.swap_remove(i);
        }
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

impl Roster {
    fn read(root: &Path) -> Result<Self> {
        let dir = root.join("companions");
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&dir)
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(Error::Storage);
        }
        let info = fs::symlink_metadata(&dir).map_err(|_| Error::Storage)?;
        if !info.is_dir()
            || info.uid() != rustix::process::getuid().as_raw()
            || info.mode() & 0o077 != 0
        {
            return Err(Error::Storage);
        }
        let mut members = vec![];
        let mut unavailable = 0;
        for entry in fs::read_dir(&dir).map_err(|_| Error::Storage)? {
            let path = entry.map_err(|_| Error::Storage)?.path();
            let Some(id) = path
                .file_name()
                .and_then(|s| s.to_str())
                .and_then(|s| s.strip_suffix(".sqlite"))
                .filter(|id| valid_id(id))
            else {
                continue;
            };
            // An unreadable or partially created database must not hide
            // the rest of the roster. Leave the file untouched for recovery.
            let Ok(member) = Companion::open(&path).and_then(|c| c.listing()) else {
                unavailable += 1;
                continue;
            };
            if member.id != id || members.len() >= MAX_MEMBERS {
                unavailable += 1;
                continue;
            }
            members.push(member);
        }
        members.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(Self {
            dir,
            members,
            unavailable,
        })
    }
    fn open(&self, id: &str) -> Result<Companion> {
        if !self.members.iter().any(|m| m.id == id) {
            return Err(Error::Invalid);
        }
        Companion::open(self.dir.join(format!("{id}.sqlite")))
    }
    fn reply(&self, view: Option<View>) -> Value {
        let mut list = self
            .members
            .iter()
            .map(|m| (&m.id, &m.name, m.avatar, &m.about))
            .collect::<Vec<_>>();
        if let Some(v) = view.as_ref() {
            list.retain(|(id, ..)| **id != v.id);
            list.push((&v.id, &v.config.name, v.avatar, &v.about));
        }
        list.sort_by_key(|(_, name, ..)| name.to_lowercase());
        let companions = list
            .into_iter()
            .map(|(id, name, avatar, about)| json!({"id":id,"name":name,"avatar":avatar,"about":about}))
            .collect::<Vec<_>>();
        json!({"companions":companions,"companion":view,"unavailable":self.unavailable})
    }
    fn check_name(&self, name: &str, except: &str) -> Result<()> {
        if self
            .members
            .iter()
            .any(|m| m.id != except && m.name.to_lowercase() == name.to_lowercase())
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
    fn instantiate(&self, character: Character, name: &str, experience: bool) -> Result<View> {
        if self.members.len() + self.unavailable >= MAX_MEMBERS {
            return Err(Error::Limit);
        }
        self.check_name(name, "")?;
        let id = uuid().map_err(|_| Error::Storage)?;
        character
            .instantiate(self.dir.join(format!("{id}.sqlite")), &id, name, experience)?
            .view()
    }

    fn blueprint(&self, character: Character) -> Value {
        let mut response = self.reply(None);
        response["character"] = json!(character);
        response
    }

    fn archived(&self) -> Result<Value> {
        let mut items = Vec::new();
        let mut unavailable = 0;
        for entry in fs::read_dir(&self.dir).map_err(|_| Error::Storage)? {
            let path = entry.map_err(|_| Error::Storage)?.path();
            let Some(id) = path
                .file_name()
                .and_then(|s| s.to_str())
                .and_then(|s| s.strip_suffix(".sqlite.archived"))
                .filter(|id| valid_id(id))
            else {
                continue;
            };
            match Companion::open(&path).and_then(|c| c.view()) {
                Ok(v) if v.id == id => items.push((v.config.name, v.id, v.revision)),
                _ => unavailable += 1,
            }
        }
        items.sort();
        let mut reply = self.reply(None);
        reply["archived"] = json!(
            items
                .into_iter()
                .map(|(name, id, revision)| json!({"id":id,"name":name,"revision":revision}))
                .collect::<Vec<_>>()
        );
        reply["archiveUnavailable"] = json!(unavailable);
        Ok(reply)
    }
    fn archive(
        &self,
        id: &str,
        revision: u64,
        name: &str,
        restore: bool,
        confirm: bool,
    ) -> Result<Value> {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        if !confirm || !valid_id(id) {
            return Err(Error::Invalid);
        }
        let live = self.dir.join(format!("{id}.sqlite"));
        let archived = self.dir.join(format!("{id}.sqlite.archived"));
        let (source, dest) = if restore {
            (&archived, &live)
        } else {
            (&live, &archived)
        };
        let view = Companion::open(source)?.view()?;
        if view.id != id || view.revision != revision || view.config.name != name {
            return Err(Error::Stale);
        }
        if restore {
            if self.members.len() + self.unavailable >= MAX_MEMBERS {
                return Err(Error::Limit);
            }
            if self.check_name(name, "").is_err() {
                return Ok(json!({"issue":"nameConflict"}));
            }
        }
        // Never split SQLite recovery state or attach a stale journal.
        for path in [source, dest] {
            for suffix in ["-wal", "-shm", "-journal"] {
                let mut side = path.as_os_str().to_owned();
                side.push(suffix);
                if !matches!(fs::symlink_metadata(side),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
                {
                    return Err(Error::Storage);
                }
            }
        }
        renameat_with(CWD, source, CWD, dest, RenameFlags::NOREPLACE)
            .map_err(|_| Error::Storage)?;
        let roster = Self::read(self.dir.parent().ok_or(Error::Storage)?)?;
        Ok(roster.reply(restore.then_some(view)))
    }

    #[cfg(test)]
    fn apply(&self, command: Command) -> Result<Value> {
        self.apply_with(command, |_| {})
    }

    fn apply_with(&self, command: Command, annotate: impl FnOnce(&mut View)) -> Result<Value> {
        use Command::*;
        let mut view = match command {
            List => return Ok(self.reply(None)),
            Archived => return self.archived(),
            Archive { .. } => return Err(Error::Invalid),
            Outlook {
                id,
                revision,
                temperament,
                values,
            } => self.open(&id)?.outlook(revision, temperament, values)?,
            Backup { id, revision } => {
                let mut view = self.open(&id)?.view()?;
                if view.revision != revision {
                    return Err(Error::Stale);
                }
                annotate(&mut view);
                let snapshot = kepos_companion::PrivateSnapshot::from_view(view.clone())?;
                let mut reply = self.reply(Some(view));
                reply["backup"] = json!(snapshot);
                return Ok(reply);
            }
            PreviewBackup { snapshot } => {
                let checked = kepos_companion::PrivateSnapshot::parse(snapshot)?;
                let mut reply = self.reply(None);
                reply["backup"] = json!(checked);
                return Ok(reply);
            }
            Restore { snapshot, name } => {
                if self.members.len() + self.unavailable >= MAX_MEMBERS {
                    return Err(Error::Limit);
                }
                self.check_name(&name, "")?;
                let id = uuid().map_err(|_| Error::Storage)?;
                kepos_companion::PrivateSnapshot::parse(snapshot)?
                    .instantiate(self.dir.join(format!("{id}.sqlite")), &id, &name)?
                    .view()?
            }
            Open { id } => self.open(&id)?.view()?,
            Create { name } => {
                self.instantiate(Character::new(Config::new(&name)), &name, false)?
            }
            Instantiate {
                character,
                name,
                experience,
            } => self.instantiate(Character::parse(character)?, &name, experience)?,
            Harness {
                id,
                revision,
                harness,
            } => {
                let policy = if harness.is_null() {
                    None
                } else {
                    Some(kepos_companion::Harness::parse(harness)?)
                };
                self.open(&id)?.harness(revision, policy)?
            }
            Appearance {
                id,
                revision,
                avatar,
                about,
                style,
            } => self.open(&id)?.appearance(revision, avatar, about, style)?,
            Preview { character } => return Ok(self.blueprint(Character::parse(character)?)),
            Template {
                id,
                revision,
                experience,
            } => {
                let view = self.open(&id)?.view()?;
                if view.revision != revision {
                    return Err(Error::Stale);
                }
                return Ok(self.blueprint(view.template(experience)));
            }
            Tune {
                id,
                revision,
                config,
            } => {
                self.check_name(&config.name, &id)?;
                self.open(&id)?.tune(revision, config)?
            }
            Tick { id, revision } => {
                let neighbours = self
                    .members
                    .iter()
                    .filter(|m| m.id != id)
                    .map(|m| m.traits)
                    .collect::<Vec<_>>();
                self.open(&id)?.tick(revision, &neighbours)?
            }
            Approve {
                id,
                revision,
                memory_id,
            } => self.open(&id)?.approve(revision, memory_id)?,
            Forget {
                id,
                revision,
                memory_id,
            } => self.open(&id)?.forget(revision, memory_id)?,
            Graph {
                id,
                revision,
                include_memories,
            } => {
                let view = self.open(&id)?.view()?;
                if view.revision != revision {
                    return Err(Error::Stale);
                }
                let graph = view.graph(include_memories);
                let mut view = view;
                annotate(&mut view);
                let mut value = self.reply(Some(view));
                value["graph"] = graph;
                return Ok(value);
            }
            Life { .. } | Progress { .. } | Talk { .. } | Field { .. } => {
                return Err(Error::Invalid);
            }
        };
        annotate(&mut view);
        Ok(self.reply(Some(view)))
    }
}

fn issue(err: Error) -> Value {
    json!({"issue":match err {
        Error::Decision=>"model",Error::Storage=>"storage",Error::Limit=>"limit",
        Error::Stale=>"revision",Error::Invalid=>"invalid"
    }})
}

pub(super) fn run(
    host: &Host,
    command: Command,
    connected: &dyn Fn() -> bool,
) -> std::result::Result<Value, Failure> {
    if !host.studio_allowed() {
        return Err(Failure::Forbidden);
    }
    host.reader.check()?;
    if let Command::Life { request } = command {
        return autonomy::run(host, request);
    }
    if let Command::Progress { id } = command {
        return Ok(decision::status(host, &id));
    }
    // Serialize discovery with file creation and renames. Never hold a
    // critical section or a SQLite transaction while the model is running.
    let guard = EDIT.lock().map_err(|_| Failure::Busy)?;
    let roster = match Roster::read(&host.reader.directory) {
        Ok(v) => v,
        Err(e) => return Ok(issue(e)),
    };
    if let Command::Archive {
        id,
        revision,
        name,
        restore,
        confirm,
    } = command
    {
        let db = host.reader.connect(false)?;
        host.reader.verify(&db)?;
        let active: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM studio_life WHERE active=1)",
                [],
                |r| r.get(0),
            )
            .map_err(|_| Failure::Busy)?;
        if active
            || host
                .reader
                .model_busy
                .load(std::sync::atomic::Ordering::Acquire)
            || IN_FLIGHT
                .lock()
                .map_err(|_| Failure::Busy)?
                .contains(&roster.dir)
        {
            return Ok(json!({"issue":"archiveBusy"}));
        }
        return Ok(roster
            .archive(&id, revision, &name, restore, confirm)
            .unwrap_or_else(issue));
    }
    if let Command::Field { request } = command {
        let _turn = InFlight::enter(&roster.dir)?;
        drop(guard);
        return field::run(host, &roster, request, connected);
    }
    let Command::Talk {
        id,
        revision,
        model,
        external,
        message,
    } = command
    else {
        return Ok(roster
            .apply_with(command, |v| origins::recover(host, v))
            .unwrap_or_else(issue));
    };
    let _turn = InFlight::enter(&roster.dir)?;
    drop(guard);
    let c = match roster.open(&id) {
        Ok(v) => v,
        Err(e) => return Ok(issue(e)),
    };
    let view = match c.view() {
        Ok(v) => v,
        Err(e) => return Ok(issue(e)),
    };
    let graph = view
        .harness
        .as_ref()
        .and_then(|h| h.graph.clone())
        .unwrap_or_else(crate::graph::npc);
    let cycle = match crate::graph::Cycle::start(&graph, &message, true) {
        Ok(v) => v,
        Err(_) => return Ok(json!({"issue":"graph"})),
    };
    let mut turn = match c.prepare_with_limit(revision, &message, cycle.context()) {
        Ok(v) => v,
        Err(e) => return Ok(issue(e)),
    };
    let route = decision::Route {
        actor: &id,
        graph: &graph,
        model: Some(&model),
        access: external,
    };
    let result = match route.decide(host, cycle, &mut turn.prompt, connected)? {
        Ok(v) => v,
        Err(code) => return Ok(json!({"issue":code})),
    };
    let model_used = result.raw.is_some();
    let raw = result.raw.unwrap_or_else(|| {
        use kepos_companion::Initiative;
        let (action, reply) = match view.harness.as_ref().map(|h| h.initiative) {
            Some(Initiative::Ask) => ("ask", "Какую деталь мне стоит уточнить?"),
            Some(Initiative::Act) => ("help", "Давай проверим это вместе."),
            _ => ("help", "Я слушаю."),
        };
        json!({"target":1,"action":action,"reply":reply}).to_string()
    });
    Ok(c.commit_from(turn, &raw, result.source)
        .map(|mut view| {
            origins::recover(host, &mut view);
            if let Some(model) = view.history.last().and_then(|e| e.source.model_id()) {
                tested::record(host, view.harness.as_ref(), model, tested::Kind::Talk);
            }
            let mut reply = roster.reply(Some(view));
            reply["trace"] = json!(result.trace);
            reply["modelUsed"] = json!(model_used);
            reply
        })
        .unwrap_or_else(issue))
}

#[test]
fn unavailable_databases_are_isolated_and_clients_cannot_pick_a_path() {
    let root = tempfile::tempdir().unwrap();
    let roster = Roster::read(root.path()).unwrap();
    let created = roster
        .apply(Command::Create {
            name: "Лён".into()
        })
        .unwrap();
    let invalid = roster.dir.join(format!("{}.sqlite", uuid().unwrap()));
    fs::write(&invalid, b"unavailable").unwrap();
    let roster = Roster::read(root.path()).unwrap();
    assert!(matches!(roster.open("../kepos"), Err(Error::Invalid)));
    assert!(matches!(
        roster.apply(Command::Create {
            name: "лён".into()
        }),
        Err(Error::Invalid)
    ));
    let id = created["companion"]["id"].as_str().unwrap().to_owned();
    let result = roster.apply(Command::Open { id }).unwrap();
    assert_eq!(result["unavailable"], 1);
    assert_eq!(result["companion"]["config"]["name"], "Лён");
    assert_eq!(fs::read(&invalid).unwrap(), b"unavailable");
}

#[test]
fn roster_previews_without_creating_a_copy_then_spawns_independent_members() {
    let root = tempfile::tempdir().unwrap();
    let run = |op| {
        let command = serde_json::from_value(op).map_err(|_| Error::Invalid)?;
        Roster::read(root.path())?.apply(command)
    };
    let created = run(json!({"op":"create","name":"Клён"})).unwrap();
    let id = &created["companion"]["id"];
    let dressed = run(json!({"op":"appearance","id":id,"revision":0,
        "avatar":"orbit","about":"Здесь тихо","style":"expressive"}))
    .unwrap();
    assert_eq!(
        dressed["companions"],
        json!([{"id":id,"name":"Клён","avatar":"orbit","about":"Здесь тихо"}])
    );
    let policy = json!({"name":"Вопрос","instruction":"Слушай","initiative":"ask","context":3});
    let equipped = run(json!({"op":"harness","id":id,"revision":1,"harness":policy})).unwrap();
    assert_eq!(equipped["companion"]["harness"], policy);
    assert_eq!(
        run(json!({"op":"harness","id":id,"revision":2})),
        Err(Error::Invalid)
    );
    assert_eq!(
        run(json!({"op":"template","id":id,"revision":1,"experience":true})),
        Err(Error::Stale)
    );
    let export = run(json!({"op":"template","id":id,"revision":2,"experience":true})).unwrap();
    let character = &export["character"];
    assert_eq!(character["harness"], policy);
    assert!(export["companion"].is_null());
    let preview = run(json!({"op":"preview","character":character})).unwrap();
    assert_eq!(preview, export);
    let mut invalid = character.clone();
    invalid["id"] = id.clone();
    assert_eq!(
        run(json!({"op":"preview","character":invalid})),
        Err(Error::Invalid)
    );
    let copy =
        |name| run(json!({"op":"instantiate","character":character,"name":name,"experience":true}));
    assert_eq!(copy("клён"), Err(Error::Invalid));
    let a = copy("Лист").unwrap();
    let b = copy("Семя").unwrap();
    assert_eq!(a["companions"].as_array().unwrap().len(), 2);
    assert_eq!(b["companions"].as_array().unwrap().len(), 3);
    assert_ne!(a["companion"]["id"], b["companion"]["id"]);
    assert_ne!(a["companion"]["id"], *id);
    assert_eq!(a["companion"]["revision"], 0);
    run(json!({"op":"harness","id":id,"revision":2,"harness":null})).unwrap();
    let copy = run(json!({"op":"open","id":a["companion"]["id"]})).unwrap();
    assert_eq!(copy["companion"]["harness"], policy);
}

#[test]
fn archive_preserves_the_original_profile_and_checks_admission() {
    crate::store::native::tests::fixture(|base| {
        let mut host = Host::attach(base.profile()).unwrap();
        host.terminal = false;
        host.projects = Some(Default::default());
        let op = |cmd: Value| {
            host.studio_request(json!({"action":"companion","command":cmd}), &|| true)
                .unwrap()
        };
        let created = op(json!({"op":"create","name":"Ива"}));
        let id = &created["companion"]["id"];
        let before = op(json!({"op":"tick","id":id,"revision":0}));
        let mut cmd = json!({"op":"archive","id":id,"name":"Ива","revision":1,"restore":false,"confirm":false});
        assert_eq!(op(cmd.clone())["issue"], "invalid");
        cmd["confirm"] = json!(true);
        cmd["revision"] = json!(0);
        assert_eq!(op(cmd.clone())["issue"], "revision");
        cmd["revision"] = json!(1);
        let turn = InFlight::enter(&host.reader.directory.join("companions")).unwrap();
        assert_eq!(op(cmd.clone())["issue"], "archiveBusy");
        drop(turn);
        let tx = host.writer.begin().unwrap();
        tx.journal()
            .execute(
                "INSERT INTO studio_life(id,summary,active) VALUES('paused','{}',1)",
                [],
            )
            .unwrap();
        tx.finish().unwrap();
        assert_eq!(op(cmd.clone())["issue"], "archiveBusy");
        let tx = host.writer.begin().unwrap();
        tx.journal()
            .execute("UPDATE studio_life SET active=0 WHERE id='paused'", [])
            .unwrap();
        tx.finish().unwrap();
        assert_eq!(op(cmd.clone())["companions"], json!([]));
        assert_eq!(
            op(json!({"op":"archived"}))["archived"],
            json!([{"id":id,"name":"Ива","revision":1}])
        );
        cmd["restore"] = json!(true);
        assert_eq!(op(cmd.clone())["companion"], before["companion"]);
        cmd["restore"] = json!(false);
        op(cmd.clone());
        op(json!({"op":"create","name":"ива"}));
        cmd["restore"] = json!(true);
        assert_eq!(op(cmd)["issue"], "nameConflict");
        let other = op(json!({"op":"create","name":"Ясень"}));
        let other = &other["companion"]["id"];
        let dest = host
            .reader
            .directory
            .join("companions")
            .join(format!("{}.sqlite.archived", other.as_str().unwrap()));
        fs::write(&dest, b"existing").unwrap();
        let other_archive = json!({"op":"archive","id":other,"name":"Ясень","revision":0,"restore":false,"confirm":true});
        assert_eq!(op(other_archive)["issue"], "storage");
        assert_eq!(fs::read(dest).unwrap(), b"existing");
        assert_eq!(
            &op(json!({"op":"open","id":other}))["companion"]["id"],
            other
        );
    })
}
