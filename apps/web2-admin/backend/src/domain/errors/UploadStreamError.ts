import { UPLOAD_STREAM_REFUSALS, type UploadStreamAction } from '@streaming-monorepo/web2-admin-common';

/**
 * Refuses an action an upload stream never takes: a stage, a key change, or a publish before it holds its recording.
 * Its message is the sentence the console shows.
 */
export class UploadStreamError extends Error {
  constructor(
    public readonly streamId: string,
    public readonly action: UploadStreamAction,
  ) {
    super(UPLOAD_STREAM_REFUSALS[action]);
    this.name = 'UploadStreamError';
  }
}
