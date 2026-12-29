//! The browser remembers only a turn ID. Imported chat text cannot restore a
//! file grant, and a new process starts with no grants.
use super::*;

impl Host {
    pub(in crate::store::native) fn file_command(
        &self,
        scope: &Scope,
        name: &str,
    ) -> Result<Option<String>, Error> {
        let place = self.location(scope, name, false)?;
        let interpreter = match place
            .leaf
            .rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "py" => "python3",
            "js" | "mjs" => "node",
            _ => return Ok(None),
        };
        let path = if self.relay.is_some() {
            PathBuf::from(&place.leaf)
        } else {
            place.path.join(place.leaf)
        };
        let path = path
            .to_str()
            .filter(|s| !s.chars().any(char::is_control))
            .ok_or(Error::Invalid)?;
        Ok(Some(format!(
            "{interpreter} '{}'",
            path.replace('\'', "'\"'\"'")
        )))
    }

    pub(in crate::store::native) fn bind_file(
        &self,
        scope: Scope,
        turn: &str,
        file: Snapshot,
    ) -> Result<Value, Error> {
        let command = self.file_command(&scope, &file.name)?;
        let mut active = json!({"name":file.name,"version":file.version});
        if let Some(command) = command {
            active["command"] = json!(command);
        }
        let grant = Grant {
            identity: file.identity.ok_or(Error::Stale)?,
            version: file.version.ok_or(Error::Stale)?,
            turn: Some(turn.to_owned()),
        };
        self.files
            .0
            .lock()
            .map_err(|_| Error::Unavailable)?
            .insert((scope, file.name), grant);
        Ok(active)
    }

    pub(in crate::store::native) fn reopen_file(&self, data: Value) -> Result<Value, Failure> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct Resume {
            id: String,
            branch: String,
            file_turn: String,
        }
        let Resume {
            id,
            branch,
            file_turn,
        } = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        let scope = Scope::new(&id, &branch)?;
        let mut chat = self.reader.browse(browse::Request::Read { id, branch })?;
        if !chat["turns"].as_array().is_some_and(|ts| {
            ts.iter()
                .any(|t| t["id"] == file_turn && t["branch"] == scope.branch)
        }) {
            return Ok(chat);
        }
        let prior = self
            .files
            .0
            .lock()
            .map_err(|_| Error::Unavailable)?
            .iter()
            .find(|((s, _), grant)| s == &scope && grant.turn.as_ref() == Some(&file_turn))
            .map(|((_, name), grant)| (name.clone(), grant.clone()));
        if let Some((name, grant)) = prior
            && let Ok(current) = self.read_file(&scope, &name)
            && current.identity == Some(grant.identity)
            && current.version.as_ref() == Some(&grant.version)
        {
            chat["activeFile"] = json!({"name":name,"version":grant.version});
            if let Some(command) = self.file_command(&scope, &name)? {
                chat["activeFile"]["command"] = json!(command)
            }
        }
        Ok(chat)
    }
}
