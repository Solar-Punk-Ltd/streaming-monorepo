import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { archiveEffectiveChunks, type FundingInventory } from '@streaming-monorepo/contracts';

import { CatalogueImportTargets } from '../../src/domain/import/CatalogueImportTargets.js';
import { archiveBatch, FakeCatalogue } from './support/archiveFakes.js';

/**
 * Where an import writes, as the archive reads it: the catalogue node from the catalogue stamp row, the archive stamps
 * its record carries, and the catalogue node's chequebook against the archive's floor, from the manager's inventory.
 */

const STAMP = 'a'.repeat(64);
const FULL = 'b'.repeat(64);
/** One xBZZ in PLUR. */
const FLOOR = '10000000000000000';

/**
 * The manager's inventory, reading the catalogue node's chequebook as `available`, none for null, or failing, and
 * counting its reads.
 */
function managerReading(available: string | null | Error) {
  const manager = {
    reads: 0,
    async inventory(): Promise<FundingInventory> {
      manager.reads += 1;
      if (available instanceof Error) throw available;
      return {
        catalogue: available === null ? null : { chequebook: { availablePlur: available } },
      } as unknown as FundingInventory;
    },
  };
  return manager;
}

let catalogue: FakeCatalogue;

beforeEach(() => {
  catalogue = new FakeCatalogue();
});

describe('CatalogueImportTargets', () => {
  it('answers the Bee API of the catalogue node the manager designated, and why there is none', async () => {
    const targets = new CatalogueImportTargets(catalogue, null, { chequebookFloorPlur: '0' });
    assert.deepEqual(await targets.node(), { beeApiUrl: 'http://catalogue-node.test:1633' });

    const none = {
      problem: 'There is no catalogue node to write through: the manager has not designated a catalogue batch yet.',
    };
    // A designation the manager cleared keeps its last record on the row.
    const cleared = {
      get: async () => ({ ...(await catalogue.get())!, cleared_observed_at: new Date(), cleared_at: new Date() }),
    };
    assert.deepEqual(await new CatalogueImportTargets(cleared, null, { chequebookFloorPlur: '0' }).node(), none);
    catalogue.designated = false;
    assert.deepEqual(await targets.node(), none);
  });

  it('answers a listed stamp with its room as the archive counts it, its label, and why it cannot be written', async () => {
    catalogue.batches = [
      archiveBatch(STAMP, { depth: 22, label: 'Launch archive' }),
      archiveBatch(FULL, { state: 'full' }),
    ];
    const targets = new CatalogueImportTargets(catalogue, null, { chequebookFloorPlur: '0' });
    const listed = { capacityChunks: archiveEffectiveChunks(22), label: 'Launch archive', problem: null };
    assert.deepEqual(await targets.stamp(STAMP), listed);
    assert.deepEqual(await targets.stamp(`0x${STAMP.toUpperCase()}`), listed, 'named with 0x and in capitals');
    assert.deepEqual(await targets.stamp(FULL), {
      capacityChunks: archiveEffectiveChunks(20),
      label: 'archive one',
      problem: 'The archive stamp is full. Dilute it on the Stamps tab to give it room.',
    });
    assert.equal(await targets.stamp('c'.repeat(64)), null, 'a stamp the manager does not list');
  });

  it('says the manager pushed no archive stamps when its record carries none, and counts none writable', async () => {
    catalogue.listsArchiveBatches = false;
    const targets = new CatalogueImportTargets(catalogue, null, { chequebookFloorPlur: '0' });
    assert.deepEqual(await targets.stamp(STAMP), {
      capacityChunks: 0,
      label: null,
      problem: 'The manager has pushed no archive stamps.',
    });
    assert.equal(await targets.writableStamps(), 0);
  });

  it('counts the stamps a start could name: listed writable, immutable, usable and not run out', async () => {
    const observed = Date.parse(catalogue.observedAt);
    catalogue.batches = [
      archiveBatch('1'.repeat(64)),
      archiveBatch('2'.repeat(64), { writable: false }),
      archiveBatch('3'.repeat(64), { immutable: false }),
      archiveBatch('4'.repeat(64), { state: 'full' }),
      archiveBatch('5'.repeat(64), { state: 'pending' }),
      archiveBatch('6'.repeat(64), { ttlSeconds: 60 }),
      archiveBatch('7'.repeat(64)),
    ];
    // Two minutes after the record was read, the stamp with a minute left has run out by the clock.
    const targets = new CatalogueImportTargets(catalogue, null, {
      chequebookFloorPlur: '0',
      now: () => observed + 120_000,
    });
    assert.equal(await targets.writableStamps(), 2);
  });

  it("finds the catalogue node's chequebook under the floor, and passes it at the floor or when it cannot be read", async () => {
    const reading = (available: string | null | Error, floor = FLOOR) =>
      new CatalogueImportTargets(catalogue, managerReading(available), { chequebookFloorPlur: floor }).fundsProblem();

    assert.equal(
      await reading('9999999999999999'),
      "The catalogue node's chequebook is under the floor the archive keeps, and it pays the node's peers for every chunk the upload pushes. Deposit into it on the Chequebooks tab, then try again.",
    );
    assert.equal(await reading(FLOOR), null, 'at the floor');
    assert.equal(await reading(null), null, 'the inventory reads no chequebook');
    assert.equal(await reading(new Error('the manager did not answer')), null, 'the inventory cannot be read');
    const unfunded = new CatalogueImportTargets(catalogue, null, { chequebookFloorPlur: FLOOR });
    assert.equal(await unfunded.fundsProblem(), null, 'funding is not set up');

    const unasked = managerReading('0');
    const noFloor = new CatalogueImportTargets(catalogue, unasked, { chequebookFloorPlur: '0' });
    assert.equal(await noFloor.fundsProblem(), null);
    assert.equal(unasked.reads, 0, 'a floor of 0 reads nothing');
  });
});
