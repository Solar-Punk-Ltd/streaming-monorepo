import type { Pool } from 'pg';

/**
 * One batch or chequebook on the list of added ones, migration 059. `id` is the batch id as `0x` and 64 hex digits, or
 * the chequebook's address as `0x` and 40, in lower case either way.
 */
export interface FundingAddedRow {
  id: string;
  label: string;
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
  chequebooks(): Promise<FundingAddedRow[]>;
  insertChequebook(row: FundingAddedRow): Promise<boolean>;
  deleteChequebook(address: string): Promise<boolean>;
}

interface Row {
  id: string;
  label: string;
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
      `SELECT '0x' || batch_id AS id, label, added_at, added_by FROM funding_added_batches ORDER BY added_at, batch_id`,
    );
    return result.rows.map(rowOf);
  }

  async insertBatch(row: FundingAddedRow): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO funding_added_batches (batch_id, label, added_at, added_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (batch_id) DO NOTHING`,
      [stored(row.id), row.label, row.addedAt, row.addedBy],
    );
    return result.rowCount === 1;
  }

  async deleteBatch(batchId: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM funding_added_batches WHERE batch_id = $1', [stored(batchId)]);
    return result.rowCount === 1;
  }

  async chequebooks(): Promise<FundingAddedRow[]> {
    const result = await this.pool.query<Row>(
      'SELECT address AS id, label, added_at, added_by FROM funding_added_chequebooks ORDER BY added_at, address',
    );
    return result.rows.map(rowOf);
  }

  async insertChequebook(row: FundingAddedRow): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO funding_added_chequebooks (address, label, added_at, added_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (address) DO NOTHING`,
      [row.id.toLowerCase(), row.label, row.addedAt, row.addedBy],
    );
    return result.rowCount === 1;
  }

  async deleteChequebook(address: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM funding_added_chequebooks WHERE address = $1', [
      address.toLowerCase(),
    ]);
    return result.rowCount === 1;
  }
}

function rowOf(row: Row): FundingAddedRow {
  return { id: row.id, label: row.label, addedAt: row.added_at, addedBy: row.added_by };
}
