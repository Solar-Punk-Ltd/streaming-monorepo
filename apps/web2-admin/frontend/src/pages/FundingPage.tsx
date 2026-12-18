import { useCallback, useState } from 'react';
import { Stack, Tab, Tabs, Typography } from '@mui/material';
import type { FundingRunHold } from '@streaming-monorepo/web2-admin-common';

import { FIRST_AUTO_TOPUP_DRAFT, type AutoTopUpDraft } from '../components/funding/autoTopUp';
import { AutoTopUpTab } from '../components/funding/AutoTopUpTab';
import { BalanceTab } from '../components/funding/BalanceTab';
import type { Drafts } from '../components/funding/balance';
import { FIRST_CHEQUEBOOK_SELECTION, type ChequebookSelection } from '../components/funding/chequebooks';
import { ChequebooksTab } from '../components/funding/ChequebooksTab';
import { useRunFinishes } from '../components/funding/fundingRunStart';
import { HistoryTab } from '../components/funding/HistoryTab';
import { FIRST_STAMP_SELECTION, type StampSelection } from '../components/funding/stamps';
import { StampsTab } from '../components/funding/StampsTab';
import { withTicks } from '../components/funding/Ticks';

type FundingTab = 'balance' | 'stamps' | 'chequebooks' | 'autotopup' | 'history';

/** `selection` with none of `keys` ticked, or `selection` itself when none of them is. */
function unticked<S extends { ticked: ReadonlySet<string> }>(selection: S, keys: readonly string[]): S {
  if (!keys.some((key) => selection.ticked.has(key))) return selection;
  return { ...selection, ticked: withTicks(selection.ticked, keys, false) };
}

/** The keys of the holds of one kind. */
const keysOf = (held: readonly FundingRunHold[], kind: FundingRunHold['kind']) =>
  held.filter((hold) => hold.kind === kind).map((hold) => hold.key);

/**
 * Funding: keeping the brand's stages alive from the admin. The Balance tab funds the node wallets from the brand
 * wallet, the Stamps tab tops up and dilutes the nodes' batches, and marks them for auto top-up, the Chequebooks tab
 * brings the nodes' chequebooks to a target, each node paying from its own wallet, the Auto top-up tab holds the
 * settings of auto top-up and what its jobs are doing, and the History tab lists every funding action taken through
 * the admin. Every operation goes through the manager.
 *
 * The tabs are drawn one at a time, so what each holds lives here, not in the tab: the Balance tab's ticks and amounts,
 * the Stamps tab's operation, days, steps and ticks, the Chequebooks tab's target and ticks, and the Auto top-up tab's
 * numbers as typed. Switching tabs keeps them; a reload or leaving the page does not. Each tab still reads the view
 * afresh when it is shown, and clears its own ticks, with the Balance tab's amounts, once what they ask for is sent.
 * A funding run that finishes unticks the batches and the chequebooks it held, however they came to be ticked, so an
 * operation that is done is not asked for again by mistake.
 *
 * Every operation of the Stamps and the Chequebooks tabs runs through the funding wizard as a funding run on the admin
 * server: Start Wizard starts it, and its wizard, which the header holds on every page, sends each node what the
 * operation still needs from the brand wallet, then asks for the operation and follows it to its end. With nothing to
 * send, it starts at the operation's confirm step. `docs/architecture/funding-runs.md`.
 */
export function FundingPage() {
  const [tab, setTab] = useState<FundingTab>('balance');
  const [drafts, setDrafts] = useState<Drafts>({});
  const [stamps, setStamps] = useState<StampSelection>(FIRST_STAMP_SELECTION);
  const [chequebooks, setChequebooks] = useState<ChequebookSelection>(FIRST_CHEQUEBOOK_SELECTION);
  const [autoTopUp, setAutoTopUp] = useState<AutoTopUpDraft>(FIRST_AUTO_TOPUP_DRAFT);

  useRunFinishes(
    useCallback((held: readonly FundingRunHold[]) => {
      const batches = keysOf(held, 'batch');
      const nodes = keysOf(held, 'chequebook');
      if (batches.length > 0) setStamps((current) => unticked(current, batches));
      if (nodes.length > 0) setChequebooks((current) => unticked(current, nodes));
    }, []),
  );

  return (
    <Stack spacing={3}>
      <Typography variant="h5" component="h1">
        Funding
      </Typography>
      <Tabs value={tab} onChange={(_event, next: FundingTab) => setTab(next)} aria-label="Funding">
        <Tab value="balance" label="Balance" />
        <Tab value="stamps" label="Stamps" />
        <Tab value="chequebooks" label="Chequebooks" />
        <Tab value="autotopup" label="Auto top-up" />
        <Tab value="history" label="History" />
      </Tabs>
      {tab === 'balance' ? <BalanceTab drafts={drafts} onDrafts={setDrafts} /> : null}
      {tab === 'stamps' ? <StampsTab selection={stamps} onSelection={setStamps} /> : null}
      {tab === 'chequebooks' ? <ChequebooksTab selection={chequebooks} onSelection={setChequebooks} /> : null}
      {tab === 'autotopup' ? <AutoTopUpTab draft={autoTopUp} onDraft={setAutoTopUp} /> : null}
      {tab === 'history' ? <HistoryTab /> : null}
    </Stack>
  );
}
