/**
 * The one place a job has, for the whole admin: an export, an archive and an import never run together, since all
 * three work through the one catalogue node, and the export and the import share one buffer on the disk. Each takes
 * the same transaction-scoped advisory lock when it starts, or takes the place again, and looks at the others' tables
 * under it. `docs/architecture/web2-admin.md`, "The job", and `docs/architecture/vod-upload.md`, "One place, one
 * buffer".
 *
 * - An export holds the place in every state but `done`; a kept export file holds none.
 * - An archive holds it unless it is `done`, waiting for a user to confirm a purchase, or paused by a user
 *   (`archiveHoldsPlace` of the admin's common types, which this SQL repeats).
 * - An import holds it in every state but `done` (`importHoldsPlace`), a user's pause included: its file stays in
 *   the buffer.
 */

/** The advisory lock all three take: `JOBS` in ASCII. */
export const JOB_PLACE_LOCK = 0x4a4f4253;

export const TAKE_JOB_PLACE_LOCK_SQL = `SELECT pg_advisory_xact_lock(${JOB_PLACE_LOCK})`;

/** A row when an export holds the place. */
export const EXPORT_HOLDS_PLACE_SQL = `SELECT 1 FROM stream_exports WHERE state <> 'done' LIMIT 1`;

/** A row when an archive holds the place. */
export const ARCHIVE_HOLDS_PLACE_SQL = `SELECT 1 FROM archive_jobs
  WHERE state NOT IN ('done', 'awaiting_purchase') AND NOT (state = 'paused' AND pause_reason = 'user')
  LIMIT 1`;

/**
 * What an export asks before it starts: whether an archive holds the place, and the sentence that says which. The
 * archive's service answers it; null when none does.
 */
export interface ArchivePlace {
  archiveHoldingPlace(): Promise<string | null>;
}

/** A row when an import holds the place. */
export const IMPORT_HOLDS_PLACE_SQL = `SELECT 1 FROM stream_imports WHERE state <> 'done' LIMIT 1`;

/**
 * What an export and an archive ask before they start: whether an import holds the place, and the sentence that says
 * which. The import's service answers it; null when none does.
 */
export interface ImportPlace {
  importHoldingPlace(): Promise<string | null>;
}

/**
 * The ids whose folders under `EXPORT_DIR` are kept: the export's row and the import's. The two jobs share the
 * folder, and each sweeps it for what a deleted job left behind. Both sweeps keep exactly these, so neither deletes
 * the other's buffer.
 */
export const JOB_FOLDER_IDS_SQL = `SELECT id FROM stream_exports UNION ALL SELECT id FROM stream_imports`;
