import { IMPORT_ACTIONS } from '@streaming-monorepo/web2-admin-common';
import { number, object, string } from 'yup';

import { UUID_RE } from './stream.js';

export const importIdParamSchema = object({
  id: string().required().matches(UUID_RE, 'id must be a UUID'),
}).strict();

/** The file a user picked, as the browser describes it: its own name, its size, and its last change or null. */
const importFileSchema = object({
  fileName: string().required('file.fileName is required').max(255, 'file.fileName must be at most 255 characters'),
  sizeBytes: number()
    .required('file.sizeBytes is required')
    .integer('file.sizeBytes must be a whole number')
    .min(1, 'file.sizeBytes must be positive'),
  lastModified: number().nullable().defined('file.lastModified must be a number or null'),
})
  .strict()
  .default(undefined);

/** An action, with the file `replace_file` takes and the archive stamp `use_stamp` takes. */
export const importActionSchema = object({
  action: string()
    .required()
    .oneOf([...IMPORT_ACTIONS], `action must be one of ${IMPORT_ACTIONS.join(', ')}`),
  file: importFileSchema.when('action', {
    is: 'replace_file',
    then: (schema) => schema.required('file is required with replace_file'),
    otherwise: (schema) => schema.optional(),
  }),
  batchId: string().when('action', {
    is: 'use_stamp',
    then: (schema) =>
      schema
        .required('batchId is required with use_stamp')
        .matches(/^(0x)?[0-9a-fA-F]{64}$/, 'batchId must be 64 hex digits'),
    otherwise: (schema) => schema.optional(),
  }),
}).strict();
