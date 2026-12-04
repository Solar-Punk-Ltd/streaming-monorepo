import { describe, expect, it } from 'vitest';
import { FUNDING_RUN_TITLE_MAX, type AdminFundingNode } from '@streaming-monorepo/web2-admin-common';

import type { BuyOffer } from '../components/funding/batchPurchases';
import { checkChequebooks } from '../components/funding/chequebooks';
import {
  archiveStampRunStart,
  batchPurchaseRunStart,
  chequebookRunStart,
  runNeeds,
  stampRunStart,
} from '../components/funding/fundingRunStart';
import { checkStamps, FIRST_STAMP_SELECTION, type StampSelection } from '../components/funding/stamps';
import { BATCH, makeBatch, makeChequebookView, makeNode, makeStampView, xbzz } from './fundingFixtures';

const JOB_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

/** The ticked batches of the Stamps fixtures, as the tab checks them, with `over` on the selection. */
function stamps(ticked: string[], over: Partial<StampSelection> = {}, view = makeStampView()) {
  const selection = { ...FIRST_STAMP_SELECTION, ticked: new Set(ticked), ...over };
  return { check: checkStamps(view, selection), selection };
}

describe("a run's start, from what was chosen", () => {
  it('names each ticked batch once, with 0x and in lower case, as a run takes it', () => {
    // A node that reports its batch in capitals, with no 0x.
    const shouted = 'CC'.repeat(32);
    const view = makeStampView();
    const [main] = view.stages;
    if (main) {
      main.nodes = [makeNode({ nodeId: 'stage-1:loud', label: 'loud', batch: makeBatch({ batchId: shouted }) })];
    }
    const { check, selection } = stamps([shouted], {}, view);

    expect(stampRunStart(check, selection)?.choice).toEqual({
      kind: 'stamps',
      operation: 'topup',
      days: 30,
      batches: [{ nodeId: 'stage-1:loud', batchId: `0x${'cc'.repeat(32)}` }],
    });
  });

  it('starts nothing while nothing is ticked, or while the days of a top-up cannot be read', () => {
    const none = stamps([]);
    expect(stampRunStart(none.check, none.selection)).toBeNull();

    const unread = stamps([BATCH.catalogue], { days: '' });
    expect(unread.check.problems).not.toEqual([]);
    expect(stampRunStart(unread.check, unread.selection)).toBeNull();

    // A dilution takes no days, so days that cannot be read do not hold it.
    const dilute = stamps([BATCH.catalogue], { operation: 'dilute', days: '', steps: 2 });
    expect(stampRunStart(dilute.check, dilute.selection)?.choice).toMatchObject({ operation: 'dilute', steps: 2 });
  });

  it('asks for no chequebook move while the target cannot be read or nothing ticked would move', () => {
    const view = makeChequebookView();
    expect(chequebookRunStart(checkChequebooks(view, { target: '', ticked: new Set(['stage-1:bee']) }))).toBeNull();
    // The rung at 2 xBZZ is at the target already.
    expect(chequebookRunStart(checkChequebooks(view, { target: '2', ticked: new Set(['stage-1:1080p']) }))).toBeNull();
    expect(
      chequebookRunStart(checkChequebooks(view, { target: '2', ticked: new Set(['stage-1:bee', 'stage-1:1080p']) })),
    ).toEqual({
      choice: { kind: 'chequebooks', targetPlur: xbzz('2'), nodeIds: ['stage-1:bee', 'stage-1:1080p'] },
      title: 'Apply 1 chequebook move',
      needs: [],
    });
  });

  it('leaves out a node that lacks nothing, and keeps the order of the others', () => {
    const needs = new Map([
      ['n1', { fundPlur: null, noGas: false }],
      ['n2', { fundPlur: xbzz('0.5'), noGas: false }],
      ['n3', { fundPlur: null, noGas: true }],
    ]);
    expect(runNeeds(needs)).toEqual([
      { nodeId: 'n2', fundPlur: xbzz('0.5'), noGas: false },
      { nodeId: 'n3', fundPlur: null, noGas: true },
    ]);
  });

  it("cuts a title to the most characters a run's title has, trimmed", () => {
    const node: AdminFundingNode = makeNode({ nodeId: 'stage-1:long', label: 'x'.repeat(200) });
    const offer: BuyOffer = { node, purpose: 'rung', replacesBatchId: null };
    const request = batchPurchaseRunStart(
      `  Buy a new batch for ${node.label}`,
      offer,
      { depth: 20, immutable: false, days: 30 },
      new Map(),
    );

    expect(request.title).toHaveLength(FUNDING_RUN_TITLE_MAX);
    expect(request.title.startsWith('Buy a new batch for xxx')).toBe(true);
    expect(request.choice).toEqual({
      kind: 'batch_purchase',
      purpose: 'rung',
      nodeId: 'stage-1:long',
      depth: 20,
      immutable: false,
      days: 30,
    });
  });

  it("names the archive an archive panel's stamp is for, and none for a stamp of the Stamps tab", () => {
    const pick = { depth: 22, days: 30, label: 'Keynotes' };
    const needs = new Map([['catalogue:bee', { fundPlur: xbzz('0.741'), noGas: false }]]);

    expect(archiveStampRunStart('Buy an archive stamp', pick, needs, null)).toEqual({
      choice: { kind: 'archive_stamp', ...pick },
      title: 'Buy an archive stamp',
      needs: [{ nodeId: 'catalogue:bee', fundPlur: xbzz('0.741'), noGas: false }],
    });
    expect(archiveStampRunStart('Buy an archive stamp', pick, new Map(), JOB_ID).choice).toEqual({
      kind: 'archive_job',
      jobId: JOB_ID,
      ...pick,
    });
  });
});
