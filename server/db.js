const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs"),
  path = require("node:path");
const data = process.env.DATA_DIR || path.resolve(__dirname, "../data");
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(data, "workspace.sqlite"));
db.exec(`PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE,role TEXT,hash TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user INTEGER REFERENCES users ON DELETE CASCADE,expires INTEGER);
CREATE TABLE IF NOT EXISTS workspaces(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT,owner INTEGER REFERENCES users,provider TEXT DEFAULT 'search',model TEXT DEFAULT '',temperature REAL DEFAULT 0.2);
CREATE TABLE IF NOT EXISTS members(w INTEGER REFERENCES workspaces ON DELETE CASCADE,u INTEGER REFERENCES users ON DELETE CASCADE,PRIMARY KEY(w,u));
CREATE TABLE IF NOT EXISTS docs(id INTEGER PRIMARY KEY AUTOINCREMENT,w INTEGER REFERENCES workspaces ON DELETE CASCADE,name TEXT,UNIQUE(w,name));
CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(text,doc UNINDEXED,page UNINDEXED,tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS cleanup AFTER DELETE ON docs BEGIN DELETE FROM chunks WHERE doc=old.id; END;
CREATE TABLE IF NOT EXISTS chats(id INTEGER PRIMARY KEY,w INTEGER REFERENCES workspaces ON DELETE CASCADE,u INTEGER REFERENCES users,q TEXT,answer TEXT,sources TEXT);
CREATE INDEX IF NOT EXISTS history ON chats(w,u,id);`);
for (const sql of [
  "ALTER TABLE docs ADD COLUMN path TEXT",
  "ALTER TABLE docs ADD COLUMN importance INTEGER DEFAULT 3",
  "ALTER TABLE docs ADD COLUMN kind TEXT DEFAULT 'persistent'",
]) try { db.exec(sql); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS quizzes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  w INTEGER REFERENCES workspaces ON DELETE CASCADE,
  title TEXT, questions TEXT, approved INTEGER DEFAULT 0,
  author INTEGER REFERENCES users)`);
db.exec(`CREATE TABLE IF NOT EXISTS attempts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quiz INTEGER REFERENCES quizzes ON DELETE CASCADE,
  u INTEGER REFERENCES users ON DELETE CASCADE,
  answers TEXT, score INTEGER, total INTEGER, created INTEGER)`);

db.exec(`
CREATE TABLE IF NOT EXISTS files(          -- original uploads, one library per teacher
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner INTEGER REFERENCES users ON DELETE CASCADE,
  name TEXT, path TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS parts(          -- a processed page range of a file
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file INTEGER REFERENCES files ON DELETE CASCADE,
  title TEXT, first INTEGER, last INTEGER, created INTEGER);
CREATE TABLE IF NOT EXISTS part_shares(    -- parts shared with specific teachers
  part INTEGER REFERENCES parts ON DELETE CASCADE,
  u INTEGER REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY(part, u));
CREATE TABLE IF NOT EXISTS workspace_parts(-- parts used by a workspace
  w INTEGER REFERENCES workspaces ON DELETE CASCADE,
  part INTEGER REFERENCES parts ON DELETE CASCADE,
  PRIMARY KEY(w, part));`);

const run = (sql, ...args) => db.prepare(sql).run(...args);
const get = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
function transaction(fn) {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
module.exports = { get, run, all, transaction, data, close: () => db.close() };
