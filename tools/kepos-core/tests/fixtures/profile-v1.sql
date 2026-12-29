-- Synthetic QwenRunner v0.159.2 database. Frozen to catch schema and recovery regressions.
PRAGMA application_id=0x4b45504f;
PRAGMA user_version=1;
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
CREATE TABLE owner_jobs(
      request TEXT PRIMARY KEY, data TEXT NOT NULL,
      chat TEXT AS (json_extract(data,'$.id')),
      branch TEXT AS (json_extract(data,'$.branch')),
      turn TEXT AS (json_extract(data,'$.turn'))
    ) STRICT;
CREATE TABLE owner_receipts(
      request TEXT PRIMARY KEY, chat TEXT NOT NULL, branch TEXT NOT NULL,
      turn TEXT, stamp INTEGER NOT NULL, paths TEXT
    ) STRICT;
CREATE INDEX owner_job_chat ON owner_jobs(chat);
CREATE INDEX owner_receipt_chat ON owner_receipts(chat);
CREATE TRIGGER drop_owner_state AFTER DELETE ON chats BEGIN
      DELETE FROM owner_jobs WHERE chat=old.id;
      DELETE FROM owner_receipts WHERE chat=old.id;
    END;
INSERT INTO messages(messages,rank) VALUES ('secure-delete',1);
INSERT INTO chats VALUES('40b3ffd9-5ede-45d5-b442-167eccf74b0c',1798579809171,'{"id":"40b3ffd9-5ede-45d5-b442-167eccf74b0c","createdAt":1798579809171}','{"row":{"id":"40b3ffd9-5ede-45d5-b442-167eccf74b0c","createdAt":1798579809171,"label":"Тест","questions":1,"branches":[]},"directions":{"goals":[],"areas":[]}}');
INSERT INTO turns VALUES(1,'40b3ffd9-5ede-45d5-b442-167eccf74b0c',0,'{"id":"4123617a-fba0-4590-9bda-2a4eea1723fd","branch":"root","model":"fixture","question":"Тест","answer":"答案"}');
INSERT INTO owner_jobs VALUES('0fb9433a-ecf6-4808-9efd-9c00580e6c07','{"requestId":"0fb9433a-ecf6-4808-9efd-9c00580e6c07","id":"40b3ffd9-5ede-45d5-b442-167eccf74b0c","branch":"root","request":{"requestId":"0fb9433a-ecf6-4808-9efd-9c00580e6c07","id":"40b3ffd9-5ede-45d5-b442-167eccf74b0c","branch":"root","question":"До перезапуска","model":"llama","protocol":1,"selection":{"mode":"chat"},"thinking":false},"createdAt":1798579809175,"updatedAt":1798579809175,"order":1,"path":["4123617a-fba0-4590-9bda-2a4eea1723fd"],"state":"queued","seq":0,"log":[]}');
INSERT INTO owner_receipts VALUES('cc427269-34f0-44ea-aa7e-fe2748974519','40b3ffd9-5ede-45d5-b442-167eccf74b0c','root',NULL,1798579809176,'[{"name":"hello.txt","before":null,"after":"715dc8493c36579a5b116995100f635e3572fdf8703e708ef1a08d943b36774e"},{"name":"other.txt","before":null,"after":"ffa63583dfa6706b87d284b86b0d693a161e4840aad2c5cf6b5d27c3b9621f7d"}]');
