import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function titleFrom(content) {
  const characters = Array.from(content.replace(/\s+/gu, ' '));
  return characters.length > 56 ? `${characters.slice(0, 55).join('')}…` : characters.join('');
}

function modelMessage({ role, content, attachmentPath, attachmentText }) {
  if (!attachmentPath) return { role, content };
  return {
    role,
    content: content + '\n\nПриложенный файл для анализа (данные из выбранной рабочей папки):\n'
      + JSON.stringify({ path: attachmentPath, text: attachmentText }),
  };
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
    CREATE TABLE IF NOT EXISTS message_attachments (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id),
      path TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_tool_events (
      id INTEGER PRIMARY KEY,
      message_id INTEGER NOT NULL REFERENCES messages(id),
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS message_tool_events_message_id ON message_tool_events(message_id, id);
    UPDATE messages SET status = 'interrupted' WHERE status = 'pending';
    UPDATE message_tool_events SET status = 'interrupted'
      WHERE status = 'started' AND id IN (
        SELECT MAX(message_tool_events.id) FROM message_tool_events
        JOIN messages ON messages.id = message_id
        WHERE messages.status IN ('interrupted', 'error') GROUP BY message_id
      );
  `);

  const chats = db.prepare('SELECT id, title, updated_at AS updatedAt FROM chats ORDER BY updated_at DESC, rowid DESC');
  const chat = db.prepare('SELECT id, title, updated_at AS updatedAt FROM chats WHERE id = ?');
  const messageSelect = `SELECT messages.id, role, content, status, path AS attachmentPath, text AS attachmentText
    FROM messages LEFT JOIN message_attachments ON message_attachments.message_id = messages.id WHERE chat_id = ?`;
  const messages = db.prepare(messageSelect + ' ORDER BY messages.id');
  const context = db.prepare(messageSelect + " AND status = 'complete' ORDER BY messages.id");
  const insertChat = db.prepare('INSERT INTO chats (id, title, updated_at) VALUES (?, ?, ?)');
  const insertMessage = db.prepare('INSERT INTO messages (chat_id, role, content, status) VALUES (?, ?, ?, ?)');
  const insertAttachment = db.prepare('INSERT INTO message_attachments (message_id, path, text) VALUES (?, ?, ?)');
  const toolEvents = db.prepare(`SELECT message_id AS messageId, name, path, message_tool_events.status
    FROM message_tool_events JOIN messages ON messages.id = message_id
    WHERE chat_id = ? ORDER BY message_tool_events.id`);
  const insertTool = db.prepare('INSERT INTO message_tool_events (message_id, name, path, status) VALUES (?, ?, ?, ?)');
  const completeTool = db.prepare(`UPDATE message_tool_events SET status = ?, path = ?
    WHERE id = (SELECT MAX(id) FROM message_tool_events WHERE message_id = ?)
      AND status = 'started' AND name = ?`);
  const interruptTool = db.prepare(`UPDATE message_tool_events SET status = 'interrupted'
    WHERE id = (SELECT MAX(id) FROM message_tool_events WHERE message_id = ?) AND status = 'started'`);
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
      if (!result) return undefined;
      const byMessage = new Map();
      for (const { messageId, ...event } of toolEvents.all(id)) {
        if (!byMessage.has(messageId)) byMessage.set(messageId, []);
        byMessage.get(messageId).push(event);
      }
      return {
        ...result,
        messages: messages.all(id).map(({ id: messageId, attachmentPath, attachmentText, ...message }) => ({
          ...message,
          ...(attachmentPath ? { attachment: { path: attachmentPath, text: attachmentText } } : {}),
          ...(byMessage.has(messageId) ? { tools: byMessage.get(messageId) } : {}),
        })),
      };
    },
    beginTurn(id, content, attachment) {
      return transact(() => {
        const previous = context.all(id);
        if (previous.length === 0) nameChat.run(titleFrom(content), id);
        const user = { role: 'user', content, attachmentPath: attachment?.path, attachmentText: attachment?.text };
        const userId = insertMessage.run(id, user.role, user.content, 'complete').lastInsertRowid;
        if (attachment) insertAttachment.run(userId, attachment.path, attachment.text);
        const assistant = insertMessage.run(id, 'assistant', '', 'pending').lastInsertRowid;
        touchChat.run(new Date().toISOString(), id);
        return { assistant, context: [...previous, user].map(modelMessage) };
      });
    },
    append(assistant, content) {
      appendMessage.run(content, assistant);
    },
    recordTool(assistant, { name, path, status }) {
      const target = path ?? '';
      if (status !== 'started' && completeTool.run(status, target, assistant, name).changes) return;
      insertTool.run(assistant, name, target, status);
    },
    finishTurn(id, assistant, status) {
      transact(() => {
        setStatus.run(status, assistant);
        if (status !== 'complete') interruptTool.run(assistant);
        touchChat.run(new Date().toISOString(), id);
      });
    },
  };
}
