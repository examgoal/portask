import { DatabaseSync } from "node:sqlite"
import type { LocalStore, LogLine, OperationRecord, RunFilter, RunState } from "portask/local"
import { UserError } from "../errors.ts"

const SCHEMA_VERSION = 2

/** Keeps dev runs in a file, so they survive restarts of `portask dev`. */
export class SqliteStore implements LocalStore {
  readonly #db: DatabaseSync
  readonly #statements: ReturnType<typeof prepare>

  constructor(file: string) {
    this.#db = new DatabaseSync(file)
    // Two dev servers would both resume the same runs, so the first one keeps the file to itself. The
    // lock ends with the process, even after a crash.
    try {
      this.#db.exec("PRAGMA busy_timeout = 500; PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL;")
      this.#db.exec("PRAGMA synchronous = NORMAL; BEGIN IMMEDIATE; COMMIT;")
    } catch (error) {
      this.#db.close()
      const { message } = error as Error
      if (/locked/.test(message)) throw new UserError("Another `portask dev` is already running in this project")
      throw new UserError(
        `Can't read ${file}: ${message}. It only holds local runs, so you can delete it to start over.`,
      )
    }
    const { user_version: version } = this.#db.prepare("PRAGMA user_version").get() as { user_version: number }
    if (version !== SCHEMA_VERSION) {
      // Dev data only, so a new format starts over instead of migrating.
      this.#db.exec(`
        DROP TABLE IF EXISTS runs; DROP TABLE IF EXISTS operations; DROP TABLE IF EXISTS logs;
        CREATE TABLE runs (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, key TEXT, status TEXT NOT NULL, data TEXT NOT NULL
        );
        CREATE INDEX runs_by_key ON runs (task_id, key) WHERE key IS NOT NULL;
        CREATE INDEX runs_by_status ON runs (status);
        CREATE TABLE operations (
          run_id TEXT NOT NULL, id TEXT NOT NULL, token TEXT, data TEXT NOT NULL, PRIMARY KEY (run_id, id)
        );
        CREATE INDEX operations_by_token ON operations (token) WHERE token IS NOT NULL;
        CREATE TABLE logs (seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX logs_by_run ON logs (run_id);
        PRAGMA user_version = ${SCHEMA_VERSION};
      `)
    }
    this.#statements = prepare(this.#db)
  }

  putRun(run: RunState): void {
    this.#statements.putRun.run(run.id, run.taskId, run.key ?? null, run.status, JSON.stringify(run))
  }

  getRun(id: string): RunState | undefined {
    return read(this.#statements.getRun.get(id))
  }

  findRunByKey(taskId: string, key: string): RunState | undefined {
    return read(this.#statements.findRun.get(taskId, key))
  }

  listRuns({ taskId, status, limit = -1 }: RunFilter = {}): RunState[] {
    return this.#statements.listRuns
      .all(taskId ?? null, taskId ?? null, status ?? null, status ?? null, limit)
      .map((row) => read<RunState>(row)!)
  }

  putOperation(operation: OperationRecord): void {
    this.#statements.putOperation.run(operation.runId, operation.id, operation.token ?? null, JSON.stringify(operation))
  }

  getOperations(runId: string): OperationRecord[] {
    return this.#statements.getOperations.all(runId).map((row) => read<OperationRecord>(row)!)
  }

  findOperationByToken(token: string): OperationRecord | undefined {
    return read(this.#statements.findOperation.get(token))
  }

  addLog(line: LogLine): void {
    this.#statements.addLog.run(line.runId, JSON.stringify(line, safeJson()))
  }

  getLogs(runId: string): LogLine[] {
    return this.#statements.getLogs.all(runId).map((row) => read<LogLine>(row)!)
  }

  close(): void {
    this.#db.close()
  }
}

function prepare(db: DatabaseSync) {
  return {
    // An upsert keeps the row's position, unlike REPLACE, so listing by rowid stays in start order.
    putRun: db.prepare(`
      INSERT INTO runs (id, task_id, key, status, data) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET status = excluded.status, data = excluded.data`),
    getRun: db.prepare("SELECT data FROM runs WHERE id = ?"),
    findRun: db.prepare("SELECT data FROM runs WHERE task_id = ? AND key = ?"),
    listRuns: db.prepare(`
      SELECT data FROM runs WHERE (? IS NULL OR task_id = ?) AND (? IS NULL OR status = ?)
      ORDER BY rowid DESC LIMIT ?`),
    putOperation: db.prepare(`
      INSERT INTO operations (run_id, id, token, data) VALUES (?, ?, ?, ?)
      ON CONFLICT (run_id, id) DO UPDATE SET token = excluded.token, data = excluded.data`),
    getOperations: db.prepare("SELECT data FROM operations WHERE run_id = ? ORDER BY rowid"),
    findOperation: db.prepare("SELECT data FROM operations WHERE token = ?"),
    addLog: db.prepare("INSERT INTO logs (run_id, data) VALUES (?, ?)"),
    getLogs: db.prepare("SELECT data FROM logs WHERE run_id = ? ORDER BY seq"),
  }
}

const read = <T>(row: unknown): T | undefined => (row ? (JSON.parse((row as { data: string }).data) as T) : undefined)

/** Log data comes straight from tasks, so it may hold values that JSON can't. */
function safeJson() {
  const seen = new WeakSet<object>()
  return (_key: string, value: unknown) => {
    if (typeof value === "bigint") return `${value}n`
    if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack }
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) return "[seen above]"
      seen.add(value)
    }
    return value
  }
}
