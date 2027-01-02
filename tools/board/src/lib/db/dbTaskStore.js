import {
  TaskStore,
  StaleWriteError,
  DependencyNotSatisfiedError,
  findMismatchedExpectedFields,
  findUnsatisfiedDependencies,
  assertBatch,
  scalarPatch
} from "../taskStore.js";
import { validateTask } from "../taskParser.js";
import { openDb, DEFAULT_DB_PATH } from "./connection.js";

const DEFAULT_ACTOR = "system";

function taskRowToTask(db, row) {
  const dependsOn = db
    .prepare("SELECT depends_on_id FROM task_dependencies WHERE task_id = ? ORDER BY rowid ASC")
    .all(row.id)
    .map((r) => r.depends_on_id);
  const comments = db
    .prepare("SELECT author, text, created_at AS timestamp FROM comments WHERE task_id = ? ORDER BY id ASC")
    .all(row.id);
  const attachments = db
    .prepare(
      "SELECT filename, size, mimetype, uploaded_by, uploaded_at FROM attachments WHERE task_id = ? ORDER BY id ASC"
    )
    .all(row.id);

  return {
    id: row.id,
    title: row.title,
    status: row.status,
    priority: row.priority,
    phase: row.phase,
    agent: row.agent,
    depends_on: dependsOn,
    created: row.created,
    branch: row.branch,
    commit: row.commit_sha,
    pr: row.pr,
    deliverable_type: row.deliverable_type,
    // SQLite has no boolean type (migration 0003 stores 0/1) -- coerce here so the API and the
    // fs store hand out the identical shape, which is what taskStoreContract.js asserts.
    requires_approval: row.requires_approval === 1,
    approved_by: row.approved_by,
    approved_at: row.approved_at,
    attempts: row.attempts,
    max_attempts: row.max_attempts,
    round: row.round,
    rescoped_by: row.rescoped_by,
    rescoped_at: row.rescoped_at,
    complexity_points: row.complexity_points,
    comments,
    attachments,
    body: row.body
  };
}

/**
 * SQLite-backed TaskStore (docs/design/cards-to-database.md, Phase 1). Implements the exact
 * same list/get/create/update/move/remove contract as FsTaskStore -- see
 * test/taskStoreContract.js, which both stores run against. Not wired into boardServer.js in
 * this phase; nothing in the live app constructs this class yet.
 *
 * Every mutating call accepts an optional trailing `{ actor }` options object (both stores
 * silently accept it -- FsTaskStore just ignores the extra argument) so a future shared call
 * site can tag card_events rows with who made the change; it defaults to "system" when omitted.
 */
export class DbTaskStore extends TaskStore {
  constructor(dbOrPath = DEFAULT_DB_PATH) {
    super();
    if (typeof dbOrPath === "string") {
      this.db = openDb(dbOrPath);
      this._ownsDb = true;
    } else {
      this.db = dbOrPath;
      this._ownsDb = false;
    }
  }

  close() {
    if (this._ownsDb) this.db.close();
  }

  async list() {
    const rows = this.db.prepare("SELECT * FROM tasks ORDER BY id ASC").all();
    return rows.map((row) => taskRowToTask(this.db, row));
  }

  async get(id) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    return row ? taskRowToTask(this.db, row) : null;
  }

  async create(task, { actor = DEFAULT_ACTOR } = {}) {
    this._createTransaction(task, actor)();
    return this.get(task.id);
  }

  _createTransaction(task, actor) {
    validateTask(task);
    const db = this.db;

    return db.transaction(() => {
      const exists = db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(task.id);
      if (exists) {
        throw new Error(`Task ${task.id} already exists`);
      }
      this._insertTaskRowsSync(task, actor);
    });
  }

  /**
   * The synchronous, no-existence-check half of create() -- inserts a task row plus its
   * depends_on/comments/attachments/card_events rows. Exists so the importer
   * (src/lib/db/importer.js) can insert many tasks inside ONE outer transaction (better-sqlite3
   * transaction functions must be synchronous, so it can't call the async create() per task and
   * still get one atomic commit across the whole import). Callers are responsible for wrapping
   * this in their own db.transaction(...) and for checking id collisions first if they need a
   * clean error rather than a raw UNIQUE-constraint failure.
   */
  _insertTaskRowsSync(task, actor) {
    this.db
      .prepare(
        `INSERT INTO tasks
           (id, title, status, priority, phase, agent, created, branch, commit_sha, pr,
            deliverable_type, requires_approval, approved_by, approved_at, attempts,
            max_attempts, round, rescoped_by, rescoped_at, complexity_points, body)
         VALUES (@id, @title, @status, @priority, @phase, @agent, @created, @branch, @commit_sha,
                 @pr, @deliverable_type, @requires_approval, @approved_by, @approved_at,
                 @attempts, @max_attempts, @round, @rescoped_by, @rescoped_at,
                 @complexity_points, @body)`
      )
      .run({
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        phase: task.phase,
        agent: task.agent ?? null,
        created: task.created,
        branch: task.branch ?? null,
        commit_sha: task.commit ?? null,
        pr: task.pr ?? null,
        deliverable_type: task.deliverable_type ?? "code",
        requires_approval: task.requires_approval === true ? 1 : 0,
        approved_by: task.approved_by ?? null,
        approved_at: task.approved_at ?? null,
        attempts: task.attempts ?? 0,
        max_attempts: task.max_attempts ?? null,
        round: task.round ?? 0,
        rescoped_by: task.rescoped_by ?? null,
        rescoped_at: task.rescoped_at ?? null,
        complexity_points: task.complexity_points ?? null,
        body: task.body
      });

    this._insertDependsOn(task.id, task.depends_on ?? []);
    this._insertComments(task.id, task.comments ?? []);
    this._insertAttachments(task.id, task.attachments ?? []);
    this._recordEvent(task.id, "create", Object.keys(task).filter((k) => k !== "id"), actor, task.body);
  }

  async update(id, updates, options = {}) {
    this._updateTransaction(id, updates, options)();
    return this.get(id);
  }

  _updateTransaction(id, updates, { actor = DEFAULT_ACTOR, expected, requireDependenciesSatisfied } = {}) {
    if (updates.id !== undefined && updates.id !== id) {
      throw new Error("Cannot change a task's id via update");
    }
    const db = this.db;
    const changedFields = Object.keys(updates).filter((k) => k !== "id");

    return db.transaction(() => {
      // T-0564: the card is read AND merged with `updates` in here, never before the transaction.
      // better-sqlite3 transactions run to completion without yielding to the event loop, so nothing
      // else sharing THIS `this.db` connection can write the row between this read and the UPDATE
      // below. The merge used to be made from a read taken before the transaction, and the UPDATE
      // then wrote every scalar field from it: a field another write changed in the gap came back
      // old. The guarantee is the same shape as FsTaskStore's per-id lock (atomic against writers
      // in this process through the same store instance); a second process or a second connection
      // is not covered.
      const freshRow = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
      if (!freshRow) {
        throw new Error(`Task ${id} not found`);
      }
      const fresh = taskRowToTask(db, freshRow);
      const merged = { ...fresh, ...updates, id };
      validateTask(merged);
      // T-0384 FIX ROUND 2 (Codex P2 #1): the full fingerprint a caller vetted (status, agent,
      // deliverable_type, depends_on, a body hash, ...), via the same shared comparator FsTaskStore uses.
      const mismatches = findMismatchedExpectedFields(expected, fresh);
      if (mismatches.length > 0) {
        throw new StaleWriteError(id, expected, fresh, mismatches);
      }

      // T-0384 FIX ROUND 4 (Codex review 2026-09-19, P2 #2): a dependency re-check via a plain GET
      // before this call is not atomic with the write below -- a dependency can regress in that
      // gap. Re-reads each dependency's status INSIDE this same transaction (so nothing else
      // sharing `this.db` can change it between this check and the UPDATE), never off the
      // `existing` read from before the transaction started.
      if (requireDependenciesSatisfied) {
        const statusById = new Map();
        for (const depId of merged.depends_on ?? []) {
          const depRow = db.prepare("SELECT status FROM tasks WHERE id = ?").get(depId);
          statusById.set(depId, depRow?.status ?? null);
        }
        const unmet = findUnsatisfiedDependencies(merged.depends_on, statusById);
        if (unmet.length > 0) {
          throw new DependencyNotSatisfiedError(id, unmet);
        }
      }

      this._writeScalars(id, merged);

      if ("depends_on" in updates) {
        db.prepare("DELETE FROM task_dependencies WHERE task_id = ?").run(id);
        this._insertDependsOn(id, merged.depends_on ?? []);
      }
      if ("comments" in updates) {
        db.prepare("DELETE FROM comments WHERE task_id = ?").run(id);
        this._insertComments(id, merged.comments ?? []);
      }
      if ("attachments" in updates) {
        db.prepare("DELETE FROM attachments WHERE task_id = ?").run(id);
        this._insertAttachments(id, merged.attachments ?? []);
      }
      if (changedFields.length > 0) {
        this._recordEvent(id, "update", changedFields, actor, merged.body);
      }
    });
  }

  /** See TaskStore.applyBatch. One transaction around the ones of create and update: if one throws, all are undone. */
  async applyBatch({ creates = [], updates = [] }, options = {}) {
    const { actor = DEFAULT_ACTOR } = options;
    assertBatch(creates, updates, options);
    this.db.transaction(() => {
      for (const task of creates) this._createTransaction(task, actor)();
      for (const { id, patch, expected } of updates) this._updateTransaction(id, patch, { actor, expected })();
    })();
  }

  /** See TaskStore.addComment. One transaction: read, check, merge, write the scalars, add the comment rows. */
  async addComment(id, comments, { actor = DEFAULT_ACTOR, expected, patch = {} } = {}) {
    const added = Array.isArray(comments) ? comments : [comments];
    const scalars = scalarPatch(patch);
    const db = this.db;
    const run = db.transaction(() => {
      const freshRow = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
      if (!freshRow) {
        throw new Error(`Task ${id} not found`);
      }
      const fresh = taskRowToTask(db, freshRow);
      const mismatches = findMismatchedExpectedFields(expected, fresh);
      if (mismatches.length > 0) {
        throw new StaleWriteError(id, expected, fresh, mismatches);
      }
      const merged = { ...fresh, ...scalars, id, comments: [...fresh.comments, ...added] };
      validateTask(merged);
      this._writeScalars(id, merged);
      this._insertComments(id, added);
      this._recordEvent(id, "update", ["comments", ...Object.keys(scalars)], actor, merged.body);
    });
    run();
    return this.get(id);
  }

  _writeScalars(id, merged) {
    this.db
      .prepare(
        `UPDATE tasks SET
           title = @title, status = @status, priority = @priority, phase = @phase,
           agent = @agent, created = @created, branch = @branch, commit_sha = @commit_sha,
           pr = @pr, deliverable_type = @deliverable_type,
           requires_approval = @requires_approval, approved_by = @approved_by,
           approved_at = @approved_at, attempts = @attempts, max_attempts = @max_attempts,
           round = @round, rescoped_by = @rescoped_by, rescoped_at = @rescoped_at,
           complexity_points = @complexity_points, body = @body
         WHERE id = @id`
      )
      .run({
        id,
        title: merged.title,
        status: merged.status,
        priority: merged.priority,
        phase: merged.phase,
        agent: merged.agent ?? null,
        created: merged.created,
        branch: merged.branch ?? null,
        commit_sha: merged.commit ?? null,
        pr: merged.pr ?? null,
        deliverable_type: merged.deliverable_type ?? "code",
        requires_approval: merged.requires_approval === true ? 1 : 0,
        approved_by: merged.approved_by ?? null,
        approved_at: merged.approved_at ?? null,
        attempts: merged.attempts ?? 0,
        max_attempts: merged.max_attempts ?? null,
        round: merged.round ?? 0,
        rescoped_by: merged.rescoped_by ?? null,
        rescoped_at: merged.rescoped_at ?? null,
        complexity_points: merged.complexity_points ?? null,
        body: merged.body
      });
  }

  async move(id, status, options = {}) {
    return this.update(id, { status }, options);
  }

  async remove(id, { actor = DEFAULT_ACTOR } = {}) {
    const existing = await this.get(id);
    if (!existing) {
      throw new Error(`Task ${id} not found`);
    }
    const db = this.db;
    const run = db.transaction(() => {
      db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
      this._recordEvent(id, "remove", [], actor, existing.body);
    });
    run();
  }

  _insertDependsOn(taskId, dependsOn) {
    const insert = this.db.prepare(
      "INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)"
    );
    for (const depId of dependsOn) {
      insert.run(taskId, depId);
    }
  }

  _insertComments(taskId, comments) {
    const insert = this.db.prepare(
      "INSERT INTO comments (task_id, author, text, created_at) VALUES (?, ?, ?, ?)"
    );
    for (const comment of comments) {
      insert.run(taskId, comment.author, comment.text, comment.timestamp);
    }
  }

  _insertAttachments(taskId, attachments) {
    const insert = this.db.prepare(
      `INSERT INTO attachments (task_id, filename, size, mimetype, uploaded_by, uploaded_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const attachment of attachments) {
      insert.run(
        taskId,
        attachment.filename,
        attachment.size,
        attachment.mimetype,
        attachment.uploaded_by,
        attachment.uploaded_at
      );
    }
  }

  /**
   * `body` is the FULL resulting body value after this event (not a diff) -- T-0342's
   * readTaskBodyBeforeRun (dbTaskHistory.js) reads a specific historical row's snapshot directly
   * rather than replaying a diff chain, mirroring what git gives fs-mode cards for free.
   */
  _recordEvent(taskId, action, changed, actor, body = "") {
    this.db
      .prepare(
        "INSERT INTO card_events (task_id, action, changed, actor, created_at, body) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(taskId, action, JSON.stringify(changed), actor, new Date().toISOString(), body);
  }
}
