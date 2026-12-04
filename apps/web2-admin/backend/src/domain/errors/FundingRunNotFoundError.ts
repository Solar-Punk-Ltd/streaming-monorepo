/**
 * A route named a funding run the admin does not answer: one never started, a cancelled one, or a dismissed one. The
 * API answers 404 `funding_run_not_found`.
 */
export class FundingRunNotFoundError extends Error {
  constructor(public readonly runId: string) {
    super(`No funding run has the id ${runId}.`);
    this.name = 'FundingRunNotFoundError';
  }
}
