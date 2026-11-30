import type { ImportRefusalProblem } from '@streaming-monorepo/web2-admin-common';

/**
 * An import cannot start, or an action cannot be done to it now: another job holds the place, the stream takes no
 * import, there is no node or stamp to write onto, ffmpeg is missing, the disk is short, or the import is in a state
 * the action does not apply to. `message` is the sentence the console shows. Nothing changed. The API answers 409
 * `import_refused`.
 */
export class ImportRefusedError extends Error {
  constructor(
    public readonly problem: ImportRefusalProblem,
    message: string,
  ) {
    super(message);
    this.name = 'ImportRefusedError';
  }
}

/**
 * No import with this id is on the server: it was cancelled, replaced by a newer one, or its stream was deleted. The
 * API answers 404, and the console reads the import on the server again.
 */
export class ImportNotFoundError extends Error {
  constructor(public readonly importId: string) {
    super(`Import not found: ${importId}`);
    this.name = 'ImportNotFoundError';
  }
}
