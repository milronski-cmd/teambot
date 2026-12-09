import { Message, newId, nowIso, ServiceError, systemClock, Thread, type ChannelKind, type Clock, type EventBus, type ThreadStore } from "@teambot/contracts";
import { fromJson, toJson, type Db } from "@teambot/store";

export interface ThreadStoreDeps {
  db: Db;
  /** message.created for every appended message (the gateway forwards agent messages to the thread's channel). */
  events?: EventBus;
  now?: Clock;
}

export type ThreadStoreImpl = ThreadStore;

export function createThreadStore(deps: ThreadStoreDeps): ThreadStoreImpl {
  const { db } = deps;
  const now = deps.now ?? systemClock;
  db.migrate("orchestrator.threads", [
    `CREATE TABLE orch_threads (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, channel TEXT NOT NULL,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
     CREATE INDEX orch_threads_agent ON orch_threads(agent_id, updated_at);
     CREATE TABLE orch_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL,
       role TEXT NOT NULL, agent_id TEXT, run_id TEXT, text TEXT NOT NULL, cards TEXT NOT NULL, at TEXT NOT NULL);
     CREATE INDEX orch_messages_thread ON orch_messages(thread_id, seq);`,
  ]);

  type ThreadRow = { id: string; agent_id: string; title: string; channel: string; created_at: string; updated_at: string };
  type MessageRow = { id: string; thread_id: string; role: string; agent_id: string | null; run_id: string | null; text: string; cards: string; at: string };

  const toThread = (r: ThreadRow): Thread =>
    Thread.parse({ id: r.id, agentId: r.agent_id, title: r.title, channel: r.channel, createdAt: r.created_at, updatedAt: r.updated_at });
  const toMessage = (r: MessageRow): Message =>
    Message.parse({
      id: r.id,
      threadId: r.thread_id,
      role: r.role,
      ...(r.agent_id ? { agentId: r.agent_id } : {}),
      ...(r.run_id ? { runId: r.run_id } : {}),
      text: r.text,
      cards: fromJson(r.cards, []),
      at: r.at,
    });

  function get(threadId: string): Thread | undefined {
    const row = db.get<ThreadRow>("SELECT * FROM orch_threads WHERE id = ?", [threadId]);
    return row ? toThread(row) : undefined;
  }

  return {
    get,
    threads(agentId) {
      const rows = agentId
        ? db.all<ThreadRow>("SELECT * FROM orch_threads WHERE agent_id = ? ORDER BY updated_at DESC", [agentId])
        : db.all<ThreadRow>("SELECT * FROM orch_threads ORDER BY updated_at DESC");
      return rows.map(toThread);
    },
    messages(threadId, limit = 200) {
      return db
        .all<MessageRow>("SELECT * FROM (SELECT * FROM orch_messages WHERE thread_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC", [threadId, limit])
        .map(toMessage);
    },
    append(m) {
      if (!get(m.threadId)) throw new ServiceError("thread-not-found", 404, `unknown thread ${m.threadId}`);
      const msg = Message.parse({ ...m, id: newId("msg"), at: nowIso(now) });
      db.tx(() => {
        db.run("INSERT INTO orch_messages (id, thread_id, role, agent_id, run_id, text, cards, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
          msg.id, msg.threadId, msg.role, msg.agentId ?? null, msg.runId ?? null, msg.text, toJson(msg.cards), msg.at,
        ]);
        db.run("UPDATE orch_threads SET updated_at = ? WHERE id = ?", [msg.at, msg.threadId]);
      });
      deps.events?.publish({ type: "message.created", ...(msg.agentId ? { agentId: msg.agentId } : {}), ...(msg.runId ? { runId: msg.runId } : {}), data: msg });
      return msg;
    },
    create(agentId, title, channel: ChannelKind = "app") {
      const at = nowIso(now);
      const thread = Thread.parse({ id: newId("thr"), agentId, title, channel, createdAt: at, updatedAt: at });
      db.run("INSERT INTO orch_threads (id, agent_id, title, channel, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [
        thread.id, thread.agentId, thread.title, thread.channel, thread.createdAt, thread.updatedAt,
      ]);
      return thread;
    },
  };
}
