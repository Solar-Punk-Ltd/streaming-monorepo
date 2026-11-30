import type { FundNeed } from './balance';

/**
 * What opens the funding wizard: an operation the Stamps tab, the Chequebooks tab or Buy new cannot ask for yet only
 * because some of its nodes lack xBZZ or hold no xDAI.
 */
export interface FundingWizardRequest {
  /** The operation as its button names it, such as "Top up 3 batches", "Apply" or "Buy". */
  action: string;
  /**
   * What each such node needs, by node id, as `fundNeeds` gives it: with the price margin for a stamp operation, exact
   * for a chequebook deposit.
   */
  needs: ReadonlyMap<string, FundNeed>;
  /** Asks for the operation once its nodes hold what they need: the tab's own flow, which reads the price again. */
  proceed: () => void;
}
