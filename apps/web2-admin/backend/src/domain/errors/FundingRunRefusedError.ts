import type { FundingRunRefusalProblem } from '@streaming-monorepo/web2-admin-common';

/**
 * A funding run cannot start, or a step cannot be done to it now: five runs are open, an open run holds a batch, a
 * chequebook, a Buy new row or an archive it names (`runId` names that run), it names something the manager does not
 * list or the run did not choose, another send or operation is on its way, or the run stands where the step does not
 * apply. `message` is the sentence the console shows. Nothing changed. The API answers 409 `funding_run_refused`.
 */
export class FundingRunRefusedError extends Error {
  constructor(
    public readonly problem: FundingRunRefusalProblem,
    message: string,
    public readonly runId: string | null = null,
  ) {
    super(message);
    this.name = 'FundingRunRefusedError';
  }
}
