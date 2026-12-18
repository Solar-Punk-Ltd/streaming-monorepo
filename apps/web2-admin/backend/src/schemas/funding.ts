import {
  FUNDING_ADDED_COMMENT_MAX_LENGTH,
  FUNDING_ADDED_LABEL_MAX_LENGTH,
  UUID_PATTERN,
} from '@streaming-monorepo/contracts';
import {
  CHEQUEBOOK_TARGET_MIN_PLUR,
  DILUTE_MAX_STEPS,
  FUNDING_STAMP_OPERATION_KINDS,
  FUNDING_TRANSFER_KINDS,
  type FundingAddedEditRequest,
  type FundingChequebookOperationsRequest,
  type FundingStampOperationKind,
  type FundingTransferKind,
  PASSWORD_MAX_LENGTH,
  STAMP_MAX_DEPTH,
  type StampOperationItemRequest,
} from '@streaming-monorepo/web2-admin-common';
import { array, boolean, type InferType, mixed, number, object, string } from 'yup';

/**
 * The most nodes one pin names, and the most items one send, stamp request or chequebook request carries: far over
 * what a brand runs.
 */
export const FUNDING_MAX_ITEMS = 200;

/**
 * The most days one top-up buys: no cap a person meets, only the journal column's, a 32-bit integer's, about 5.9
 * million years. There is no cap on the days, only a floor of 1.
 */
export const FUNDING_STAMP_MAX_DAYS = 2 ** 31 - 1;

/**
 * The deepest a batch is: the postage contract keeps a depth in a byte. A dilution's is bounded lower, at the
 * manager's ceiling, `STAMP_MAX_DEPTH` of web2-admin-common.
 */
const MAX_DEPTH = 255;

/** A batch id, `0x` and 64 hex digits, in either case. */
const BATCH_ID_RE = /^0x[0-9a-fA-F]{64}$/;

/** The manager's node id, as the contract's `nodeId` takes it. */
const NODE_ID_RE = /^[A-Za-z0-9:._-]{1,200}$/;

/** Base units, more than nothing: decimal digits, no sign, prefix or leading zero, 78 at most. */
const POSITIVE_BASE_UNITS_RE = /^[1-9]\d{0,77}$/;

const MAX_UINT256 = 2n ** 256n - 1n;

/**
 * The operator's password, asked again for a pin or a send. Bounded and not shape-checked, as the password change's
 * current one: a wrong one answers the same way whatever it looked like. The sentence for one that is not a string is
 * the schema's own, since yup's default one repeats the value it refused.
 */
const password = string().typeError('password is a string').required('password is required').max(PASSWORD_MAX_LENGTH);

const nodeId = string()
  .strict()
  .required('nodeId is required')
  .matches(NODE_ID_RE, 'nodeId must be 1 to 200 letters, digits or :._-');

/** `POST /api/funding/pins`: `FundingPinsRequest`. */
export const fundingPinsSchema = object({
  password,
  nodeIds: array(nodeId)
    .required('nodeIds is required')
    .min(1, 'nodeIds must name a node')
    .max(FUNDING_MAX_ITEMS, `nodeIds names ${FUNDING_MAX_ITEMS} nodes at most`),
}).noUnknown(true);

export type FundingPinsBody = InferType<typeof fundingPinsSchema>;

/** Whether base units that passed {@link POSITIVE_BASE_UNITS_RE}, or none, fit in 256 bits. */
function fitsUint256(value: string | undefined): boolean {
  return value === undefined || !POSITIVE_BASE_UNITS_RE.test(value) ? true : BigInt(value) <= MAX_UINT256;
}

/**
 * One item of a send. The amount is a string, never a JSON number, which loses digits past 2^53: a whole number of
 * base units, more than nothing, at most 2^256 - 1.
 */
const fundingItemSchema = object({
  nodeId,
  kind: mixed<FundingTransferKind>()
    .required('kind is required')
    .oneOf([...FUNDING_TRANSFER_KINDS], 'kind must be xdai or xbzz'),
  amount: string()
    .strict()
    .required('amount is required')
    .matches(POSITIVE_BASE_UNITS_RE, 'amount must be a whole number of base units above 0, as decimal digits')
    .test('uint256', 'amount must be at most 2^256 - 1', fitsUint256),
}).noUnknown(true);

/** `POST /api/funding/transfers`: `FundingTransfersRequest`. */
export const fundingTransfersSchema = object({
  password,
  items: array(fundingItemSchema)
    .required('items is required')
    .min(1, 'items must hold a transfer')
    .max(FUNDING_MAX_ITEMS, `items holds ${FUNDING_MAX_ITEMS} transfers at most`),
}).noUnknown(true);

export type FundingTransfersBody = InferType<typeof fundingTransfersSchema>;

/**
 * `GET /api/funding/transfers?bulkId=`, `GET /api/funding/stamp-operations?bulkId=` and
 * `GET /api/funding/chequebook-operations?bulkId=`: a UUID in either case, read in lower case as the journals keep it.
 */
export const fundingBulkQuerySchema = object({
  bulkId: string().strict().required('bulkId is required').matches(UUID_PATTERN, 'bulkId must be a UUID'),
});

/**
 * One item of a stamp request: a top-up in whole days, 1 or more, at the price of postage the page quoted it at, or a
 * dilution of 1 or 2 steps, of one batch of one node, at the depth the page showed. Every count is a JSON number, never
 * a string; the price is base units as a decimal string, as every amount is, since a JSON number loses digits past
 * 2^53. A field of the other kind is refused rather than ignored.
 */
const stampItemSchema = object({
  kind: mixed<FundingStampOperationKind>()
    .required('kind is required')
    .oneOf([...FUNDING_STAMP_OPERATION_KINDS], 'kind must be topup or dilute'),
  nodeId,
  batchId: string()
    .strict()
    .required('batchId is required')
    .matches(BATCH_ID_RE, 'batchId must be 0x and 64 hex digits'),
  expectedDepth: number()
    .strict()
    .required('expectedDepth is required')
    .integer('expectedDepth must be a whole number')
    .min(0, 'expectedDepth must be 0 or more')
    .max(MAX_DEPTH, `expectedDepth must be at most ${MAX_DEPTH}`)
    .when('kind', {
      is: 'dilute',
      then: (schema) =>
        schema.max(
          STAMP_MAX_DEPTH,
          `a dilution's expectedDepth must be at most ${STAMP_MAX_DEPTH}, the deepest the manager dilutes a batch to`,
        ),
    }),
  days: number()
    .strict()
    .integer('days must be a whole number')
    .min(1, 'days must be 1 or more')
    .max(FUNDING_STAMP_MAX_DAYS, `days must be at most ${FUNDING_STAMP_MAX_DAYS}`)
    .when('kind', {
      is: 'topup',
      then: (schema) => schema.required('days is required for a top-up'),
      otherwise: (schema) => schema.test('topup-only', 'days is for a top-up only', (value) => value === undefined),
    }),
  pricePerChunkPerBlockPlur: string()
    .strict()
    .matches(
      POSITIVE_BASE_UNITS_RE,
      'pricePerChunkPerBlockPlur must be a whole number of base units above 0, as decimal digits',
    )
    .test('uint256', 'pricePerChunkPerBlockPlur must be at most 2^256 - 1', fitsUint256)
    .when('kind', {
      is: 'topup',
      then: (schema) => schema.required('pricePerChunkPerBlockPlur is required for a top-up'),
      otherwise: (schema) =>
        schema.test('topup-only', 'pricePerChunkPerBlockPlur is for a top-up only', (value) => value === undefined),
    }),
  steps: number()
    .strict()
    .integer('steps must be 1 or 2')
    .min(1, 'steps must be 1 or 2')
    .max(DILUTE_MAX_STEPS, 'steps must be 1 or 2')
    .when('kind', {
      is: 'dilute',
      then: (schema) => schema.required('steps is required for a dilution'),
      otherwise: (schema) => schema.test('dilute-only', 'steps is for a dilution only', (value) => value === undefined),
    }),
}).noUnknown(true);

/**
 * `POST /api/funding/stamp-operations`: `FundingStampOperationsRequest`. One kind per request and a batch at most once
 * are the service's checks, which answer the same 400.
 */
export const fundingStampOperationsSchema = object({
  items: array(stampItemSchema)
    .required('items is required')
    .min(1, 'items must hold an operation')
    .max(FUNDING_MAX_ITEMS, `items holds ${FUNDING_MAX_ITEMS} operations at most`),
}).noUnknown(true);

export type FundingStampOperationsBody = InferType<typeof fundingStampOperationsSchema>;

/** The items of a stamp request the schema took, as the contract's union of a top-up and a dilution. */
export function stampOperationItemsOf(body: FundingStampOperationsBody): StampOperationItemRequest[] {
  return body.items.map((item) => {
    const { nodeId: id, batchId, expectedDepth } = item;
    if (item.kind === 'topup') {
      return {
        kind: 'topup',
        nodeId: id,
        batchId,
        expectedDepth,
        days: Number(item.days),
        pricePerChunkPerBlockPlur: String(item.pricePerChunkPerBlockPlur),
      };
    }
    return { kind: 'dilute', nodeId: id, batchId, expectedDepth, steps: item.steps === 2 ? 2 : 1 };
  });
}

/**
 * Whole PLUR as a chequebook request carries it: decimal digits, no sign, prefix or leading zero, and 30 at most, so
 * the move worked out from the target and an available balance is never longer than the manager's chequebook journal
 * holds an amount, 30 digits.
 */
const CHEQUEBOOK_PLUR_RE = /^(0|[1-9]\d{0,29})$/;

/** Whether PLUR that passed {@link CHEQUEBOOK_PLUR_RE}, or none, is at least the floor of 1 xBZZ. */
function atLeastTheFloor(value: string | undefined): boolean {
  return value === undefined || !CHEQUEBOOK_PLUR_RE.test(value)
    ? true
    : BigInt(value) >= BigInt(CHEQUEBOOK_TARGET_MIN_PLUR);
}

/**
 * One chequebook of a chequebook request: its node, and its available balance as the page showed it, PLUR as a decimal
 * string, never a JSON number, which loses digits past 2^53.
 */
const chequebookItemSchema = object({
  nodeId,
  availablePlur: string()
    .strict()
    .required('availablePlur is required')
    .matches(CHEQUEBOOK_PLUR_RE, 'availablePlur must be a whole number of PLUR, as at most 30 decimal digits'),
}).noUnknown(true);

/**
 * `POST /api/funding/chequebook-operations`: `FundingChequebookOperationsRequest`. The target is PLUR as a decimal
 * string, at least the floor of 1 xBZZ (`CHEQUEBOOK_TARGET_MIN_PLUR`). A node at most once, and an item at the
 * target, are the service's checks, which answer a 400 and a 409.
 */
export const fundingChequebookOperationsSchema = object({
  targetPlur: string()
    .strict()
    .required('targetPlur is required')
    .matches(CHEQUEBOOK_PLUR_RE, 'targetPlur must be a whole number of PLUR, as at most 30 decimal digits')
    .test('floor', `targetPlur must be at least ${CHEQUEBOOK_TARGET_MIN_PLUR} PLUR, 1 xBZZ`, atLeastTheFloor),
  items: array(chequebookItemSchema)
    .required('items is required')
    .min(1, 'items must name a chequebook')
    .max(FUNDING_MAX_ITEMS, `items names ${FUNDING_MAX_ITEMS} chequebooks at most`),
}).noUnknown(true);

export type FundingChequebookOperationsBody = InferType<typeof fundingChequebookOperationsSchema>;

/** The chequebook request the schema took, as the contract's request. */
export function chequebookOperationsOf(body: FundingChequebookOperationsBody): FundingChequebookOperationsRequest {
  return {
    targetPlur: body.targetPlur,
    items: body.items.map((item) => ({ nodeId: item.nodeId, availablePlur: item.availablePlur })),
  };
}

/**
 * `POST /api/funding/batch-purchases`: a `BatchPurchaseRequest`. The shape is held here; what the purpose takes, the
 * cost at today's price and the wallet are the purchase service's to check.
 */
export const batchPurchaseSchema = object({
  purpose: string()
    .strict()
    .required('purpose is required')
    .oneOf(['rung', 'catalogue'] as const, 'purpose must be rung or catalogue'),
  nodeId: string()
    .strict()
    .required('nodeId is required')
    .matches(/^[A-Za-z0-9:._-]{1,200}$/, 'nodeId must be 1 to 200 letters, digits or :._-'),
  depth: number()
    .strict()
    .required('depth is required')
    .integer('depth must be a whole number')
    .min(0, 'depth must be 0 or more')
    .max(255, 'depth must be at most 255'),
  immutable: boolean().strict().required('immutable is required'),
  days: number()
    .strict()
    .required('days is required')
    .integer('days must be a whole number')
    .min(1, 'days must be 1 or more')
    .max(2 ** 31 - 1, `days must be at most ${2 ** 31 - 1}`),
  costPlur: string()
    .strict()
    .required('costPlur is required')
    .matches(/^[1-9][0-9]{0,77}$/, 'costPlur must be a whole number of PLUR above 0'),
  replacesBatchId: string()
    .strict()
    .nullable()
    .defined('replacesBatchId is required, null for a node with no batch')
    .matches(/^0x[0-9a-fA-F]{64}$/, 'replacesBatchId must be 0x and 64 hex digits'),
});

/** A chequebook's address: `0x` and 40 hex digits. */
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** The label of an added batch or chequebook: 1 to `FUNDING_ADDED_LABEL_MAX_LENGTH` characters once trimmed. */
const addedLabel = string()
  .strict()
  .typeError('label is a string')
  .required('label is required')
  .test('label', 'label is required', (value) => value === undefined || value.trim().length > 0)
  .test(
    'label-length',
    `label is ${FUNDING_ADDED_LABEL_MAX_LENGTH} characters at most`,
    (value) => value === undefined || value.trim().length <= FUNDING_ADDED_LABEL_MAX_LENGTH,
  );

/** The comment of an added batch or chequebook: a string of `FUNDING_ADDED_COMMENT_MAX_LENGTH` characters at most once trimmed, or null. */
const addedComment = string()
  .strict()
  .typeError('comment is a string or null')
  .nullable()
  .test(
    'comment-length',
    `comment is ${FUNDING_ADDED_COMMENT_MAX_LENGTH} characters at most`,
    (value) => value === undefined || value === null || value.trim().length <= FUNDING_ADDED_COMMENT_MAX_LENGTH,
  );

/**
 * `POST /api/funding/added-batches`: `FundingAddedBatchRequest`. It takes no password; a stray `password` is dropped
 * with any other unknown key, so a page loaded before adding stopped asking for one still adds.
 */
export const fundingAddedBatchSchema = object({
  batchId: string()
    .strict()
    .required('batchId is required')
    .matches(BATCH_ID_RE, 'batchId must be 0x and 64 hex digits'),
  label: addedLabel,
  comment: addedComment.optional(),
}).noUnknown(true);

/** `POST /api/funding/added-chequebooks`: `FundingAddedChequebookRequest`. No password, as for a batch. */
export const fundingAddedChequebookSchema = object({
  address: string()
    .strict()
    .required('address is required')
    .matches(ADDRESS_RE, 'address must be 0x and 40 hex digits'),
  label: addedLabel,
  comment: addedComment.optional(),
}).noUnknown(true);

/** `DELETE` an added batch or chequebook: `FundingAddedRemovalRequest`. */
export const fundingAddedRemovalSchema = object({ password }).noUnknown(true);

/**
 * `PATCH` an added batch or chequebook: `FundingAddedEditRequest`. The label as for an addition, the comment as a string
 * or null, and at least one of the two. It takes no password.
 */
export const fundingAddedEditSchema = object({
  label: addedLabel.optional(),
  comment: addedComment.optional(),
})
  .noUnknown(true)
  .test(
    'label-or-comment',
    'label or comment is required',
    (value) => value.label !== undefined || value.comment !== undefined,
  );

/** A comment as the manager is asked for it: trimmed, and null for none. */
export function addedCommentOf(comment: string | null | undefined): string | null {
  const trimmed = comment?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/** A change as the manager is asked for it: the label trimmed and the comment as {@link addedCommentOf} gives it. */
export function addedChangeOf(body: FundingAddedEditRequest): { label?: string; comment?: string | null } {
  return {
    ...(body.label !== undefined ? { label: body.label.trim() } : {}),
    ...(body.comment !== undefined ? { comment: addedCommentOf(body.comment) } : {}),
  };
}

/** The batch id in the path of an added batch's removal or change. */
export const fundingAddedBatchParamSchema = object({
  batchId: string().required().matches(BATCH_ID_RE, 'batchId must be 0x and 64 hex digits'),
}).strict();

/** The address in the path of an added chequebook's removal or comment. */
export const fundingAddedChequebookParamSchema = object({
  address: string().required().matches(ADDRESS_RE, 'address must be 0x and 40 hex digits'),
}).strict();
