import { UUID_PATTERN } from '@streaming-monorepo/contracts';
import {
  type ArchiveBuyChoice,
  type BatchPurchaseRequest,
  CHEQUEBOOK_TARGET_MIN_PLUR,
  DILUTE_MAX_STEPS,
  FUNDING_RUN_KINDS,
  FUNDING_RUN_TITLE_MAX,
  type FundingRunActionRequest,
  type FundingRunChoice,
  type FundingRunKind,
  type FundingRunNeedRequest,
  type FundingRunNeedsRequest,
  type FundingRunOperationRequest,
  type FundingRunStartRequest,
  PASSWORD_MAX_LENGTH,
} from '@streaming-monorepo/web2-admin-common';
import { type AnySchema, array, boolean, mixed, number, object, string, ValidationError } from 'yup';

import { archiveBuySchema } from './archive.js';
import {
  batchPurchaseSchema,
  chequebookOperationsOf,
  FUNDING_MAX_ITEMS,
  FUNDING_STAMP_MAX_DAYS,
  fundingChequebookOperationsSchema,
  fundingStampOperationsSchema,
  stampOperationItemsOf,
} from './funding.js';

/**
 * The shapes of the funding runs' requests (`fundingRun.ts` of web2-admin-common), checked at the edge. Which nodes and
 * batches the manager lists, which node a need may name and whether an operation names what its run chose are the run
 * service's to check. Every amount is a decimal string, never a JSON number, which loses digits past 2^53.
 */

/** A batch id, `0x` and 64 hex digits, in either case: read in lower case, as the funding API names one. */
const BATCH_ID_RE = /^0x[0-9a-fA-F]{64}$/;

/** The manager's node id, as the funding routes take it. */
const NODE_ID_RE = /^[A-Za-z0-9:._-]{1,200}$/;

/** Base units, more than nothing: decimal digits, no sign, prefix or leading zero, 78 at most. */
const POSITIVE_BASE_UNITS_RE = /^[1-9]\d{0,77}$/;

const MAX_UINT256 = 2n ** 256n - 1n;

/** Whole PLUR as a chequebook target: decimal digits, 30 at most, as the chequebook request takes it. */
const CHEQUEBOOK_PLUR_RE = /^(0|[1-9]\d{0,29})$/;

/** The deepest a batch is: the postage contract keeps a depth in a byte. */
const MAX_DEPTH = 255;

/** The longest an archive stamp's label is, as the archive's buy takes it. */
const LABEL_MAX = 64;

/** The fewest days an archive stamp is bought for, as the archive's buy takes it. */
const ARCHIVE_MIN_DAYS = 2;

const nodeId = string()
  .strict()
  .required('nodeId is required')
  .matches(NODE_ID_RE, 'nodeId must be 1 to 200 letters, digits or :._-');

function wholeNumber(name: string, min: number, max: number) {
  return number()
    .strict()
    .required(`${name} is required`)
    .integer(`${name} must be a whole number`)
    .min(min, `${name} must be ${min} or more`)
    .max(max, `${name} must be at most ${max}`);
}

const batches = array(
  object({
    nodeId,
    batchId: string()
      .strict()
      .required('batchId is required')
      .matches(BATCH_ID_RE, 'batchId must be 0x and 64 hex digits'),
  }).noUnknown(true, 'a batch has nodeId and batchId alone'),
)
  .required('batches is required')
  .min(1, 'batches must name a batch')
  .max(FUNDING_MAX_ITEMS, `batches names ${FUNDING_MAX_ITEMS} batches at most`);

const label = string()
  .strict()
  .nullable()
  .defined('label is required, null for none')
  .max(LABEL_MAX, `label is ${LABEL_MAX} characters at most`);

/** Whether PLUR that passed {@link CHEQUEBOOK_PLUR_RE}, or none, is at least the floor of 1 xBZZ. */
function atLeastTheFloor(value: string | undefined): boolean {
  return value === undefined || !CHEQUEBOOK_PLUR_RE.test(value)
    ? true
    : BigInt(value) >= BigInt(CHEQUEBOOK_TARGET_MIN_PLUR);
}

const kind = string().strict().required();

/** Each kind's choice, by {@link choiceKey}. A field of another kind is refused rather than ignored. */
const CHOICE_SCHEMAS: Record<string, AnySchema> = {
  'stamps topup': object({
    kind,
    operation: string().strict().required(),
    days: wholeNumber('days', 1, FUNDING_STAMP_MAX_DAYS),
    batches,
  }).noUnknown(true, 'a top-up has kind, operation, days and batches alone'),
  'stamps dilute': object({
    kind,
    operation: string().strict().required(),
    steps: wholeNumber('steps', 1, DILUTE_MAX_STEPS),
    batches,
  }).noUnknown(true, 'a dilution has kind, operation, steps and batches alone'),
  chequebooks: object({
    kind,
    targetPlur: string()
      .strict()
      .required('targetPlur is required')
      .matches(CHEQUEBOOK_PLUR_RE, 'targetPlur must be a whole number of PLUR, as at most 30 decimal digits')
      .test('floor', `targetPlur must be at least ${CHEQUEBOOK_TARGET_MIN_PLUR} PLUR, 1 xBZZ`, atLeastTheFloor),
    nodeIds: array(nodeId)
      .required('nodeIds is required')
      .min(1, 'nodeIds must name a chequebook')
      .max(FUNDING_MAX_ITEMS, `nodeIds names ${FUNDING_MAX_ITEMS} chequebooks at most`),
  }).noUnknown(true, 'chequebook moves have kind, targetPlur and nodeIds alone'),
  batch_purchase: object({
    kind,
    purpose: string()
      .strict()
      .required('purpose is required')
      .oneOf(['rung', 'catalogue'] as const, 'purpose must be rung or catalogue'),
    nodeId,
    depth: wholeNumber('depth', 0, MAX_DEPTH),
    immutable: boolean().strict().required('immutable is required'),
    days: wholeNumber('days', 1, FUNDING_STAMP_MAX_DAYS),
  }).noUnknown(true, 'Buy new has kind, purpose, nodeId, depth, immutable and days alone'),
  archive_stamp: object({
    kind,
    depth: wholeNumber('depth', 0, MAX_DEPTH),
    days: wholeNumber('days', ARCHIVE_MIN_DAYS, FUNDING_STAMP_MAX_DAYS),
    label,
  }).noUnknown(true, 'an archive stamp has kind, depth, days and label alone'),
  archive_job: object({
    kind,
    jobId: string().strict().required('jobId is required').matches(UUID_PATTERN, 'jobId must be a UUID'),
    depth: wholeNumber('depth', 0, MAX_DEPTH),
    days: wholeNumber('days', ARCHIVE_MIN_DAYS, FUNDING_STAMP_MAX_DAYS),
    label,
  }).noUnknown(true, "an archive's stamp has kind, jobId, depth, days and label alone"),
};

/** The key of {@link CHOICE_SCHEMAS} a choice is checked by, or the sentence that says why it has none. */
function choiceKey(value: unknown): { key: string } | { problem: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return { problem: 'choice must be an object' };
  const { kind: chosen, operation } = value as { kind?: unknown; operation?: unknown };
  if (typeof chosen !== 'string' || !(FUNDING_RUN_KINDS as readonly string[]).includes(chosen)) {
    return { problem: `choice.kind must be one of ${FUNDING_RUN_KINDS.join(', ')}` };
  }
  if (chosen !== 'stamps') return { key: chosen };
  if (operation !== 'topup' && operation !== 'dilute') return { problem: 'choice.operation must be topup or dilute' };
  return { key: `stamps ${operation}` };
}

/**
 * Each sentence `schema` refuses `value` with, prefixed with `prefix`, or none. `strict` checks the value as it came,
 * so a field the shape does not have is refused rather than stripped.
 */
function problemsOf(schema: AnySchema, value: unknown, prefix: string, strict: boolean): string[] {
  try {
    schema.validateSync(value, { abortEarly: false, strict, stripUnknown: !strict });
    return [];
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return error.errors.map((sentence) => `${prefix}: ${sentence}`);
  }
}

/** What was chosen: one of the five kinds' shapes. */
const choiceSchema = mixed<FundingRunChoice>()
  .required('choice is required')
  .test('choice', 'choice is not one of the shapes a run takes', function check(value) {
    if (value === undefined || value === null) return true;
    const found = choiceKey(value);
    if ('problem' in found) return this.createError({ message: found.problem });
    const problems = problemsOf(CHOICE_SCHEMAS[found.key]!, value, 'choice', true);
    return problems.length === 0 ? true : this.createError({ message: problems.join('; ') });
  });

/** Whether base units that passed {@link POSITIVE_BASE_UNITS_RE}, or none, fit in 256 bits. */
function fitsUint256(value: string | null | undefined): boolean {
  return value === undefined || value === null || !POSITIVE_BASE_UNITS_RE.test(value)
    ? true
    : BigInt(value) <= MAX_UINT256;
}

/** One node's need: the xBZZ it is sent in PLUR, or null for none, and whether it holds no xDAI for the gas. */
const needSchema = object({
  nodeId,
  fundPlur: string()
    .strict()
    .typeError('fundPlur must be a string of decimal digits, or null')
    .nullable()
    .defined('fundPlur is required, null for none')
    .matches(POSITIVE_BASE_UNITS_RE, 'fundPlur must be a whole number of PLUR above 0, as decimal digits')
    .test('uint256', 'fundPlur must be at most 2^256 - 1', fitsUint256),
  noGas: boolean().strict().required('noGas is required'),
}).noUnknown(true, 'a need has nodeId, fundPlur and noGas alone');

/** The needs, a node at most once; none for a run with nothing to fund. */
const needs = array(needSchema)
  .required('needs is required')
  .max(FUNDING_MAX_ITEMS, `needs names ${FUNDING_MAX_ITEMS} nodes at most`)
  .test('once', 'needs names a node once', (value) => {
    if (!value) return true;
    const ids = value.map((need) => need.nodeId);
    return new Set(ids).size === ids.length;
  });

/** `POST /api/funding/runs`: `FundingRunStartRequest`. */
export const fundingRunStartSchema = object({
  choice: choiceSchema,
  title: string()
    .strict()
    .required('title is required')
    .test(
      'title',
      `title must be 1 to ${FUNDING_RUN_TITLE_MAX} characters`,
      (value) => value === undefined || (value.trim().length >= 1 && value.trim().length <= FUNDING_RUN_TITLE_MAX),
    ),
  needs,
}).noUnknown(true);

/** `POST /api/funding/runs/:id/needs`: `FundingRunNeedsRequest`. */
export const fundingRunNeedsSchema = object({ needs }).noUnknown(true);

/**
 * `POST /api/funding/runs/:id/send`: `FundingRunSendRequest`, the acting user's own password. Bounded and not
 * shape-checked, as the Balance tab's send: a wrong one answers the same way whatever it looked like.
 */
export const fundingRunSendSchema = object({
  password: string().typeError('password is a string').required('password is required').max(PASSWORD_MAX_LENGTH),
}).noUnknown(true);

/** Each kind's operation request is checked by the schema its own route checks it with outside a run. */
const OPERATION_SCHEMAS: Record<FundingRunKind, AnySchema> = {
  stamps: fundingStampOperationsSchema,
  chequebooks: fundingChequebookOperationsSchema,
  batch_purchase: batchPurchaseSchema,
  archive_stamp: archiveBuySchema,
  archive_job: archiveBuySchema,
};

/** `POST /api/funding/runs/:id/operation`: `FundingRunOperationRequest`, the kind and its operation's own request. */
export const fundingRunOperationSchema = object({
  kind: string()
    .strict()
    .required('kind is required')
    .oneOf([...FUNDING_RUN_KINDS], `kind must be one of ${FUNDING_RUN_KINDS.join(', ')}`),
  request: mixed<object>()
    .required('request is required')
    .test('request', 'request is not the shape its kind takes', function check(value) {
      const chosen = (this.parent as { kind?: unknown }).kind;
      if (value === undefined || value === null) return true;
      if (typeof chosen !== 'string' || !(FUNDING_RUN_KINDS as readonly string[]).includes(chosen)) return true;
      // As the kind's own route reads it: a field its shape does not have is stripped there, and so here.
      const problems = problemsOf(OPERATION_SCHEMAS[chosen as FundingRunKind], value, 'request', false);
      return problems.length === 0 ? true : this.createError({ message: problems.join('; ') });
    }),
  password: string().typeError('password is a string').max(PASSWORD_MAX_LENGTH),
}).noUnknown(true);

/** `POST /api/funding/runs/:id/actions`: `FundingRunActionRequest`. */
export const fundingRunActionSchema = object({
  action: string()
    .strict()
    .required('action is required')
    .oneOf(['cancel', 'end', 'dismiss'] as const, 'action must be cancel, end or dismiss'),
}).noUnknown(true);

/** The id of a run in its path. */
export const fundingRunIdParamSchema = object({
  id: string().required().matches(UUID_PATTERN, 'id must be a UUID'),
}).strict();

function needsOf(body: { needs: unknown }): FundingRunNeedRequest[] {
  return (body.needs as FundingRunNeedRequest[]).map((need) => ({
    nodeId: need.nodeId,
    fundPlur: need.fundPlur,
    noGas: need.noGas,
  }));
}

/** The choice the schema took, with each batch id in lower case. */
function choiceOf(choice: FundingRunChoice): FundingRunChoice {
  if (choice.kind !== 'stamps') return choice;
  return {
    ...choice,
    batches: choice.batches.map((batch) => ({ nodeId: batch.nodeId, batchId: batch.batchId.toLowerCase() })),
  };
}

/** The start the schema took: the title trimmed, and each batch id in lower case. */
export function fundingRunStartOf(body: { choice: unknown; title: string; needs: unknown }): FundingRunStartRequest {
  return { choice: choiceOf(body.choice as FundingRunChoice), title: body.title.trim(), needs: needsOf(body) };
}

/** The needs the schema took. */
export function fundingRunNeedsOf(body: { needs: unknown }): FundingRunNeedsRequest {
  return { needs: needsOf(body) };
}

/** The operation the schema took, its request read as its own route outside a run reads it. */
export function fundingRunOperationOf(body: { kind: string; request: unknown }): FundingRunOperationRequest {
  const read = { abortEarly: false, stripUnknown: true };
  const chosen = body.kind as FundingRunKind;
  switch (chosen) {
    case 'stamps':
      return {
        kind: chosen,
        request: { items: stampOperationItemsOf(fundingStampOperationsSchema.validateSync(body.request, read)) },
      };
    case 'chequebooks':
      return {
        kind: chosen,
        request: chequebookOperationsOf(fundingChequebookOperationsSchema.validateSync(body.request, read)),
      };
    case 'batch_purchase':
      return {
        kind: chosen,
        request: batchPurchaseSchema.validateSync(body.request, read) as BatchPurchaseRequest,
      };
    case 'archive_stamp':
    case 'archive_job':
      return {
        kind: chosen,
        request: archiveBuySchema.validateSync(body.request, read) as ArchiveBuyChoice,
      };
  }
}

/** The action the schema took. */
export function fundingRunActionOf(body: { action: string }): FundingRunActionRequest {
  return { action: body.action as FundingRunActionRequest['action'] };
}
