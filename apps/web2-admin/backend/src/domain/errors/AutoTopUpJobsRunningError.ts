/**
 * Refuses Run jobs now while another backend of the admin holds the tick lock: that backend is running the jobs, and
 * their runs show on the Auto top-up tab once it ends.
 */
export class AutoTopUpJobsRunningError extends Error {
  constructor() {
    super('Another backend of the admin is running the jobs right now. Their runs show here once it ends.');
    this.name = 'AutoTopUpJobsRunningError';
  }
}
