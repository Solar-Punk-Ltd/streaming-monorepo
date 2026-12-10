import type { AdmissionHold } from '../deployAttempts.js';

/**
 * A deploy attempt that may not start now, because another holds its project or the daemon. `hold` says which, for
 * a refusal by the admission rule (`whyAdmissionIsRefused`), and is null for one that names no hold.
 */
export class DeployAttemptRefusedError extends Error {
  constructor(
    public readonly profileName: string,
    public readonly reason: string,
    public readonly hold: AdmissionHold | null = null,
  ) {
    super(reason);
    this.name = 'DeployAttemptRefusedError';
  }
}
