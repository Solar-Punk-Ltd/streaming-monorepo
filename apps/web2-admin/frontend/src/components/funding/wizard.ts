import type { ReactNode } from 'react';
import type { FundingView } from '@streaming-monorepo/web2-admin-common';

import type { FundNeed } from './balance';

/** Where the operation the wizard draws stands: its confirm step, its progress once asked for, and done. */
export type WizardRunStep = 'confirm' | 'progress' | 'done';

/** What the wizard hands the operation it draws, once the operation's nodes hold what they need. */
export interface WizardRunProps {
  /**
   * Said when a node is short again at the price read afresh: what each such node needs now, as `fundNeeds` gives it,
   * and the view that was read from. The wizard goes back to Send with that alone.
   */
  onShort: (needs: ReadonlyMap<string, FundNeed>, view: FundingView) => void;
  /** Said as the operation moves on, so the wizard's steps follow it. */
  onStep: (step: WizardRunStep) => void;
}

/**
 * What opens the funding wizard: a funding operation, which is asked for through it alone, from the Stamps tab, the
 * Chequebooks tab, Buy new, Buy an archive stamp, or the archive panel's new stamp. Some of its nodes may lack xBZZ or
 * hold no xDAI; when none does, `needs` is empty and the wizard opens at Run.
 */
export interface FundingWizardRequest {
  /**
   * The operation as its button or its dialog names it, such as "Top up 3 batches", "Apply" or "Buy an archive stamp":
   * the wizard's title with nothing to fund.
   */
  action: string;
  /**
   * What each such node needs, by node id, as `fundNeeds` gives it: with the price margin for a stamp operation, exact
   * for a chequebook deposit. Empty when every node holds what the operation needs.
   */
  needs: ReadonlyMap<string, FundNeed>;
  /**
   * The operation inside the wizard once its nodes hold what they need: its confirm step at the price read afresh, the
   * button that asks for it, its progress, and its results with each transaction on the block explorer.
   */
  run: (props: WizardRunProps) => ReactNode;
  /** Said when the wizard closes, so the tab reads the view again and follows what was asked for. */
  onClosed: () => void;
}
