CREATE TABLE projects(id TEXT PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL) STRICT;
CREATE TABLE chats(
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL, metadata TEXT NOT NULL,
  summary TEXT NOT NULL, project TEXT AS (json_extract(metadata,'$.project'))
) STRICT;
CREATE INDEX recent ON chats(updated DESC);
CREATE INDEX by_project ON chats(project);
CREATE TABLE turns(
  rowid INTEGER PRIMARY KEY,
  chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  data TEXT NOT NULL, id TEXT AS (json_extract(data,'$.id')) NOT NULL,
  branch TEXT AS (json_extract(data,'$.branch')) NOT NULL,
  question TEXT AS (json_extract(data,'$.question')) NOT NULL,
  answer TEXT AS (json_extract(data,'$.answer')) NOT NULL,
  UNIQUE(chat,position)
) STRICT;
CREATE INDEX by_turn ON turns(chat,id);
CREATE INDEX by_branch ON turns(chat,branch,position);
CREATE VIRTUAL TABLE messages USING fts5(question,answer,content='turns',content_rowid='rowid');
INSERT INTO messages(messages,rank) VALUES ('secure-delete',1);
CREATE TRIGGER add_turn AFTER INSERT ON turns BEGIN
  INSERT INTO messages(rowid,question,answer) VALUES(new.rowid,new.question,new.answer);
END;
CREATE TRIGGER remove_turn AFTER DELETE ON turns BEGIN
  INSERT INTO messages(messages,rowid,question,answer) VALUES('delete',old.rowid,old.question,old.answer);
END;
CREATE TRIGGER change_turn AFTER UPDATE ON turns
WHEN old.question IS NOT new.question OR old.answer IS NOT new.answer BEGIN
  INSERT INTO messages(messages,rowid,question,answer) VALUES('delete',old.rowid,old.question,old.answer);
  INSERT INTO messages(rowid,question,answer) VALUES(new.rowid,new.question,new.answer);
END;
CREATE TABLE branches(
  chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  data TEXT NOT NULL, PRIMARY KEY(chat,position)
) STRICT;
CREATE TABLE notes(
  chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  data TEXT NOT NULL, PRIMARY KEY(chat,position)
) STRICT;
CREATE TABLE topics(
  chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  data TEXT NOT NULL, PRIMARY KEY(chat,position)
) STRICT;
