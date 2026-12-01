import { useCallback, useState } from 'react';
import { Stack, Tab, Tabs, Typography } from '@mui/material';

import { FIRST_AUTO_TOPUP_DRAFT, type AutoTopUpDraft } from '../components/funding/autoTopUp';
import { AutoTopUpTab } from '../components/funding/AutoTopUpTab';
import { BalanceTab } from '../components/funding/BalanceTab';
import {
  fundAll,
  fundFocus,
  marginFills,
  type Drafts,
  type FundNeed,
  type NodeFocus,
} from '../components/funding/balance';
import { FIRST_CHEQUEBOOK_SELECTION, type ChequebookSelection } from '../components/funding/chequebooks';
import { ChequebooksTab } from '../components/funding/ChequebooksTab';
import { FundingWizard } from '../components/funding/FundingWizard';
import { FIRST_STAMP_SELECTION, type StampSelection } from '../components/funding/stamps';
import { StampsTab } from '../components/funding/StampsTab';
import type { FundingWizardRequest } from '../components/funding/wizard';

type FundingTab = 'balance' | 'stamps' | 'chequebooks' | 'autotopup';

/**
 * Funding: keeping the brand's stages alive from the admin. The Balance tab funds the node wallets from the brand
 * wallet, the Stamps tab tops up and dilutes the nodes' batches, and marks them for auto top-up, the Chequebooks tab
 * brings the nodes' chequebooks to a target, each node paying from its own wallet, and the Auto top-up tab holds the
 * settings of auto top-up and what its jobs are doing. Every operation goes through the manager.
 *
 * The tabs are drawn one at a time, so what each holds lives here, not in the tab: the Balance tab's ticks and amounts,
 * the Stamps tab's operation, days, steps and ticks, the Chequebooks tab's target and ticks, and the Auto top-up tab's
 * numbers as typed. Switching tabs keeps them; a reload or leaving the page does not. Each tab still reads the view
 * afresh when it is shown, and clears its own ticks, with the Balance tab's amounts, once what they ask for is sent.
 *
 * Fund all, on the Stamps or the Chequebooks tab, opens the Balance tab with every node the tab finds short of xBZZ
 * or without xDAI ticked, and its fields raised to what it lacks, into what the Balance tab already holds: the xBZZ,
 * rounded up to three decimals, and 0.01 xDAI for one that holds none, never lower than what was typed there. The
 * first such field takes the focus; a tab picked by hand takes none. The xBZZ of a stamp operation, Fund all's on the
 * Stamps tab, carries the price margin, which the Balance tab says while a field holds it; a chequebook deposit's is
 * exact. An operation whose only problems are funding ones opens the funding wizard from its own button, Start Wizard
 * in a buy dialog, and the page holds its request.
 */
export function FundingPage() {
  const [tab, setTab] = useState<FundingTab>('balance');
  const [drafts, setDrafts] = useState<Drafts>({});
  const [focus, setFocus] = useState<NodeFocus | null>(null);
  const [stamps, setStamps] = useState<StampSelection>(FIRST_STAMP_SELECTION);
  const [chequebooks, setChequebooks] = useState<ChequebookSelection>(FIRST_CHEQUEBOOK_SELECTION);
  const [autoTopUp, setAutoTopUp] = useState<AutoTopUpDraft>(FIRST_AUTO_TOPUP_DRAFT);
  const [margins, setMargins] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [wizard, setWizard] = useState<FundingWizardRequest | null>(null);

  const fund = useCallback((needs: ReadonlyMap<string, FundNeed>, margin: boolean) => {
    setDrafts((current) => fundAll(current, needs));
    setMargins((current) => marginFills(current, needs, margin));
    setFocus(fundFocus(needs));
    setTab('balance');
  }, []);
  const fundStamps = useCallback((needs: ReadonlyMap<string, FundNeed>) => fund(needs, true), [fund]);
  const fundChequebooks = useCallback((needs: ReadonlyMap<string, FundNeed>) => fund(needs, false), [fund]);

  return (
    <Stack spacing={3}>
      <Typography variant="h5" component="h1">
        Funding
      </Typography>
      <Tabs
        value={tab}
        onChange={(_event, next: FundingTab) => {
          setFocus(null);
          setTab(next);
        }}
        aria-label="Funding"
      >
        <Tab value="balance" label="Balance" />
        <Tab value="stamps" label="Stamps" />
        <Tab value="chequebooks" label="Chequebooks" />
        <Tab value="autotopup" label="Auto top-up" />
      </Tabs>
      {tab === 'balance' ? <BalanceTab drafts={drafts} onDrafts={setDrafts} focus={focus} margins={margins} /> : null}
      {tab === 'stamps' ? (
        <StampsTab selection={stamps} onSelection={setStamps} onFund={fundStamps} onWizard={setWizard} />
      ) : null}
      {tab === 'chequebooks' ? (
        <ChequebooksTab
          selection={chequebooks}
          onSelection={setChequebooks}
          onFund={fundChequebooks}
          onWizard={setWizard}
        />
      ) : null}
      {tab === 'autotopup' ? <AutoTopUpTab draft={autoTopUp} onDraft={setAutoTopUp} /> : null}
      {wizard ? <FundingWizard request={wizard} onClose={() => setWizard(null)} /> : null}
    </Stack>
  );
}
