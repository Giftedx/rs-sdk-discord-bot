// The orchestrator database: one SQLite file with the instruction queue, the spend record,
// the events, the state snapshots and the timers that the AI sets.
import { chmodSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import type { EventKind, WakeKind } from '../shared/runtime';
import { continuationPrefix, parseContinuation } from '../shared/continuation';

export type DbEventType = EventKind | 'low_hp' | 'inventory_full' | 'watchdog' | 'wake_skipped' | 'boot';
export type { EventKind, WakeKind };

/** Restricts SQLite database, WAL, and SHM files to owner read/write (0o600) on POSIX platforms. */
export function chmodDbFiles(
  dbPath: string,
  deps: { platform?: NodeJS.Platform; chmod?: (path: string, mode: number) => void } = {},
): void {
  if ((deps.platform ?? process.platform) === 'win32' || dbPath === ':memory:' || dbPath === '') return;
  const chmod = deps.chmod ?? chmodSync;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      chmod(p, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

export type InstructionStatus = 'waiting' | 'running' | 'done' | 'stopped';

const DAY_MS = 86_400_000;

/** A result that a player can take further, with the request that it belongs to. */
export interface ResumeTarget {
  id: number;
  userId: string | null;
  request: string;
  outcome: string;
}

const RESUME_SQL = `
  SELECT step.id, root.user_id AS userId, root.text AS request, r.outcome
  FROM request_results r JOIN instructions step ON step.id = r.instruction_id
  JOIN instructions root ON root.id = r.root_id
  WHERE step.guild = ? AND root.guild = step.guild AND root.wake = 'instruction' AND step.user_id IS root.user_id
    AND root.status IN ('done', 'stopped') AND step.status IN ('done', 'stopped')
    AND r.outcome NOT IN ('done', 'reply', 'continuing') AND r.resumed_by IS NULL AND step.ended_at >= ?`;

export interface InstructionRow {
  id: number;
  guild: string;
  user: string;
  userId: string | null;
  text: string;
  wake: WakeKind;
  status: InstructionStatus;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  summary: string | null;
  usd: number;
}

export interface SpendRow {
  guild: string | null;
  instructionId: number | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  usd: number;
  time: number;
}

export interface EventRow {
  id: number;
  guild: string | null;
  type: DbEventType;
  text: string;
  data: unknown;
  time: number;
}

export interface TimerRow {
  id: number;
  guild: string;
  due: number;
  note: string;
  createdAt: number;
}

export interface ScriptStatRow {
  guild: string;
  name: string;
  runs: number;
  successes: number;
  totalMs: number;
  totalXp: number;
  lastRunAt: number | null;
  effects?: { samples: number; changed: number; last: string | null };
}

/** One item ledger row: the gains of one item in one 8x8-tile region, plane and source. */
export interface ItemLedgerRow {
  item: string;
  /** floor(x / 8) and floor(z / 8) of the tile where the gain was seen. */
  regionX: number;
  regionZ: number;
  plane: number;
  /** The saved script that ran, else 'instruction' (an instruction without a saved script) or 'manual'. */
  source: string;
  total: number;
  /** The number of gain events. */
  runs: number;
  firstAt: number;
  lastAt: number;
}

export interface FinishedQuestRow {
  name: string;
  at: number;
  instructionId: number | null;
}

export type FeatKind = 'level' | 'total' | 'quest' | 'death';

/** One lasting moment of the account. `by` is the player whose request did it, or null. */
export interface FeatRow {
  kind: FeatKind;
  /** The skill or the quest. Empty for a death and a total level. */
  name: string;
  /** The new level or the new total level. */
  value: number;
  /** The number of levels that a level feat gained. */
  gain: number;
  by: string | null;
  at: number;
}

/** What the requests of one player did for the account. */
export interface PartyRow { name: string; levels: number; quests: number; requests: number }

export interface Story {
  /** The time of the oldest feat or request, or null when nothing happened yet. */
  since: number | null;
  /** Newest first. */
  feats: FeatRow[];
  /** Most levels and quests first, then most requests. */
  party: PartyRow[];
  /** The number of players in the party. Can be more than party.length. */
  players: number;
}

/** The most finished quests that one guild keeps. The game has fewer quests; the cap stops a flood of invented names. */
export const MAX_FINISHED_QUESTS = 200;
const MAX_LEDGER_ITEM_CHARS = 100;
const MAX_LEDGER_SOURCE_CHARS = 40;
const MAX_QUEST_NAME_CHARS = 100;

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, c => `\\${c}`);

// Each entry moves the schema one version up. Never edit an entry that has shipped; add one.
const MIGRATIONS: string[] = [
  `CREATE TABLE instructions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     guild TEXT NOT NULL,
     user TEXT NOT NULL,
     text TEXT NOT NULL,
     wake TEXT NOT NULL DEFAULT 'instruction',
     status TEXT NOT NULL CHECK (status IN ('waiting','running','done','stopped')),
     created_at INTEGER NOT NULL,
     started_at INTEGER,
     ended_at INTEGER,
     summary TEXT,
     usd REAL NOT NULL DEFAULT 0
   );
   CREATE INDEX instructions_queue ON instructions (guild, status, id);
   CREATE TABLE spend (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     guild TEXT,
     instruction_id INTEGER,
     model TEXT NOT NULL,
     input_tokens INTEGER NOT NULL,
     output_tokens INTEGER NOT NULL,
     cache_read_tokens INTEGER NOT NULL DEFAULT 0,
     cache_write_tokens INTEGER NOT NULL DEFAULT 0,
     usd REAL NOT NULL,
     time INTEGER NOT NULL
   );
   CREATE INDEX spend_time ON spend (time);
   CREATE TABLE events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     guild TEXT,
     type TEXT NOT NULL,
     text TEXT NOT NULL,
     data TEXT,
     time INTEGER NOT NULL
   );
   CREATE INDEX events_time ON events (time);
   CREATE TABLE snapshots (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     guild TEXT,
     time INTEGER NOT NULL,
     json TEXT NOT NULL
   );
   CREATE INDEX snapshots_time ON snapshots (time);
   CREATE TABLE timers (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     guild TEXT NOT NULL,
     due INTEGER NOT NULL,
     note TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX timers_due ON timers (due);`,
  // Queue votes: a waiting row runs in the order of COALESCE(rank, id). message_id is the Discord
  // message that asked for it, so a reaction on that message finds the row.
  `ALTER TABLE instructions ADD COLUMN rank INTEGER;
   ALTER TABLE instructions ADD COLUMN message_id TEXT;
   CREATE INDEX instructions_message ON instructions (message_id);`,
  // The last bank and exchange the bot saw. They are only in the state while their window is open.
  `CREATE TABLE seen (
     guild TEXT NOT NULL,
     key TEXT NOT NULL,
     time INTEGER NOT NULL,
     json TEXT NOT NULL,
     PRIMARY KEY (guild, key)
   );`,
  // How many times the bot restarted while the row was running, without a clean stop.
  // recoverAfterRestart() stops a row at MAX_RESTARTS, so a request that crashes the bot does not
  // run again and again. requeueAfterShutdown() keeps a clean stop out of the count.
  `ALTER TABLE instructions ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0;`,
  // Per-guild query indexes for multi-guild deployments under a 1 MB SQLite page cache.
  `CREATE INDEX snapshots_guild_time ON snapshots (guild, time, id);
   CREATE INDEX events_guild_time ON events (guild, time, id);
   CREATE INDEX events_guild_id ON events (guild, id);
   CREATE INDEX spend_guild_time ON spend (guild, time);`,
  // Speeds up lastWakeAt(guild, wake) and keeping the newest review row per guild on prune.
  `CREATE INDEX IF NOT EXISTS instructions_guild_wake_created ON instructions (guild, wake, created_at);`,
  // Requester Discord user ID for per-user queue caps, self-vote blocking, and cancellation;
  // plus persisted per-guild operator pause state.
  `ALTER TABLE instructions ADD COLUMN user_id TEXT;
   CREATE INDEX instructions_guild_status_user ON instructions (guild, status, user_id);
   CREATE TABLE guild_state (
     guild TEXT PRIMARY KEY,
     paused INTEGER NOT NULL DEFAULT 0
   );`,
  // Persisted guild goal text, persisted queue votes (pruned with old instructions), and script run stats.
  `ALTER TABLE guild_state ADD COLUMN goal TEXT;
   CREATE TABLE queue_votes (
     instruction_id INTEGER NOT NULL,
     user_id TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (instruction_id, user_id)
   );
   CREATE TABLE script_stats (
     guild TEXT NOT NULL,
     name TEXT NOT NULL,
     runs INTEGER NOT NULL DEFAULT 0,
     successes INTEGER NOT NULL DEFAULT 0,
     total_ms INTEGER NOT NULL DEFAULT 0,
     total_xp INTEGER NOT NULL DEFAULT 0,
     last_run_at INTEGER,
     PRIMARY KEY (guild, name)
   );`,
  // Partial index for lastVisibleEvent (skipping item_gain/wake_skipped scans) and per-guild timer index.
  `CREATE INDEX IF NOT EXISTS events_visible_guild_id ON events (guild, id DESC) WHERE type NOT IN ('item_gain', 'wake_skipped');
   CREATE INDEX IF NOT EXISTS timers_guild_due ON timers (guild, due, id);`,
  // Since when a guild that has rows here is missing from the configuration (removed from GUILDS_FILE
  // or renamed); null while it is configured. pruneOrphanGuilds() deletes its rows once that is
  // longer ago than the instruction retention.
  `ALTER TABLE guild_state ADD COLUMN unconfigured_since INTEGER;`,
  // The structured goal (metric, target, baseline and autopilot) as JSON beside the goal text.
  `ALTER TABLE guild_state ADD COLUMN goal_spec TEXT;`,
  // The item ledger: item gains added up per 8x8-tile region (item_ledger.region_x = floor(x / 8)),
  // plane and source, kept 90 days after the last gain. The finished quests: one row per quest name.
  // IF NOT EXISTS: the step does not depend on its place in this list.
  `CREATE TABLE IF NOT EXISTS item_ledger (
     guild TEXT NOT NULL,
     item TEXT NOT NULL COLLATE NOCASE,
     region_x INTEGER NOT NULL,
     region_z INTEGER NOT NULL,
     plane INTEGER NOT NULL,
     source TEXT NOT NULL,
     total INTEGER NOT NULL,
     runs INTEGER NOT NULL,
     first_at INTEGER NOT NULL,
     last_at INTEGER NOT NULL,
     PRIMARY KEY (guild, item, region_x, region_z, plane, source)
   );
   CREATE INDEX IF NOT EXISTS item_ledger_last_at ON item_ledger (last_at);
   CREATE TABLE IF NOT EXISTS finished_quests (
     guild TEXT NOT NULL,
     name TEXT NOT NULL COLLATE NOCASE,
     at INTEGER NOT NULL,
     instruction_id INTEGER,
     PRIMARY KEY (guild, name)
   );`,
  // Receipt links have the same lifetime as the instruction. Old rows have no inferred outcome.
  `CREATE TABLE IF NOT EXISTS request_results (
     instruction_id INTEGER PRIMARY KEY,
     root_id INTEGER NOT NULL,
     outcome TEXT NOT NULL,
     receipt_id TEXT,
     resumed_by INTEGER
   );
   CREATE INDEX IF NOT EXISTS request_receipts ON request_results (receipt_id);
   CREATE INDEX IF NOT EXISTS request_roots ON request_results (root_id);
   CREATE INDEX IF NOT EXISTS request_resumes ON request_results (resumed_by);
   CREATE TRIGGER IF NOT EXISTS forget_request AFTER DELETE ON instructions BEGIN
     DELETE FROM request_results WHERE instruction_id = OLD.id OR root_id = OLD.id;
   END;
   CREATE TABLE IF NOT EXISTS script_effects (
     guild TEXT NOT NULL, name TEXT NOT NULL, samples INTEGER NOT NULL,
     changed INTEGER NOT NULL, last_effect TEXT, PRIMARY KEY (guild, name)
   );
   CREATE TRIGGER IF NOT EXISTS forget_effects AFTER DELETE ON script_stats BEGIN
     DELETE FROM script_effects WHERE guild = OLD.guild AND name = OLD.name;
   END;
   CREATE TRIGGER IF NOT EXISTS reset_effects AFTER UPDATE OF runs ON script_stats WHEN NEW.runs = 0 BEGIN
     DELETE FROM script_effects WHERE guild = OLD.guild AND name = OLD.name;
   END;`,
  // The feats: levels, quests, deaths and requests, each with the player whose request did it. No age
  // limit. The backfill reads what the event and instruction retention left. It names a player only
  // for a moment inside one of their requests, and for a quest only when the game announced it then.
  // A death names nobody. Rows from before the user_id column have only a display name. They get
  // the ID of the one player who used that name later, else they name nobody: a display name proves no
  // identity. An operator's row has no Discord message and no ID, so it names nobody too.
  `CREATE TABLE IF NOT EXISTS feats (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     guild TEXT NOT NULL,
     at INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('level','total','quest','death','request')),
     name TEXT NOT NULL DEFAULT '',
     value INTEGER NOT NULL DEFAULT 0,
     gain INTEGER NOT NULL DEFAULT 1,
     user_id TEXT,
     user TEXT
   );
   CREATE INDEX IF NOT EXISTS feats_guild_at ON feats (guild, at);
   INSERT INTO feats (guild, at, kind, name, value, gain, user_id, user)
   SELECT m.guild, m.at, m.kind, m.name, m.value, m.gain, i.user_id, i.user FROM (
     SELECT guild, time AS at, CASE type WHEN 'level_up' THEN 'level' WHEN 'total_level' THEN 'total' ELSE 'death' END AS kind,
       COALESCE(json_extract(data, '$.skill'), '') AS name,
       COALESCE(json_extract(data, '$.level'), json_extract(data, '$.total'), 0) AS value,
       MAX(1, COALESCE(json_extract(data, '$.level') - json_extract(data, '$.from'), 1)) AS gain,
       CASE WHEN type <> 'death' THEN (SELECT id FROM instructions r WHERE r.guild = events.guild AND r.started_at <= events.time
         AND COALESCE(r.ended_at, events.time) >= events.time ORDER BY r.started_at DESC LIMIT 1) END AS run
     FROM events WHERE guild IS NOT NULL AND type IN ('level_up', 'total_level', 'death') AND json_valid(data)
     UNION ALL
     SELECT guild, at, 'quest', name, 0, 1, CASE WHEN EXISTS (SELECT 1 FROM events e WHERE e.guild = q.guild
       AND e.type = 'quest' AND e.time BETWEEN q.at - 900000 AND q.at) THEN instruction_id END
     FROM finished_quests q
     UNION ALL
     SELECT guild, ended_at, 'request', '', 0, 1, id FROM instructions LEFT JOIN request_results ON instruction_id = id
     WHERE wake = 'instruction' AND status = 'done' AND ended_at IS NOT NULL AND COALESCE(outcome, '') NOT IN ('reply', 'failed')
   ) m LEFT JOIN instructions i ON i.id = m.run AND ((i.wake IN ('instruction', 'continue') AND i.user_id IS NOT NULL)
     OR (i.wake = 'instruction' AND i.message_id IS NOT NULL))
   ORDER BY m.at;
   UPDATE feats SET user_id = (SELECT MIN(user_id) FROM instructions i WHERE i.guild = feats.guild AND i.user = feats.user AND i.user_id IS NOT NULL)
   WHERE user IS NOT NULL AND user_id IS NULL
     AND (SELECT COUNT(DISTINCT user_id) FROM instructions i WHERE i.guild = feats.guild AND i.user = feats.user) = 1;
   UPDATE feats SET user = NULL WHERE user_id IS NULL;`,
];

/** Leaves out the next step of one request. A pattern of '' leaves out nothing. */
const NOT_HELD_SQL = "NOT (wake = 'continue' AND text LIKE ?)";
const heldPattern = (request: number | null): string => (request === null ? '' : `${continuationPrefix(request)}%`);
// Lower runs first. A continuation and an autopilot run come after every waiting instruction, so players
// can always interject; a continuation of a player request goes before an autopilot run.
const WAKE_PRIORITY_SQL = "CASE wake WHEN 'trigger_urgent' THEN 0 WHEN 'instruction' THEN 2 WHEN 'continue' THEN 3 WHEN 'autopilot' THEN 4 ELSE 1 END";
const wakePriority = (wake: WakeKind): number => (
  wake === 'trigger_urgent' ? 0 : wake === 'instruction' ? 2 : wake === 'continue' ? 3 : wake === 'autopilot' ? 4 : 1);

// instructions_queue reads only the waiting and running rows. The planner otherwise picks
// instructions_guild_wake_created and reads every finished autopilot row of the guild.
export const ACTIVE_WAKE_SQL = "SELECT 1 FROM instructions INDEXED BY instructions_queue WHERE guild = ? AND status IN ('waiting', 'running') AND wake = ? LIMIT 1";
// The summary names the number.
const MAX_RESTARTS = 3;
const GAVE_UP_SUMMARY = 'I restarted three times during this request, so I stopped it.';

// Retain the whole spend chain while a queued or interrupted step can still run.
const ACTIVE_CHAIN = `SELECT 1 FROM instructions AS active INDEXED BY instructions_queue
  WHERE active.guild = instructions.guild AND active.wake = 'continue'
    AND active.status IN ('waiting', 'running')
    AND (active.text GLOB 'Continue request #' || instructions.id || ' *'
      OR (instructions.wake = 'continue' AND substr(active.text, 1, instr(active.text, ' (step ')) =
          substr(instructions.text, 1, instr(instructions.text, ' (step '))))`;

export const SCHEMA_VERSION = MIGRATIONS.length;

type Raw = Record<string, unknown>;

const toInstruction = (r: Raw): InstructionRow => ({
  id: r.id as number,
  guild: r.guild as string,
  user: r.user as string,
  userId: (r.user_id as string | null) ?? null,
  text: r.text as string,
  wake: r.wake as WakeKind,
  status: r.status as InstructionStatus,
  createdAt: r.created_at as number,
  startedAt: (r.started_at as number | null) ?? null,
  endedAt: (r.ended_at as number | null) ?? null,
  summary: (r.summary as string | null) ?? null,
  usd: r.usd as number,
});

const toEvent = (r: Raw): EventRow => ({
  id: r.id as number,
  guild: (r.guild as string | null) ?? null,
  type: r.type as DbEventType,
  text: r.text as string,
  data: parseJson(r.data),
  time: r.time as number,
});

const parseJson = (s: unknown): unknown => {
  if (typeof s !== 'string') return null;
  try { return JSON.parse(s); } catch { return null; }
};

function isDefaultVisibleExclude(excludeTypes: readonly string[]): boolean {
  if (excludeTypes.length < 2) return false;
  let hasItemGain = false;
  let hasWakeSkipped = false;
  for (const t of excludeTypes) {
    if (t === 'item_gain') hasItemGain = true;
    else if (t === 'wake_skipped') hasWakeSkipped = true;
    else return false;
  }
  return hasItemGain && hasWakeSkipped;
}

export function openDb(path: string, now: () => number = Date.now) {
  const db = openFile(path);

  const saveOutcome = (id: number, root: number, outcome: string): void => {
    db.query(
      'INSERT INTO request_results (instruction_id, root_id, outcome) VALUES (?, ?, ?) ON CONFLICT (instruction_id) DO UPDATE SET root_id = excluded.root_id, outcome = excluded.outcome',
    ).run(id, root, outcome);
  };
  const reopenResult = (resumedBy: number): void => {
    db.query('UPDATE request_results SET resumed_by = NULL WHERE resumed_by = ?').run(resumedBy);
  };

  /** Ends a waiting row. It never ran, so the result that it was to take further is open again. */
  const endWaiting = (id: number, summary: string): boolean => {
    const row = db.query("UPDATE instructions SET status = 'stopped', ended_at = ?, summary = ? WHERE id = ? AND status = 'waiting' RETURNING wake, text").get(now(), summary, id) as { wake: string; text: string } | null;
    if (!row) return false;
    reopenResult(id);
    // The step before promised this one.
    const root = row.wake === 'continue' ? parseContinuation(row.text)?.rootId : undefined;
    if (root !== undefined) {
      db.query(`UPDATE request_results SET outcome = 'stopped' WHERE outcome = 'continuing'
        AND instruction_id = (SELECT MAX(instruction_id) FROM request_results WHERE root_id = ?)`).run(root);
    }
    return true;
  };

  /**
   * The row with the newest result, in any state: of the request that this message belongs to, else of this player
   * (never by display name). A plain reply is no result of a player.
   */
  const newestResult = (guild: string, by: { target: string } | { userId: string }): InstructionRow | null => {
    // "+guild": without it the planner reads every row of the guild to find the few of one message.
    const [where, value] = 'target' in by
      ? [`+i.guild = ?1 AND i.id IN (SELECT instruction_id FROM request_results WHERE root_id IN (
          SELECT id FROM instructions WHERE message_id = ?2 UNION SELECT root_id FROM request_results WHERE receipt_id = ?2))`, by.target]
      : ["i.guild = ?1 AND i.wake IN ('instruction', 'continue') AND i.status IN ('done', 'stopped') AND i.user_id = ?2 AND (r.outcome <> 'reply' OR (r.outcome IS NULL AND i.wake = 'continue'))", by.userId];
    const r = db.query(`SELECT i.*, r.root_id AS root FROM instructions i LEFT JOIN request_results r ON r.instruction_id = i.id
      WHERE ${where} ORDER BY i.ended_at DESC, i.id DESC LIMIT 1`).get(guild, value) as Raw | null;
    // A next step that was cancelled while it waited has no result, but it ended its request.
    const root = r && r.root === null ? parseContinuation(r.text as string)?.rootId : undefined;
    const before = root === undefined ? null
      : db.query('SELECT * FROM instructions WHERE id = (SELECT MAX(instruction_id) FROM request_results WHERE root_id = ?)').get(root) as Raw | null;
    return r && toInstruction(before ?? r);
  };

  let spendVer = 0;
  const pausedCache = new Map<string, boolean>();

  return {
    raw: db,
    schemaVersion(): number { return userVersion(db); },
    close(): void { db.close(); },
    /** Periodic SQLite maintenance after hourly pruning. */
    maintenance(): void {
      db.query("DELETE FROM events WHERE type = 'item_gain' AND time < ?").run(now() - DAY_MS);
      const mode = (db.query('PRAGMA auto_vacuum').get() as { auto_vacuum: number } | null)?.auto_vacuum;
      if (mode === 2) db.exec('PRAGMA incremental_vacuum(512);');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;');
      chmodDbFiles(path);
    },

    // Queue.
    enqueueInstruction(guild: string, user: string, text: string, wake: WakeKind = 'instruction', opts?: { priority?: boolean; userId?: string | null }): number {
      const userId = opts?.userId ?? null;
      if (opts?.priority) {
        return db.transaction(() => {
          const r = db.query(
            'INSERT INTO instructions (guild, user, user_id, text, wake, status, created_at, rank) VALUES (?, ?, ?, ?, ?, \'waiting\', ?, COALESCE((SELECT MIN(COALESCE(rank, id)) FROM instructions WHERE guild = ? AND status = \'waiting\'), 1) - 1) RETURNING id',
          ).get(guild, user, userId, text, wake, now(), guild) as { id: number };
          return r.id;
        })();
      }
      const r = db.query('INSERT INTO instructions (guild, user, user_id, text, wake, status, created_at) VALUES (?, ?, ?, ?, ?, \'waiting\', ?) RETURNING id')
        .get(guild, user, userId, text, wake, now()) as { id: number };
      return r.id;
    },
    getInstruction(id: number): InstructionRow | null {
      const r = db.query('SELECT * FROM instructions WHERE id = ?').get(id) as Raw | null;
      return r ? toInstruction(r) : null;
    },
    /** `held`: a request whose next step stays in the queue for now (its autopilot runs). */
    nextWaiting(guild: string, held: number | null = null): InstructionRow | null {
      const r = db.query(`SELECT * FROM instructions WHERE guild = ? AND status = 'waiting' AND ${NOT_HELD_SQL} ORDER BY ${WAKE_PRIORITY_SQL}, COALESCE(rank, id), id LIMIT 1`).get(guild, heldPattern(held)) as Raw | null;
      return r ? toInstruction(r) : null;
    },
    runningInstruction(guild: string): InstructionRow | null {
      const r = db.query('SELECT * FROM instructions WHERE guild = ? AND status = \'running\' ORDER BY id LIMIT 1').get(guild) as Raw | null;
      return r ? toInstruction(r) : null;
    },
    listQueue(guild: string): InstructionRow[] {
      return (db.query(`SELECT * FROM instructions WHERE guild = ? AND status IN ('waiting','running') ORDER BY status = 'waiting', ${WAKE_PRIORITY_SQL}, COALESCE(rank, id), id`).all(guild) as Raw[]).map(toInstruction);
    },
    /** Links a waiting row to the Discord message that asked for it. */
    setMessageId(id: number, messageId: string): void {
      db.query('UPDATE instructions SET message_id = ? WHERE id = ?').run(messageId, id);
    },
    /** The waiting row that this Discord message asked for, or null. */
    waitingByMessage(guild: string, messageId: string): number | null {
      const r = db.query('SELECT id FROM instructions WHERE guild = ? AND status = \'waiting\' AND message_id = ?').get(guild, messageId) as { id: number } | null;
      return r?.id ?? null;
    },
    /** The newest row that this Discord message asked for or shows the result of, in any status, or null. */
    rowByMessage(guild: string, messageId: string): InstructionRow | null {
      const r = db.query(`SELECT * FROM instructions WHERE +guild = ? AND id IN (
        SELECT id FROM instructions WHERE message_id = ? UNION SELECT instruction_id FROM request_results WHERE receipt_id = ?
      ) ORDER BY id DESC LIMIT 1`).get(guild, messageId, messageId) as Raw | null;
      return r ? toInstruction(r) : null;
    },
    /** The Discord message that asked for this row, or null. */
    messageIdOf(id: number): string | null {
      const r = db.query('SELECT message_id FROM instructions WHERE id = ?').get(id) as { message_id: string | null } | null;
      return r?.message_id ?? null;
    },
    /** Changes the text of a request that still waits. False when it started or ended. */
    updateWaitingText(id: number, text: string): boolean {
      return db.query("UPDATE instructions SET text = ? WHERE id = ? AND status = 'waiting' AND wake = 'instruction'").run(text, id).changes > 0;
    },
    /** The ids of the waiting rows, first to run first (urgent triggers first, then wakes, then instructions). */
    waitingOrder(guild: string): number[] {
      return (db.query(`SELECT id FROM instructions WHERE guild = ? AND status = 'waiting' ORDER BY ${WAKE_PRIORITY_SQL}, COALESCE(rank, id), id`).all(guild) as { id: number }[]).map(r => r.id);
    },
    /** Stores a new order of waiting rows, keeping wake priority tiers ahead of votable instructions. */
    setWaitingOrder(guild: string, ids: number[]): void {
      db.transaction(() => {
        const rows = ids.map(id => db.query('SELECT id, COALESCE(rank, id) AS k, wake FROM instructions WHERE id = ? AND guild = ? AND status = \'waiting\'').get(id, guild) as { id: number; k: number; wake: WakeKind } | null);
        if (rows.some(r => r === null)) return;
        const present = rows as { id: number; k: number; wake: WakeKind }[];
        const sorted = present.map(r => r.k).sort((a, b) => a - b);
        const ordered = [...present].sort((a, b) => wakePriority(a.wake) - wakePriority(b.wake));
        ordered.forEach((r, i) => db.query('UPDATE instructions SET rank = ? WHERE id = ?').run(sorted[i]!, r.id));
      })();
    },
    /** The created_at of the newest instruction of this wake kind, or null. For the daily review wake. */
    lastWakeAt(guild: string, wake: WakeKind): number | null {
      const r = db.query('SELECT MAX(created_at) AS t FROM instructions WHERE guild = ? AND wake = ?').get(guild, wake) as { t: number | null };
      return r.t ?? null;
    },
    countWaiting(guild: string, held: number | null = null): number {
      return (db.query(`SELECT COUNT(*) AS n FROM instructions WHERE guild = ? AND status = 'waiting' AND ${NOT_HELD_SQL}`).get(guild, heldPattern(held)) as { n: number }).n;
    },
    countWaitingByUser(guild: string, userId: string): number {
      return (db.query('SELECT COUNT(*) AS n FROM instructions WHERE guild = ? AND status = \'waiting\' AND user_id = ?').get(guild, userId) as { n: number }).n;
    },
    /** Whether the member has any kept instruction row in the guild, in any status. */
    hasInstructionFrom(guild: string, userId: string): boolean {
      return db.query("SELECT 1 FROM instructions WHERE guild = ? AND user_id = ? AND status IN ('waiting', 'running', 'done', 'stopped') LIMIT 1").get(guild, userId) !== null;
    },
    isPaused(guild: string): boolean {
      const cached = pausedCache.get(guild);
      if (cached !== undefined) return cached;
      const r = db.query('SELECT paused FROM guild_state WHERE guild = ?').get(guild) as { paused: number } | null;
      const paused = r?.paused === 1;
      pausedCache.set(guild, paused);
      return paused;
    },
    setPaused(guild: string, paused: boolean): void {
      db.query('INSERT INTO guild_state (guild, paused) VALUES (?, ?) ON CONFLICT (guild) DO UPDATE SET paused = excluded.paused').run(guild, paused ? 1 : 0);
      pausedCache.set(guild, paused);
    },
    getGoal(guild: string): string | null {
      const r = db.query('SELECT goal FROM guild_state WHERE guild = ?').get(guild) as { goal: string | null } | null;
      return r?.goal ?? null;
    },
    setGoal(guild: string, goal: string | null): void {
      db.query('INSERT INTO guild_state (guild, paused, goal) VALUES (?, 0, ?) ON CONFLICT (guild) DO UPDATE SET goal = excluded.goal').run(guild, goal);
    },
    /** The structured goal as stored (parsed JSON), or null. src/shared/goal.ts readGoalSpec() checks it. */
    getGoalSpec(guild: string): unknown {
      const r = db.query('SELECT goal_spec FROM guild_state WHERE guild = ?').get(guild) as { goal_spec: string | null } | null;
      return parseJson(r?.goal_spec ?? null);
    },
    setGoalSpec(guild: string, spec: unknown): void {
      const json = spec === null || spec === undefined ? null : JSON.stringify(spec);
      db.query('INSERT INTO guild_state (guild, paused, goal_spec) VALUES (?, 0, ?) ON CONFLICT (guild) DO UPDATE SET goal_spec = excluded.goal_spec').run(guild, json);
    },
    /** The daily review needs no game tab. A cancelled queue entry never used it. */
    lastGameWakeEnd(guild: string): number | null {
      const row = db.query(`SELECT MAX(ended_at) AS ended FROM instructions
        WHERE guild = ? AND started_at IS NOT NULL AND wake <> 'review'`).get(guild) as { ended: number | null };
      return row.ended;
    },
    saveRequestOutcome: saveOutcome,
    linkReceipt(id: number, messageId: string): void {
      db.query('UPDATE request_results SET receipt_id = ? WHERE instruction_id = ?').run(messageId, id);
    },
    /** The message that shows the result of this row, or null. */
    receiptOf(id: number): string | null {
      const r = db.query('SELECT receipt_id AS receipt FROM request_results WHERE instruction_id = ?').get(id) as { receipt: string | null } | null;
      return r?.receipt ?? null;
    },
    isReceipt(guild: string, messageId: string): boolean {
      return !!db.query(`SELECT 1 FROM request_results r JOIN instructions i ON i.id = r.instruction_id
        WHERE r.receipt_id = ? AND i.guild = ?`).get(messageId, guild);
    },
    /** The newest result in the channel from before the result of this row, or null. */
    resultBefore(guild: string, id: number): number | null {
      const r = db.query(`SELECT i.id FROM request_results r JOIN instructions i ON i.id = r.instruction_id
        WHERE i.guild = ? AND i.wake IN ('instruction', 'continue') AND i.status IN ('done', 'stopped') AND i.id <> ? AND r.receipt_id IS NOT NULL
        ORDER BY i.ended_at DESC, i.id DESC LIMIT 1`).get(guild, id) as { id: number } | null;
      return r?.id ?? null;
    },
    /** The newest result of a request: the row of its last step, or null. */
    lastResultOf(root: number): number | null {
      const r = db.query('SELECT instruction_id AS id FROM request_results WHERE root_id = ? ORDER BY instruction_id DESC LIMIT 1').get(root) as { id: number } | null;
      return r?.id ?? null;
    },
    requestOutcome(id: number): string | null {
      const row = db.query('SELECT outcome FROM request_results WHERE instruction_id = ?').get(id) as Raw | null;
      return row?.outcome as string ?? null;
    },
    newestResult,
    /** One result by the ID of its step, or null when it is done, too old or already resumed. */
    resumeTarget(guild: string, id: number): ResumeTarget | null {
      return db.query(`${RESUME_SQL} AND step.id = ?`).get(guild, now() - DAY_MS, id) as ResumeTarget | null;
    },
    markResumed(step: number, id: number): void {
      db.query('UPDATE request_results SET resumed_by = ? WHERE instruction_id = ? AND resumed_by IS NULL').run(id, step);
    },
    /** The result that this row takes further, with the request that it belongs to. */
    resumedFrom(id: number): (InstructionRow & { outcome: string; rootId: number }) | null {
      const r = db.query('SELECT i.*, r.outcome, r.root_id FROM instructions i JOIN request_results r ON r.instruction_id = i.id WHERE r.resumed_by = ?').get(id) as Raw | null;
      return r ? { ...toInstruction(r), outcome: r.outcome as string, rootId: r.root_id as number } : null;
    },
    /** The newest player instruction (or continuation of one) of the guild that ended (done or stopped), or null. */
    lastFinishedInstruction(guild: string): (InstructionRow & { outcome?: string }) | null {
      const r = db.query("SELECT i.*, r.outcome FROM instructions i LEFT JOIN request_results r ON i.id = r.instruction_id WHERE guild = ? AND wake IN ('instruction', 'continue') AND status IN ('done', 'stopped') ORDER BY ended_at DESC, id DESC LIMIT 1").get(guild) as Raw | null;
      return r ? { ...toInstruction(r), ...(r.outcome ? { outcome: r.outcome as string } : {}) } : null;
    },
    /** True when a row of this wake kind waits or runs. */
    hasActiveWake(guild: string, wake: WakeKind): boolean {
      return db.query(ACTIVE_WAKE_SQL).get(guild, wake) !== null;
    },
    /** Stops every waiting row of this wake kind. Returns the count. */
    cancelWaitingWakes(guild: string, wake: WakeKind, summary: string): number {
      return db.transaction(() => {
        const rows = db.query("SELECT id FROM instructions INDEXED BY instructions_queue WHERE guild = ? AND status = 'waiting' AND wake = ?").all(guild, wake) as { id: number }[];
        for (const { id } of rows) endWaiting(id, summary);
        return rows.length;
      })();
    },
    addQueueVote(instructionId: number, userId: string): boolean {
      return db.query('INSERT OR IGNORE INTO queue_votes (instruction_id, user_id, created_at) VALUES (?, ?, ?)').run(instructionId, userId, now()).changes === 1;
    },
    removeQueueVote(instructionId: number, userId: string): boolean {
      return db.query('DELETE FROM queue_votes WHERE instruction_id = ? AND user_id = ?').run(instructionId, userId).changes === 1;
    },
    getQueueVotes(instructionId: number): string[] {
      return (db.query('SELECT user_id FROM queue_votes WHERE instruction_id = ? ORDER BY created_at, user_id').all(instructionId) as { user_id: string }[]).map(r => r.user_id);
    },
    countQueueVotes(instructionId: number): number {
      return (db.query('SELECT COUNT(*) AS n FROM queue_votes WHERE instruction_id = ?').get(instructionId) as { n: number }).n;
    },
    recordScriptRun(guild: string, name: string, opts: { ok: boolean; durationMs: number; xpGained?: number; effect?: string | null; at?: number }): void {
      const ms = Number.isFinite(opts.durationMs) && opts.durationMs > 0 ? Math.round(opts.durationMs) : 0;
      const xp = typeof opts.xpGained === 'number' && Number.isFinite(opts.xpGained) && opts.xpGained > 0 ? Math.round(opts.xpGained) : 0;
      const at = opts.at ?? now();
      db.transaction(() => {
        db.query(`
          INSERT INTO script_stats (guild, name, runs, successes, total_ms, total_xp, last_run_at)
          VALUES (?, ?, 1, ?, ?, ?, ?)
          ON CONFLICT (guild, name) DO UPDATE SET
            runs = script_stats.runs + 1,
            successes = script_stats.successes + excluded.successes,
            total_ms = script_stats.total_ms + excluded.total_ms,
            total_xp = script_stats.total_xp + excluded.total_xp,
            last_run_at = excluded.last_run_at
        `).run(guild, name, opts.ok ? 1 : 0, ms, xp, at);
        // Undefined means no comparable snapshots. Null means comparable with no observed change.
        if (opts.effect !== undefined) db.query(`
          INSERT INTO script_effects (guild, name, samples, changed, last_effect) VALUES (?, ?, 1, ?, ?)
          ON CONFLICT (guild, name) DO UPDATE SET samples = samples + 1,
            changed = changed + excluded.changed, last_effect = excluded.last_effect
        `).run(guild, name, opts.effect ? 1 : 0, opts.effect);
      })();
    },
    listScriptStats(guild: string): ScriptStatRow[] {
      return (db.query('SELECT * FROM script_stats LEFT JOIN script_effects USING (guild, name) WHERE guild = ? ORDER BY runs DESC, name ASC').all(guild) as Raw[]).map(r => ({
        guild: r.guild as string,
        name: r.name as string,
        runs: r.runs as number,
        successes: r.successes as number,
        totalMs: r.total_ms as number,
        totalXp: r.total_xp as number,
        ...(r.samples ? { effects: { samples: Number(r.samples), changed: Number(r.changed), last: r.last_effect as string | null } } : {}),
        lastRunAt: (r.last_run_at as number | null) ?? null,
      }));
    },
    resetScriptStats(guild: string, name: string): boolean {
      return db.query(
        'UPDATE script_stats SET runs = 0, successes = 0, total_ms = 0, total_xp = 0, last_run_at = NULL WHERE guild = ? AND name = ?',
      ).run(guild, name).changes > 0;
    },
    deleteScriptStats(guild: string, name: string): boolean {
      return db.query('DELETE FROM script_stats WHERE guild = ? AND name = ?').run(guild, name).changes > 0;
    },
    /** Keeps one moment of the account for good, with the player whose request did it. */
    addFeat(guild: string, feat: { kind: FeatKind | 'request'; name?: string; value?: number; gain?: number }, by?: { user: string; userId: string | null } | null): void {
      const credit = by?.userId ? by : null;
      db.query('INSERT INTO feats (guild, at, kind, name, value, gain, user_id, user) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(guild, now(), feat.kind, feat.name ?? '', feat.value ?? 0, feat.gain ?? 1, credit?.userId ?? null, credit?.user ?? null);
    },
    /** The story of the account: its newest feats and the players who made them, from `from` on. */
    story(guild: string, opts: { from?: number; feats?: number; party?: number } = {}): Story {
      const from = opts.from ?? 0;
      const feats = db.query(`SELECT kind, name, value, gain, user AS "by", at FROM feats
        WHERE guild = ? AND at >= ? AND kind <> 'request' ORDER BY at DESC, id DESC LIMIT ?`).all(guild, from, opts.feats ?? 5_000) as FeatRow[];
      // MAX(id) makes SQLite take `user` from the newest row, so a renamed player shows the new name.
      const party = (db.query(`SELECT user AS name, MAX(id) AS newest,
          SUM(CASE kind WHEN 'level' THEN gain ELSE 0 END) AS levels, SUM(kind = 'quest') AS quests, SUM(kind = 'request') AS requests
        FROM feats WHERE guild = ? AND at >= ? AND user_id IS NOT NULL GROUP BY user_id
        ORDER BY levels + quests DESC, requests DESC, newest DESC`).all(guild, from) as (PartyRow & { newest: number })[])
        .filter(p => p.levels + p.quests + p.requests > 0)
        .map(({ name, levels, quests, requests }) => ({ name, levels, quests, requests }));
      const since = (db.query('SELECT MIN(at) AS at FROM feats WHERE guild = ? AND at >= ?').get(guild, from) as { at: number | null }).at;
      return { since, feats, party: party.slice(0, opts.party ?? 6), players: party.length };
    },
    /** Takes one player out of the story. The feats stay, without a name. Returns the count of changed rows. */
    forgetPlayer(guild: string, userId: string): number {
      return db.query('UPDATE feats SET user_id = NULL, user = NULL WHERE guild = ? AND user_id = ?').run(guild, userId).changes;
    },
    /** Returns false when the row is not waiting, so two callers cannot start one instruction. */
    startInstruction(id: number): boolean {
      return db.query('UPDATE instructions SET status = \'running\', started_at = ? WHERE id = ? AND status = \'waiting\'').run(now(), id).changes === 1;
    },
    /** Returns false when the row does not run: a row that already ended keeps its result. */
    finishInstruction(id: number, status: 'done' | 'stopped', summary: string, usd: number): boolean {
      return db.query('UPDATE instructions SET status = ?, ended_at = ?, summary = ?, usd = ? WHERE id = ? AND status = \'running\'').run(status, now(), summary, usd, id).changes === 1;
    },
    /** Stops one waiting instruction. Returns false when it is not waiting. */
    cancelWaiting(id: number, summary = 'Removed from the queue.'): boolean {
      return db.transaction(() => endWaiting(id, summary))();
    },
    /**
     * A clean stop cut this instruction: it goes back to waiting now, so the restart does not
     * count toward MAX_RESTARTS. Returns false when the row is not running. The row keeps started_at:
     * a waiting row that has it did a part of its work before.
     */
    requeueAfterShutdown(id: number): boolean {
      return db.query('UPDATE instructions SET status = \'waiting\' WHERE id = ? AND status = \'running\'').run(id).changes === 1;
    },
    /**
     * After a restart no instruction runs. Each running row goes back to waiting, and returns the
     * count of these. A row that was running at MAX_RESTARTS restarts is stopped. unshownResults() has
     * the player requests among those.
     */
    recoverAfterRestart(): number {
      return db.transaction(() => {
        db.query('UPDATE instructions SET restarts = restarts + 1 WHERE status = \'running\'').run();
        const ended = db.query('UPDATE instructions SET status = \'stopped\', ended_at = ?, summary = ? WHERE status = \'running\' AND restarts >= ? RETURNING id, wake, text')
          .all(now(), GAVE_UP_SUMMARY, MAX_RESTARTS) as { id: number; wake: string; text: string }[];
        for (const row of ended) {
          // The outcome is on this row, so a player goes on from here and not from the step before.
          const root = row.wake === 'instruction' ? row.id : row.wake === 'continue' ? parseContinuation(row.text)?.rootId : undefined;
          if (root !== undefined) saveOutcome(row.id, root, 'stopped');
          reopenResult(row.id);
        }
        return db.query('UPDATE instructions SET status = \'waiting\' WHERE status = \'running\'').run().changes;
      })();
    },
    /**
     * The player requests of the last day that ended with a result that no message shows. The message of the row
     * `other` can still change to its result, so that row is not here, unless the third restart ended it: that is
     * news, and it gets a new message.
     */
    unshownResults(guild: string, other: number | null): InstructionRow[] {
      return (db.query(`SELECT i.* FROM instructions i JOIN request_results r ON r.instruction_id = i.id
        WHERE i.guild = ? AND i.ended_at >= ? AND r.receipt_id IS NULL AND (i.id IS NOT ? OR i.restarts >= ?) ORDER BY i.id`)
        .all(guild, now() - DAY_MS, other, MAX_RESTARTS) as Raw[]).map(toInstruction);
    },
    /**
     * The newest results of the last day that promised a next step which somebody cancelled: their row is done, and
     * their outcome is stopped. The bot can stop before their message says so.
     */
    brokenPromises(guild: string): number[] {
      return (db.query(`SELECT i.id FROM instructions i JOIN request_results r ON r.instruction_id = i.id
        WHERE i.guild = ? AND i.ended_at >= ? AND i.status = 'done' AND r.outcome = 'stopped' AND r.resumed_by IS NULL ORDER BY i.id DESC LIMIT 5`)
        .all(guild, now() - DAY_MS) as { id: number }[]).map(r => r.id);
    },

    // Spend.
    /** Monotonic counter incremented whenever spend rows are inserted or pruned, for coherent in-memory caches. */
    spendVersion(): number { return spendVer; },
    recordSpend(row: Omit<SpendRow, 'time'> & { time?: number }): void {
      db.query('INSERT INTO spend (guild, instruction_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, usd, time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.guild, row.instructionId, row.model, row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens, row.usd, row.time ?? now());
      spendVer++;
    },
    /** Total USD of the rows with from <= time < to, optionally scoped to one guild. */
    spendBetween(from: number, to: number, guild?: string | null): number {
      if (typeof guild === 'string') {
        return (db.query('SELECT COALESCE(SUM(usd), 0) AS s FROM spend WHERE guild = ? AND time >= ? AND time < ?').get(guild, from, to) as { s: number }).s;
      }
      return (db.query('SELECT COALESCE(SUM(usd), 0) AS s FROM spend WHERE time >= ? AND time < ?').get(from, to) as { s: number }).s;
    },

    // Events.
    addEvent(guild: string | null, type: DbEventType, text: string, data?: unknown): number {
      const r = db.query('INSERT INTO events (guild, type, text, data, time) VALUES (?, ?, ?, ?, ?) RETURNING id')
        .get(guild, type, text, data === undefined ? null : JSON.stringify(data), now()) as { id: number };
      return r.id;
    },
    /**
     * USD that a player request used: the spend rows of the player instruction `rootId` and of each
     * 'continue' row of the guild whose text starts with "Continue request #<rootId> "
     * (src/shared/continuation.ts continuationPrefix). The spend table, not instructions.usd: a run that a
     * restart cut short stores no usd, but its model calls have spend rows. substr() compares the prefix
     * as plain text, so no character in it acts as a wildcard.
     */
    requestSpend(guild: string, rootId: number): number {
      const prefix = `Continue request #${rootId} `;
      return (db.query(`
        SELECT COALESCE(SUM(usd), 0) AS s FROM spend WHERE instruction_id IN (
          SELECT id FROM instructions WHERE id = ? AND guild = ?
          UNION ALL
          SELECT id FROM instructions INDEXED BY instructions_guild_wake_created
          WHERE guild = ? AND wake = 'continue' AND substr(text, 1, ?) = ?)
      `).get(rootId, guild, guild, prefix.length, prefix) as { s: number }).s;
    },
    /** Count server alerts from this request only. Another player can act between steps. */
    requestQuests(guild: string, root: number, current: number): number {
      return (db.query(`
        WITH RECURSIVE roots (id) AS (
          SELECT ? UNION SELECT r.root_id FROM request_results r JOIN roots ON r.resumed_by = roots.id
        )
        SELECT COUNT(*) AS n FROM events
        WHERE guild = ? AND type = 'quest' AND type NOT IN ('item_gain', 'wake_skipped') AND json_valid(data)
          AND json_extract(data, '$.instructionId') IN (
            SELECT ? UNION ALL SELECT instruction_id FROM request_results WHERE root_id IN (SELECT id FROM roots)
          )
      `).get(root, guild, current) as { n: number }).n;
    },
    /** The count of events of one type and guild at or after `since`. For the quests goal metric. */
    countEventsSince(guild: string, type: DbEventType, since: number): number {
      return (db.query('SELECT COUNT(*) AS n FROM events WHERE guild = ? AND type = ? AND time >= ?').get(guild, type, since) as { n: number }).n;
    },
    recentEvents(limit = 20, guild?: string): EventRow[] {
      const rows = (guild === undefined
        ? db.query('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit)
        : db.query('SELECT * FROM events WHERE guild = ? ORDER BY id DESC LIMIT ?').all(guild, limit)) as Raw[];
      return rows.map(toEvent);
    },
    lastVisibleEvent(guild: string, excludeTypes: readonly DbEventType[] = []): EventRow | null {
      // Literal NOT IN matches the partial index predicate in SQLite's planner; bound params cannot.
      const r = (isDefaultVisibleExclude(excludeTypes)
        ? db.query("SELECT * FROM events WHERE guild = ? AND type NOT IN ('item_gain', 'wake_skipped') ORDER BY id DESC LIMIT 1").get(guild)
        : excludeTypes.length > 0
          ? db.query(`SELECT * FROM events WHERE guild = ? AND type NOT IN (${excludeTypes.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`).get(guild, ...excludeTypes)
          : db.query('SELECT * FROM events WHERE guild = ? ORDER BY id DESC LIMIT 1').get(guild)) as Raw | null;
      return r ? toEvent(r) : null;
    },

    // The last thing of a kind that the bot saw, such as the bank. One row per guild and key.
    setSeen(guild: string, key: string, value: unknown, time = now()): void {
      db.query('INSERT INTO seen (guild, key, time, json) VALUES (?, ?, ?, ?) ON CONFLICT (guild, key) DO UPDATE SET time = excluded.time, json = excluded.json').run(guild, key, time, JSON.stringify(value));
    },
    getSeen<T = unknown>(guild: string, key: string): { time: number; value: T } | null {
      const r = db.query('SELECT time, json FROM seen WHERE guild = ? AND key = ?').get(guild, key) as Raw | null;
      return r ? { time: r.time as number, value: parseJson(r.json) as T } : null;
    },

    // Snapshots.
    addSnapshot(guild: string | null, state: unknown, time = now()): void {
      db.query('INSERT INTO snapshots (guild, time, json) VALUES (?, ?, ?)').run(guild, time, JSON.stringify(state));
    },
    latestSnapshot<T = unknown>(guild?: string | null): { time: number; state: T } | null {
      const r = (guild === undefined
        ? db.query('SELECT time, json FROM snapshots ORDER BY time DESC, id DESC LIMIT 1').get()
        : db.query('SELECT time, json FROM snapshots WHERE guild IS ? ORDER BY time DESC, id DESC LIMIT 1').get(guild)) as Raw | null;
      return r ? { time: r.time as number, state: parseJson(r.json) as T } : null;
    },
    // Oldest first. For the XP per hour of the status card, the XP chart and the XP of the daily recap.
    // The bot writes a row when the state changes (and a heartbeat while in the game), so the rows are
    // a step function: the first item is the state at `since`, which is the newest older row re-dated
    // to `since` (when there is one and no row has exactly that time).
    snapshotsSince<T = unknown>(guild: string | null, since: number, limit = 5_000): { time: number; state: T }[] {
      const rows = db.query('SELECT time, json FROM snapshots WHERE guild IS ? AND time >= ? ORDER BY time ASC, id ASC LIMIT ?').all(guild, since, limit) as Raw[];
      const out = rows.map(r => ({ time: r.time as number, state: parseJson(r.json) as T }));
      if (out[0]?.time === since) return out;
      const before = db.query('SELECT json FROM snapshots WHERE guild IS ? AND time < ? ORDER BY time DESC, id DESC LIMIT 1').get(guild, since) as Raw | null;
      return before ? [{ time: since, state: parseJson(before.json) as T }, ...out] : out;
    },
    // For the daily recap after a restart. Item gains are the most rows, so every other kind comes
    // first, each part newest first: a limit never drops a level-up or a death for an item gain.
    eventsSince(guild: string | null, since: number, limit = 10_000): { time: number; type: DbEventType; data: unknown }[] {
      const rows = db.query('SELECT time, type, data FROM events WHERE guild IS ? AND time >= ? ORDER BY type = \'item_gain\', id DESC LIMIT ?').all(guild, since, limit) as Raw[];
      return rows.map(r => ({ time: r.time as number, type: r.type as DbEventType, data: parseJson(r.data) }));
    },
    pruneSnapshots(before: number): number {
      return db.query('DELETE FROM snapshots WHERE time < ?').run(before).changes;
    },
    pruneEvents(before: number): number {
      return db.query('DELETE FROM events WHERE time < ?').run(before).changes;
    },
    pruneOldInstructions(before: number): number {
      return db.transaction(() => {
        const deleted = db.query(`
          DELETE FROM instructions
          WHERE status IN ('done', 'stopped')
            AND COALESCE(ended_at, created_at) < ?
            AND NOT EXISTS (${ACTIVE_CHAIN})
            AND (
              wake != 'review'
              OR id != COALESCE((
                SELECT i2.id FROM instructions i2
                WHERE i2.guild = instructions.guild AND i2.wake = 'review'
                ORDER BY i2.created_at DESC, i2.id DESC
                LIMIT 1
              ), -1)
            )
        `).run(before).changes;
        db.query('DELETE FROM queue_votes WHERE instruction_id NOT IN (SELECT id FROM instructions)').run();
        return deleted;
      })();
    },
    /**
     * Rows of guilds that are not in `configured` (removed from GUILDS_FILE, or renamed: the guild
     * key is its name). Their waiting and running instructions stop now, so they never run and the
     * instruction retention covers them. A guild missing since before `before` loses every row it
     * has here: instructions (the newest review too), queue votes, timers, goal and pause, seen
     * values and script stats. A guild configured again before that keeps them, except its stopped
     * queue. Configured guilds are never touched, detached ones included. Returns the count of
     * stopped instructions and the purged guild names.
     */
    pruneOrphanGuilds(configured: readonly string[], before: number): { stopped: number; purged: string[] } {
      // An empty set would make every guild an orphan: never act on it.
      if (configured.length === 0) return { stopped: 0, purged: [] };
      const inSet = configured.map(() => '?').join(', ');
      return db.transaction(() => {
        const t = now();
        const orphans = (db.query(`
          SELECT guild FROM instructions UNION SELECT guild FROM timers UNION SELECT guild FROM guild_state
          UNION SELECT guild FROM seen UNION SELECT guild FROM script_stats
          UNION SELECT guild FROM item_ledger UNION SELECT guild FROM finished_quests UNION SELECT guild FROM feats
        `).all() as { guild: string }[]).map(r => r.guild).filter(g => !configured.includes(g));
        db.query(`UPDATE guild_state SET unconfigured_since = NULL WHERE unconfigured_since IS NOT NULL AND guild IN (${inSet})`).run(...configured);
        const mark = db.query('INSERT INTO guild_state (guild, paused, unconfigured_since) VALUES (?, 0, ?) ON CONFLICT (guild) DO UPDATE SET unconfigured_since = COALESCE(guild_state.unconfigured_since, excluded.unconfigured_since)');
        for (const g of orphans) mark.run(g, t);
        const stopped = db.query(`UPDATE instructions SET status = 'stopped', ended_at = ?, summary = 'Stopped: this guild is no longer configured.' WHERE status IN ('waiting', 'running') AND guild NOT IN (${inSet})`)
          .run(t, ...configured).changes;
        const purged = (db.query(`SELECT guild FROM guild_state WHERE unconfigured_since < ? AND guild NOT IN (${inSet}) ORDER BY guild`).all(before, ...configured) as { guild: string }[]).map(r => r.guild);
        for (const g of purged) {
          for (const table of ['instructions', 'timers', 'seen', 'script_stats', 'item_ledger', 'finished_quests', 'feats', 'guild_state']) {
            db.query(`DELETE FROM ${table} WHERE guild = ?`).run(g);
          }
          pausedCache.delete(g);
        }
        if (purged.length > 0) db.query('DELETE FROM queue_votes WHERE instruction_id NOT IN (SELECT id FROM instructions)').run();
        return { stopped, purged };
      })();
    },
    // Item ledger and finished quests.
    /** Adds one gain event: each item adds its count to the row of its region, plane and source, and one run. */
    addItemGains(guild: string, items: readonly { name: string; count: number }[], at: { x: number; z: number; plane: number }, source: string, time = now()): void {
      if (![at.x, at.z, at.plane].every(Number.isFinite)) return;
      const rx = Math.floor(at.x / 8);
      const rz = Math.floor(at.z / 8);
      const plane = Math.trunc(at.plane);
      const src = source.slice(0, MAX_LEDGER_SOURCE_CHARS).toWellFormed() || 'manual';
      const add = db.query(`
        INSERT INTO item_ledger (guild, item, region_x, region_z, plane, source, total, runs, first_at, last_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT (guild, item, region_x, region_z, plane, source) DO UPDATE SET
          total = item_ledger.total + excluded.total,
          runs = item_ledger.runs + 1,
          last_at = excluded.last_at
      `);
      db.transaction(() => {
        for (const it of items) {
          const name = it.name.trim().slice(0, MAX_LEDGER_ITEM_CHARS).toWellFormed();
          if (!name || !Number.isFinite(it.count)) continue;
          const count = Math.round(it.count);
          if (count <= 0) continue;
          add.run(guild, name, rx, rz, plane, src, count, time, time);
        }
      })();
    },
    /**
     * The ledger rows of the items whose name contains `query` (a plural also tries the singular),
     * the exact name first, then the largest totals.
     */
    itemLedger(guild: string, query: string, limit = 20): ItemLedgerRow[] {
      const q = query.replace(/\s+/g, ' ').trim().slice(0, MAX_LEDGER_ITEM_CHARS);
      const cap = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 20;
      if (!q) return [];
      const find = (term: string) => db.query(`
        SELECT * FROM item_ledger WHERE guild = ? AND item LIKE ? ESCAPE '\\'
        ORDER BY item = ? DESC, total DESC, last_at DESC, rowid ASC LIMIT ?
      `).all(guild, `%${escapeLike(term)}%`, term, cap) as Raw[];
      let rows = find(q);
      if (rows.length === 0 && q.length > 3 && /s$/i.test(q)) rows = find(q.slice(0, -1));
      return rows.map(r => ({
        item: r.item as string,
        regionX: r.region_x as number,
        regionZ: r.region_z as number,
        plane: r.plane as number,
        source: r.source as string,
        total: r.total as number,
        runs: r.runs as number,
        firstAt: r.first_at as number,
        lastAt: r.last_at as number,
      }));
    },
    pruneItemLedger(before: number): number {
      return db.query('DELETE FROM item_ledger WHERE last_at < ?').run(before).changes;
    },
    /** Stores a finished quest once per guild. A second record keeps the first time. Throws at MAX_FINISHED_QUESTS. */
    recordQuest(guild: string, name: string, instructionId: number | null, time = now()): { added: boolean; at: number } {
      const quest = name.replace(/\s+/g, ' ').trim().slice(0, MAX_QUEST_NAME_CHARS).toWellFormed();
      if (!quest) throw new Error('the quest name is empty');
      return db.transaction(() => {
        const old = db.query('SELECT at FROM finished_quests WHERE guild = ? AND name = ?').get(guild, quest) as { at: number } | null;
        if (old) return { added: false, at: old.at };
        const n = (db.query('SELECT COUNT(*) AS n FROM finished_quests WHERE guild = ?').get(guild) as { n: number }).n;
        if (n >= MAX_FINISHED_QUESTS) throw new Error(`a guild keeps at most ${MAX_FINISHED_QUESTS} finished quests`);
        db.query('INSERT INTO finished_quests (guild, name, at, instruction_id) VALUES (?, ?, ?, ?)').run(guild, quest, time, instructionId);
        return { added: true, at: time };
      })();
    },
    /** Replaces a record that was wrong with the real end of the quest. The feat of the wrong record goes too. */
    redoQuest(guild: string, name: string, instructionId: number | null, time = now()): void {
      db.transaction(() => {
        db.query('UPDATE finished_quests SET at = ?, instruction_id = ? WHERE guild = ? AND name = ?').run(time, instructionId, guild, name);
        db.query("DELETE FROM feats WHERE guild = ? AND kind = 'quest' AND name = ?").run(guild, name);
      })();
    },
    /** The finished quests of a guild, newest first. */
    finishedQuests(guild: string): FinishedQuestRow[] {
      return (db.query('SELECT name, at, instruction_id FROM finished_quests WHERE guild = ? ORDER BY at DESC, rowid DESC').all(guild) as Raw[])
        .map(r => ({ name: r.name as string, at: r.at as number, instructionId: (r.instruction_id as number | null) ?? null }));
    },

    pruneOldSpend(before: number): number {
      const changes = db.query(`DELETE FROM spend WHERE time < ? AND NOT EXISTS (SELECT 1 FROM instructions WHERE id = spend.instruction_id AND EXISTS (${ACTIVE_CHAIN}))`).run(before).changes;
      if (changes > 0) spendVer++;
      return changes;
    },

    // Timers.
    addTimer(guild: string, due: number, note: string): number {
      const r = db.query('INSERT INTO timers (guild, due, note, created_at) VALUES (?, ?, ?, ?) RETURNING id').get(guild, due, note, now()) as { id: number };
      return r.id;
    },
    dueTimers(guild: string, at = now()): TimerRow[] {
      return (db.query('SELECT * FROM timers WHERE guild = ? AND due <= ? ORDER BY due, id').all(guild, at) as Raw[])
        .map(r => ({ id: r.id as number, guild: r.guild as string, due: r.due as number, note: r.note as string, createdAt: r.created_at as number }));
    },
    listTimers(guild: string): TimerRow[] {
      return (db.query('SELECT * FROM timers WHERE guild = ? ORDER BY due, id').all(guild) as Raw[])
        .map(r => ({ id: r.id as number, guild: r.guild as string, due: r.due as number, note: r.note as string, createdAt: r.created_at as number }));
    },
    deleteTimer(id: number): boolean {
      return db.query('DELETE FROM timers WHERE id = ?').run(id).changes === 1;
    },
    deleteTimerForGuild(guild: string, id: number): boolean {
      return db.query('DELETE FROM timers WHERE id = ? AND guild = ?').run(id, guild).changes === 1;
    },
    fireTimer(timerId: number, guild: string, user: string, text: string): number | null {
      return db.transaction(() => {
        if (db.query('DELETE FROM timers WHERE id = ? AND guild = ?').run(timerId, guild).changes !== 1) return null;
        const r = db.query('INSERT INTO instructions (guild, user, text, wake, status, created_at) VALUES (?, ?, ?, \'timer\', \'waiting\', ?) RETURNING id')
          .get(guild, user, text, now()) as { id: number };
        return r.id;
      })();
    },
  };
}

export type OrchestratorDb = ReturnType<typeof openDb>;

/** Opens the file and brings it to the schema of this program. A file that cannot be used is closed again. */
function openFile(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (userVersion(db) === 0) {
      try { db.exec('PRAGMA auto_vacuum = INCREMENTAL;'); } catch { /* ignore if unsupported */ }
    }
    db.exec('PRAGMA journal_mode = WAL; PRAGMA cache_size = -1024; PRAGMA temp_store = FILE;');
    // A DELETE overwrites the freed bytes, so the Discord text, display names and summaries that
    // pruning removes are not left in the file (or in its backups). ON, not FAST: FAST leaves the
    // overflow pages of a long row on the freelist unchanged, and a bot.sqlite created before
    // auto_vacuum keeps its freelist. The setting is per connection, so every open sets it.
    db.exec('PRAGMA secure_delete = ON;');
    migrate(db);
    ensurePerformanceIndexes(db);
    chmodDbFiles(path);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function userVersion(db: Database): number {
  return (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
}

function ensurePerformanceIndexes(db: Database): void {
  const existing = db.query(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('spend_instruction', 'instructions_finished_player', 'events_guild_type_time')",
  ).all() as { name: string }[];
  if (existing.length === 3) return;
  const tables = db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('spend', 'instructions', 'events')",
  ).all() as { name: string }[];
  if (tables.length < 3) return;
  db.transaction(() => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS spend_instruction ON spend (instruction_id);
      CREATE INDEX IF NOT EXISTS instructions_finished_player ON instructions (guild, ended_at DESC, id DESC) WHERE wake IN ('instruction', 'continue') AND status IN ('done', 'stopped');
      CREATE INDEX IF NOT EXISTS events_guild_type_time ON events (guild, type, time);
    `);
  }).immediate();
}

function migrate(db: Database): void {
  db.transaction(() => {
    const from = userVersion(db);
    if (from > MIGRATIONS.length) throw new Error(`The database schema version ${from} is newer than this program (${MIGRATIONS.length}).`);
    for (let v = from; v < MIGRATIONS.length; v++) {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    }
  }).immediate();
}
