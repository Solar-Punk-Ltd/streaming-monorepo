import type { Pool } from 'pg';

/**
 * One batch or chequebook on the list of added ones, migration 059. `id` is the batch id as `0x` and 64 hex digits, or
 * the chequebook's address as `0x` and 40, in lower case either way. `comment` is null when it has none, migration 060.
 */
export interface FundingAddedRow {
  id: string;
  label: string;
  comment: string | null;
  addedAt: Date;
  addedBy: string;
}

/** A change of a listed item: its label, its comment (null clearing it), or both. What is absent stays. */
export interface FundingAddedChange {
  label?: string;
  comment?: string | null;
}

/** A listed item as a change left it, and the label it had before. */
export interface FundingAddedUpdate {
  row: FundingAddedRow;
  previousLabel: string;
}

/** The two lists, `funding_added_batches` and `funding_added_chequebooks`, in the order the items were added. */
export interface FundingAddedStore {
  batches(): Promise<FundingAddedRow[]>;
  /** Writes the row, and answers false without writing when the batch is on the list already. */
  insertBatch(row: FundingAddedRow): Promise<boolean>;
  /** Deletes the row, and answers false when the batch was not on the list. */
  deleteBatch(batchId: string): Promise<boolean>;
  /**
   * Sets the label, the comment (null clearing it) or both in one write, and answers the row as it is now with the label
   * it had before, or null when the batch is not on the list.
   */
  updateBatch(batchId: string, change: FundingAddedChange): Promise<FundingAddedUpdate | null>;
  chequebooks(): Promise<FundingAddedRow[]>;
  insertChequebook(row: FundingAddedRow): Promise<boolean>;
  deleteChequebook(address: string): Promise<boolean>;
  updateChequebook(address: string, change: FundingAddedChange): Promise<FundingAddedUpdate | null>;
}

interface Row {
  id: string;
  label: string;
  comment: string | null;
  added_at: Date;
  added_by: string;
}

interface UpdatedRow extends Row {
  previous_label: string;
}

/** A batch id as the table keeps it, without `0x`. */
function stored(batchId: string): string {
  return batchId.replace(/^0x/i, '').toLowerCase();
}

export class PostgresFundingAddedStore implements FundingAddedStore {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async batches(): Promise<FundingAddedRow[]> {
    const result = await this.pool.query<Row>(
      `SELECT '0x' || batch_id AS id, label, comment, added_at, added_by FROM funding_added_batches
       ORDER BY added_at, batch_id`,
    );
    return result.rows.map(rowOf);
  }

  async insertBatch(row: FundingAddedRow): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO funding_added_batches (batch_id, label, comment, added_at, added_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (batch_id) DO NOTHING`,
      [stored(row.id), row.label, row.comment, row.addedAt, row.addedBy],
    );
    return result.rowCount === 1;
  }

  async deleteBatch(batchId: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM funding_added_batches WHERE batch_id = $1', [stored(batchId)]);
    return result.rowCount === 1;
  }

  async updateBatch(batchId: string, change: FundingAddedChange): Promise<FundingAddedUpdate | null> {
    const result = await this.pool.query<UpdatedRow>(
      `UPDATE funding_added_batches AS item
       SET label = COALESCE($2::text, item.label),
           comment = CASE WHEN $3::boolean THEN $4::text ELSE item.comment END
       FROM (SELECT batch_id, label FROM funding_added_batches WHERE batch_id = $1 FOR UPDATE) AS earlier
       WHERE item.batch_id = earlier.batch_id
       RETURNING '0x' || item.batch_id AS id, item.label, item.comment, item.added_at, item.added_by,
         earlier.label AS previous_label`,
      [stored(batchId), ...changeParameters(change)],
    );
    return updateOf(result.rows[0]);
  }

  async chequebooks(): Promise<FundingAddedRow[]> {
    const result = await this.pool.query<Row>(
      'SELECT address AS id, label, comment, added_at, added_by FROM funding_added_chequebooks ORDER BY added_at, address',
    );
    return result.rows.map(rowOf);
  }

  async insertChequebook(row: FundingAddedRow): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO funding_added_chequebooks (address, label, comment, added_at, added_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (address) DO NOTHING`,
      [row.id.toLowerCase(), row.label, row.comment, row.addedAt, row.addedBy],
    );
    return result.rowCount === 1;
  }

  async deleteChequebook(address: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM funding_added_chequebooks WHERE address = $1', [
      address.toLowerCase(),
    ]);
    return result.rowCount === 1;
  }

  async updateChequebook(address: string, change: FundingAddedChange): Promise<FundingAddedUpdate | null> {
    const result = await this.pool.query<UpdatedRow>(
      `UPDATE funding_added_chequebooks AS item
       SET label = COALESCE($2::text, item.label),
           comment = CASE WHEN $3::boolean THEN $4::text ELSE item.comment END
       FROM (SELECT address, label FROM funding_added_chequebooks WHERE address = $1 FOR UPDATE) AS earlier
       WHERE item.address = earlier.address
       RETURNING item.address AS id, item.label, item.comment, item.added_at, item.added_by,
         earlier.label AS previous_label`,
      [address.toLowerCase(), ...changeParameters(change)],
    );
    return updateOf(result.rows[0]);
  }
}

/** `$2` to `$4` of an update: the new label or null to keep it, whether the comment changes, and the new comment. */
function changeParameters(change: FundingAddedChange): [string | null, boolean, string | null] {
  return [change.label ?? null, change.comment !== undefined, change.comment ?? null];
}

function updateOf(row: UpdatedRow | undefined): FundingAddedUpdate | null {
  return row ? { row: rowOf(row), previousLabel: row.previous_label } : null;
}

function rowOf(row: Row): FundingAddedRow {
  return { id: row.id, label: row.label, comment: row.comment, addedAt: row.added_at, addedBy: row.added_by };
}
