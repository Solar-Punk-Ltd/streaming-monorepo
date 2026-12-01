import { archiveEffectiveChunks, type CatalogueArchiveBatch } from '@streaming-monorepo/contracts';

import { isDesignated, type CatalogueStampRow } from '../../types/index.js';
import { getErrorMessage } from '../../utils/errorUtils.js';
import { stampProblem } from '../archive/archiveStates.js';
import type { ManagerFundingClient } from '../funding/ManagerFundingClient.js';
import { Logger } from '../Logger.js';
import type { ImportStamp, ImportTargets } from './ImportService.js';

const logger = Logger.getInstance();

const NO_NODE = 'There is no catalogue node to write through: the manager has not designated a catalogue batch yet.';
const NO_STAMPS = 'The manager has pushed no archive stamps.';
const UNDER_FLOOR =
  "The catalogue node's chequebook is under the floor the archive keeps, and it pays the node's peers for every chunk the upload pushes. Deposit into it on the Chequebooks tab, then try again.";

/** The catalogue stamp row, whose record names the catalogue node and carries the archive stamps. */
export interface ImportCatalogue {
  get(): Promise<CatalogueStampRow | null>;
}

export interface CatalogueImportTargetsOptions {
  /** `ARCHIVE_CHEQUEBOOK_FLOOR_BZZ` in PLUR: the least the catalogue node's chequebook holds while an upload pushes. */
  chequebookFloorPlur: string;
  now?: () => number;
}

/** The archive stamps the row's last record carries, or null when the manager pushed none. */
function heldStamps(
  row: CatalogueStampRow | null,
): { batches: readonly CatalogueArchiveBatch[]; observedAt: string } | null {
  if (!row?.record?.archiveBatches) return null;
  return { batches: row.record.archiveBatches, observedAt: row.record.observedAt };
}

function normalBatch(batchId: string): string {
  return batchId.replace(/^0x/i, '').toLowerCase();
}

/**
 * Where an import writes, read as the archive reads it and again at every call: the catalogue node the manager
 * designated, the archive stamps its last record carries, each with the chunks it holds and why it cannot be written
 * (`stampProblem`), and the catalogue node's chequebook against the archive's floor, from the manager's inventory.
 */
export class CatalogueImportTargets implements ImportTargets {
  private readonly now: () => number;
  /** Why the last funds check was skipped, or null, so a skip is logged once until its reason changes. */
  private fundsSkipped: string | null = null;

  constructor(
    private readonly catalogue: ImportCatalogue,
    private readonly manager: Pick<ManagerFundingClient, 'inventory'> | null,
    private readonly options: CatalogueImportTargetsOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  async node(): Promise<{ beeApiUrl: string } | { problem: string }> {
    const row = await this.catalogue.get();
    return isDesignated(row) ? { beeApiUrl: row.record.beeApiUrl } : { problem: NO_NODE };
  }

  /** The stamp as the manager's last record holds it, its room counted as the archive counts it; null when unlisted. */
  async stamp(batchId: string): Promise<ImportStamp | null> {
    const held = heldStamps(await this.catalogue.get());
    if (!held) return { capacityChunks: 0, label: null, problem: NO_STAMPS };
    const batch = held.batches.find((candidate) => normalBatch(candidate.batchId) === normalBatch(batchId));
    if (!batch) return null;
    return {
      capacityChunks: archiveEffectiveChunks(batch.depth),
      label: batch.label,
      problem: stampProblem(batch, held.observedAt, this.now()),
    };
  }

  /** The archive stamps a start could name: listed, writable, immutable and not run out. */
  async writableStamps(): Promise<number> {
    const held = heldStamps(await this.catalogue.get());
    if (!held) return 0;
    const now = this.now();
    return held.batches.filter((batch) => stampProblem(batch, held.observedAt, now) === null).length;
  }

  /**
   * Why the catalogue node's chequebook cannot pay for the push: it holds less than the floor. Unread, it passes, as
   * the archive's check does, and the log says why, once until the reason changes.
   */
  async fundsProblem(): Promise<string | null> {
    const floor = BigInt(this.options.chequebookFloorPlur);
    if (floor === 0n) return null;
    let available: string | null = null;
    let skipped: string | null = null;
    if (!this.manager) {
      skipped = 'funding is not set up';
    } else {
      try {
        available = (await this.manager.inventory()).catalogue?.chequebook?.availablePlur ?? null;
        if (available === null) skipped = "the manager's inventory reads no chequebook on the catalogue node";
      } catch (error) {
        skipped = `the catalogue node's chequebook could not be read: ${getErrorMessage(error)}`;
      }
    }
    if (skipped !== null || available === null) {
      if (skipped !== this.fundsSkipped) logger.warn(`[Import] the funds check is skipped: ${skipped}`);
      this.fundsSkipped = skipped;
      return null;
    }
    this.fundsSkipped = null;
    return BigInt(available) < floor ? UNDER_FLOOR : null;
  }
}
