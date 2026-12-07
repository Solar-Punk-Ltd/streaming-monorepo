import {
  AUTO_TOPUP_DEFAULTS,
  FUNDING_HISTORY_SYSTEM_NAME,
  type FundingHistoryKind,
  type FundingHistoryLine,
  type FundingHistoryView,
} from '@streaming-monorepo/web2-admin-common';

/** Made-up hashes and batch ids: `0x` and 64 hex digits of one repeated byte each. */
export const TX_SEND = `0x${'ab'.repeat(32)}`;
export const TX_TOPUP = `0x${'ac'.repeat(32)}`;
export const TX_DILUTE = `0x${'ad'.repeat(32)}`;
export const TX_DEPOSIT = `0x${'ae'.repeat(32)}`;
export const TX_WITHDRAW = `0x${'af'.repeat(32)}`;
export const BATCH_CATALOGUE = `0x${'c1'.repeat(32)}`;
export const BATCH_OLD = `0x${'c0'.repeat(32)}`;
export const BATCH_STAGE = `0x${'d1'.repeat(32)}`;
export const BATCH_ARCHIVE = `0x${'e1'.repeat(32)}`;
export const NODE_ADDRESS = `0x${'9a'.repeat(20)}`;

const OPERATOR = { kind: 'user' as const, name: 'operator-a' };
const SYSTEM = { kind: 'system' as const, name: FUNDING_HISTORY_SYSTEM_NAME };
const STAGE_NODE = { id: 'stage-1:360p', label: 'Stage one 360p' };
const CATALOGUE_NODE = { id: 'catalogue', label: 'Catalogue node' };

/** The moment of the line `minutes` before the newest one. */
function at(minutes: number): string {
  return new Date(Date.parse('2026-11-29T12:00:00.000Z') - minutes * 60_000).toISOString();
}

const BASE = {
  node: null,
  stamp: null,
  amount: null,
  actor: OPERATOR,
  result: 'done',
  reason: null,
  txHash: null,
} as const;

/** One line of each kind, the newest first, as the API answers the first page of everything. */
export const HISTORY_LINES: FundingHistoryLine[] = [
  {
    ...BASE,
    kind: 'wallet_send',
    id: 'transfer:t1',
    at: at(0),
    node: STAGE_NODE,
    amount: { value: '250000000000000000', unit: 'xDAI' },
    txHash: TX_SEND,
    detail: { bulkId: 'bulk-send-1', toAddress: NODE_ADDRESS, state: 'confirmed', blockNumber: 41_234_567 },
  },
  {
    ...BASE,
    kind: 'stamp_buy',
    id: 'purchase:p1',
    at: at(10),
    node: CATALOGUE_NODE,
    stamp: { batchId: BATCH_CATALOGUE, label: null },
    amount: { value: '12500000000000000', unit: 'xBZZ' },
    result: 'failed',
    reason: 'The node holds too little xBZZ for the batch.',
    detail: {
      purpose: 'catalogue',
      depth: 20,
      days: 30,
      immutable: true,
      amountPerChunkPlur: '414720000',
      replacesBatchId: BATCH_OLD,
      state: 'failed',
      steps: [
        { at: at(10), text: 'Asked for.' },
        { at: at(9), text: 'The purchase failed: the node holds too little xBZZ.' },
      ],
    },
  },
  {
    ...BASE,
    kind: 'stamp_topup',
    id: 'stamp:s1',
    at: at(20),
    node: STAGE_NODE,
    stamp: { batchId: BATCH_STAGE, label: null },
    amount: { value: '3000000000000000', unit: 'xBZZ' },
    actor: SYSTEM,
    result: 'pending',
    txHash: TX_TOPUP,
    detail: { bulkId: 'bulk-stamp-1', days: 7, amountPerChunkPlur: '96768000', depth: 22, state: 'submitted' },
  },
  {
    ...BASE,
    kind: 'stamp_dilute',
    id: 'stamp:s2',
    at: at(30),
    node: STAGE_NODE,
    stamp: { batchId: BATCH_STAGE, label: null },
    txHash: TX_DILUTE,
    detail: { bulkId: 'bulk-stamp-2', fromDepth: 22, toDepth: 23, state: 'confirmed' },
  },
  {
    ...BASE,
    kind: 'chequebook_deposit',
    id: 'chequebook:c1',
    at: at(40),
    node: STAGE_NODE,
    amount: { value: '10000000000000000', unit: 'xBZZ' },
    result: 'unknown',
    txHash: TX_DEPOSIT,
    detail: {
      bulkId: 'bulk-cheque-1',
      targetPlur: '20000000000000000',
      availablePlur: '10000000000000000',
      state: 'unknown',
    },
  },
  {
    ...BASE,
    kind: 'chequebook_withdraw',
    id: 'chequebook:c2',
    at: at(50),
    node: CATALOGUE_NODE,
    amount: { value: '5000000000000000', unit: 'xBZZ' },
    txHash: TX_WITHDRAW,
    detail: {
      bulkId: 'bulk-cheque-2',
      targetPlur: '10000000000000000',
      availablePlur: '15000000000000000',
      state: 'confirmed',
    },
  },
  {
    ...BASE,
    kind: 'auto_topup_settings',
    id: 'audit:1',
    at: at(60),
    detail: {
      before: AUTO_TOPUP_DEFAULTS,
      after: {
        ...AUTO_TOPUP_DEFAULTS,
        topUpUnderDays: 10,
        marginPercent: 15,
        chequebookWarningPlur: '25000000000000000',
      },
      changed: ['topUpUnderDays', 'marginPercent', 'chequebookWarningPlur'],
    },
  },
  {
    ...BASE,
    kind: 'auto_topup_mark',
    id: 'audit:2',
    at: at(70),
    detail: {
      stamps: [
        { batchId: BATCH_STAGE, nodeId: STAGE_NODE.id },
        { batchId: BATCH_ARCHIVE, nodeId: null },
      ],
    },
  },
  {
    ...BASE,
    kind: 'auto_topup_unmark',
    id: 'audit:3',
    at: at(80),
    node: STAGE_NODE,
    stamp: { batchId: BATCH_STAGE, label: null },
    detail: { stamps: [{ batchId: BATCH_STAGE, nodeId: STAGE_NODE.id }] },
  },
  {
    ...BASE,
    kind: 'auto_topup_job',
    id: 'audit:4',
    at: at(90),
    detail: { job: 'wallet', paused: true },
  },
  {
    ...BASE,
    kind: 'auto_topup_run',
    id: 'audit:5',
    at: at(100),
    result: 'failed',
    reason: 'The manager could not be read.',
    detail: { outcome: 'unread', jobs: [] },
  },
  {
    ...BASE,
    kind: 'notice',
    id: 'notice:1',
    at: at(110),
    actor: SYSTEM,
    detail: {
      channel: 'telegram',
      title: '[Funding] Top-up failed: Catalogue batch',
      text: '6 d 22 h left. catalogue needs 0.36 xBZZ, over the daily ceiling (0.12 of 0.30 xBZZ used).\nFund catalogue on Funding → Balance, or raise the daily ceiling.',
      raisedAt: at(140),
      attempts: 3,
      firstAt: at(130),
    },
  },
  {
    ...BASE,
    kind: 'test_notice',
    id: 'audit:6',
    at: at(120),
    detail: { channel: 'email' },
  },
];

/** The line of this kind among {@link HISTORY_LINES}. */
export function historyLine<K extends FundingHistoryKind>(kind: K): Extract<FundingHistoryLine, { kind: K }> {
  const line = HISTORY_LINES.find((one) => one.kind === kind);
  if (!line) throw new Error(`no fixture line of kind ${kind}`);
  return line as Extract<FundingHistoryLine, { kind: K }>;
}

export function makeHistoryView(lines: FundingHistoryLine[] = HISTORY_LINES, nextCursor: string | null = null) {
  const view: FundingHistoryView = { lines, nextCursor };
  return view;
}
