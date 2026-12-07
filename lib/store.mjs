import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function titleFrom(content) {
  const characters = Array.from(content.replace(/\s+/gu, ' '));
  return characters.length > 56 ? `${characters.slice(0, 55).join('')}…` : characters.join('');
}

export function openStore(directory) {
  mkdirSync(directory, { recursive: true });
  const owner = new DatabaseSync(join(directory, 'profile-lock.sqlite'));
  let db;
  try {
    owner.exec('BEGIN IMMEDIATE');
    db = new DatabaseSync(join(directory, 'harness.sqlite'));
    return {
      ...prepareStore(db),
      close() {
        try {
          db.close();
        } finally {
          owner.close();
        }
      },
    };
  } catch (error) {
    try {
      db?.close();
    } finally {
      owner.close();
    }
    if (error.errcode === 5 && !db) {
      throw new Error('Этот профиль Harness уже открыт. Закройте другое окно или терминал Harness.', { cause: error });
    }
    throw error;
  }
}

function prepareStore(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id),
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('complete', 'pending', 'interrupted', 'error'))
    );
    CREATE INDEX IF NOT EXISTS messages_chat_id ON messages(chat_id, id);
    UPDATE messages SET status = 'interrupted' WHERE status = 'pending';
  `);

  const chats = db.prepare('SELECT id, title, updated_at AS updatedAt FROM chats ORDER BY updated_at DESC, rowid DESC');
  const chat = db.prepare('SELECT id, title, updated_at AS updatedAt FROM chats WHERE id = ?');
  const messages = db.prepare('SELECT role, content, status FROM messages WHERE chat_id = ? ORDER BY id');
  const context = db.prepare("SELECT role, content FROM messages WHERE chat_id = ? AND status = 'complete' ORDER BY id");
  const insertChat = db.prepare('INSERT INTO chats (id, title, updated_at) VALUES (?, ?, ?)');
  const insertMessage = db.prepare('INSERT INTO messages (chat_id, role, content, status) VALUES (?, ?, ?, ?)');
  const appendMessage = db.prepare('UPDATE messages SET content = content || ? WHERE id = ?');
  const setStatus = db.prepare('UPDATE messages SET status = ? WHERE id = ?');
  const touchChat = db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?');
  const nameChat = db.prepare('UPDATE chats SET title = ? WHERE id = ?');

  function transact(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    listChats: () => chats.all(),
    hasChat: (id) => Boolean(chat.get(id)),
    createChat() {
      const result = { id: randomUUID(), title: 'Новый чат', updatedAt: new Date().toISOString(), messages: [] };
      insertChat.run(result.id, result.title, result.updatedAt);
      return result;
    },
    getChat(id) {
      const result = chat.get(id);
      return result && { ...result, messages: messages.all(id) };
    },
    beginTurn(id, content) {
      return transact(() => {
        const previous = context.all(id);
        if (previous.length === 0) nameChat.run(titleFrom(content), id);
        const user = { role: 'user', content };
        insertMessage.run(id, user.role, user.content, 'complete');
        const assistant = insertMessage.run(id, 'assistant', '', 'pending').lastInsertRowid;
        touchChat.run(new Date().toISOString(), id);
        return { assistant, context: [...previous, user] };
      });
    },
    append(assistant, content) {
      appendMessage.run(content, assistant);
    },
    finishTurn(id, assistant, status) {
      transact(() => {
        setStatus.run(status, assistant);
        touchChat.run(new Date().toISOString(), id);
      });
    },
  };
}
