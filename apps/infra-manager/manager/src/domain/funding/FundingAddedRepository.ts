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

/** The two lists, `funding_added_batches` and `funding_added_chequebooks`, in the order the items were added. */
export interface FundingAddedStore {
  batches(): Promise<FundingAddedRow[]>;
  /** Writes the row, and answers false without writing when the batch is on the list already. */
  insertBatch(row: FundingAddedRow): Promise<boolean>;
  /** Deletes the row, and answers false when the batch was not on the list. */
  deleteBatch(batchId: string): Promise<boolean>;
  /** Sets the comment, null clearing it, and answers the row as it is now, or null when the batch is not on the list. */
  setBatchComment(batchId: string, comment: string | null): Promise<FundingAddedRow | null>;
  chequebooks(): Promise<FundingAddedRow[]>;
  insertChequebook(row: FundingAddedRow): Promise<boolean>;
  deleteChequebook(address: string): Promise<boolean>;
  setChequebookComment(address: string, comment: string | null): Promise<FundingAddedRow | null>;
}

interface Row {
  id: string;
  label: string;
  comment: string | null;
  added_at: Date;
  added_by: string;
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

  async setBatchComment(batchId: string, comment: string | null): Promise<FundingAddedRow | null> {
    const result = await this.pool.query<Row>(
      `UPDATE funding_added_batches SET comment = $2 WHERE batch_id = $1
       RETURNING '0x' || batch_id AS id, label, comment, added_at, added_by`,
      [stored(batchId), comment],
    );
    const row = result.rows[0];
    return row ? rowOf(row) : null;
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

  async setChequebookComment(address: string, comment: string | null): Promise<FundingAddedRow | null> {
    const result = await this.pool.query<Row>(
      `UPDATE funding_added_chequebooks SET comment = $2 WHERE address = $1
       RETURNING address AS id, label, comment, added_at, added_by`,
      [address.toLowerCase(), comment],
    );
    const row = result.rows[0];
    return row ? rowOf(row) : null;
  }
}

function rowOf(row: Row): FundingAddedRow {
  return { id: row.id, label: row.label, comment: row.comment, addedAt: row.added_at, addedBy: row.added_by };
}
