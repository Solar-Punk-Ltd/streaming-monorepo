import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Step,
  StepLabel,
  Stepper,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import type { FundingTransferItem, FundingTransferKind, FundingView } from '@streaming-monorepo/web2-admin-common';

import { formatUnits } from './amounts';
import { allNodes, checkSend, fundAll, GAS_WEI, TOKENS, type FundNeed } from './balance';
import type { FollowedBulk } from './BulkProgress';
import { FundingFrame, useFundingView } from './FundingFrame';
import { SendDialog } from './SendDialog';
import { TransferProgress } from './TransferProgress';
import type { FundingWizardRequest } from './wizard';
import { arrivalOf, walletShortfall, wizardTargets, type NodeTarget } from './wizardPlan';

/** How often the wizard reads the view again while it waits for a send to arrive on the nodes. */
export const ARRIVAL_POLL_MS = 10_000;

/** How long the wizard waits for a send to arrive before it says so, and offers to send what is still missing. */
export const ARRIVAL_SLOW_MS = 2 * 60_000;

/** The wizard's steps, as its stepper names them. The last is the operation's own progress, on its tab. */
export const WIZARD_STEPS = ["What's needed", 'Send', 'Arrival', 'Run', 'Done'] as const;

/** Said while the wizard waits for a send that was on its way when it opened. */
export const EARLIER_SEND =
  'A send from the brand wallet is still on its way. The wizard waits for it before it sends.';

/** Said once a send takes long to show on the nodes. */
export const SLOW_ARRIVAL =
  'The manager does not read all of it on the nodes yet. A transfer can take a few minutes to show, and one that failed never does: check the transfers above before you send what is still missing.';

/**
 * Where the wizard is: what is needed and the send (`needs`), the send's transfers on their way (`sending`), waiting
 * until the nodes hold what they need (`arriving`), and the operation ready to ask for (`ready`).
 */
type Stage = { kind: 'needs' } | { kind: 'sending' } | { kind: 'arriving'; since: number } | { kind: 'ready' };

const ACTIVE_STEP: Readonly<Record<Stage['kind'], number>> = { needs: 0, sending: 1, arriving: 2, ready: 3 };

function amountOf(value: string, kind: FundingTransferKind): string {
  return `${formatUnits(value, TOKENS[kind].decimals)} ${TOKENS[kind].name}`;
}

/** Each node short of funds, with the xBZZ and the xDAI the brand wallet sends it. */
function NeedsTable({ needs, labels }: { needs: ReadonlyMap<string, FundNeed>; labels: ReadonlyMap<string, string> }) {
  return (
    <Table size="small" aria-label="What the nodes need">
      <TableHead>
        <TableRow>
          <TableCell>Node</TableCell>
          <TableCell align="right">xBZZ</TableCell>
          <TableCell align="right">xDAI</TableCell>
        </TableRow>
      </TableHead>
      <TableBody>
        {[...needs].map(([nodeId, need]) => (
          <TableRow key={nodeId}>
            <TableCell>{labels.get(nodeId) ?? nodeId}</TableCell>
            <TableCell align="right">{need.fundPlur === null ? '—' : amountOf(need.fundPlur, 'xbzz')}</TableCell>
            <TableCell align="right">{need.noGas ? amountOf(GAS_WEI, 'xdai') : '—'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * The first step: what each node needs, what that comes to, and whether the brand wallet holds it. While it does not,
 * or a node's address is not confirmed, the wizard says why and stops there; Check again reads the view anew.
 */
function NeedsStep({
  view,
  needs,
  labels,
  onSend,
  onCheckAgain,
}: {
  view: FundingView;
  needs: ReadonlyMap<string, FundNeed>;
  labels: ReadonlyMap<string, string>;
  onSend: () => void;
  onCheckAgain: () => void;
}) {
  const check = useMemo(() => checkSend(view, fundAll({}, needs)), [view, needs]);
  const short = walletShortfall(check, view.wallet);
  const kinds = (['xbzz', 'xdai'] as const).filter((kind) => short[kind] !== undefined);
  // The wallet's own lines say how much more it needs; the others, such as an address to confirm, as checkSend says them.
  const problems = check.problems.filter((problem) => !/^That is more .* than the brand wallet holds\.$/.test(problem));
  const stops = kinds.length > 0 || problems.length > 0;
  return (
    <Stack spacing={2}>
      <NeedsTable needs={needs} labels={labels} />
      <Typography variant="body2">
        In all: {amountOf(check.totals.xbzz, 'xbzz')} and {amountOf(check.totals.xdai, 'xdai')}, from the brand wallet.
      </Typography>
      {kinds.map((kind) => {
        const balance = (kind === 'xdai' ? view.wallet?.xdaiWei : view.wallet?.xbzzPlur) ?? '0';
        return (
          <Alert key={kind} severity="error">
            The brand wallet holds {amountOf(balance, kind)}, {amountOf(short[kind]!, kind)} short of the{' '}
            {amountOf(check.totals[kind], kind)} to send. Send {TOKENS[kind].name} to the brand wallet,{' '}
            {view.wallet?.address}, then check again.
          </Alert>
        );
      })}
      {problems.map((problem) => (
        <Alert key={problem} severity="error">
          {problem}
        </Alert>
      ))}
      <Stack direction="row" spacing={1}>
        {stops ? (
          <Button onClick={onCheckAgain}>Check again</Button>
        ) : (
          <Button variant="contained" onClick={onSend}>
            Send
          </Button>
        )}
      </Stack>
    </Stack>
  );
}

/** A number for each request the wizard is drawn from, so a new request starts it afresh even under the same action. */
const requestIds = new WeakMap<FundingWizardRequest, number>();
let lastRequestId = 0;

function requestIdOf(request: FundingWizardRequest): number {
  let id = requestIds.get(request);
  if (id === undefined) {
    lastRequestId += 1;
    id = lastRequestId;
    requestIds.set(request, id);
  }
  return id;
}

/**
 * The funding wizard: what an operation's nodes need, sent from the brand wallet through the Balance tab's own send,
 * followed until its transfers settle, then waited for until the nodes hold it, then the operation, asked for on its
 * tab, whose own dialog and progress take it from there. The tab reads the price again, and a node short again opens
 * the wizard again with the difference.
 *
 * It reads the view as it opens, and counts what each node is to hold from that reading. A send already on its way is
 * followed first, so the wizard never races it. Closing it at any step is safe: what was sent or asked for carries on
 * and shows on the tabs, and opening it again starts from what is still missing. Each request starts it afresh, the
 * one the operation's flow hands over as the wizard closes among them.
 */
export function FundingWizard({ request, onClose }: { request: FundingWizardRequest; onClose: () => void }) {
  return <Wizard key={requestIdOf(request)} request={request} onClose={onClose} />;
}

function Wizard({ request, onClose }: { request: FundingWizardRequest; onClose: () => void }) {
  const [stage, setStage] = useState<Stage>({ kind: 'needs' });
  const [needs, setNeeds] = useState<ReadonlyMap<string, FundNeed>>(request.needs);
  const [targets, setTargets] = useState<ReadonlyMap<string, NodeTarget> | null>(null);
  const [followed, setFollowed] = useState<FollowedBulk<FundingTransferItem> | null>(null);
  const [sending, setSending] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;

  const labels = useMemo(() => new Map(view ? allNodes(view).map((node) => [node.nodeId, node.label]) : []), [view]);

  // The first reading fixes the targets, and finds a send still on its way.
  useEffect(() => {
    if (!view?.configured || targets !== null) return;
    setTargets(wizardTargets(view, request.needs));
    if (view.openBulkId) {
      setFollowed({ bulkId: view.openBulkId, items: [], settled: false });
      setStage({ kind: 'sending' });
    } else if (request.needs.size === 0) {
      setStage({ kind: 'ready' });
    }
  }, [view, targets, request.needs]);

  // While waiting, every reading is held against the targets.
  const arrival = useMemo(
    () => (view && targets && stage.kind === 'arriving' ? arrivalOf(view, targets) : null),
    [view, targets, stage.kind],
  );
  useEffect(() => {
    if (arrival && arrival.missing.size === 0 && !arrival.unread) setStage({ kind: 'ready' });
  }, [arrival]);

  useEffect(() => {
    if (stage.kind !== 'arriving') return undefined;
    const timer = setInterval(() => {
      setNow(Date.now());
      load();
    }, ARRIVAL_POLL_MS);
    return () => clearInterval(timer);
  }, [stage.kind, load]);

  const onSettled = useCallback(() => {
    setFollowed((current) => current && { ...current, settled: true });
    setStage((current) => (current.kind === 'sending' ? { kind: 'arriving', since: Date.now() } : current));
    setNow(Date.now());
    load();
  }, [load]);

  const slow = stage.kind === 'arriving' && now - stage.since >= ARRIVAL_SLOW_MS;

  const run = () => {
    onClose();
    request.proceed();
  };

  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth aria-labelledby="funding-wizard-title">
      <DialogTitle id="funding-wizard-title">{`Fund the nodes for “${request.action}”`}</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Stepper activeStep={ACTIVE_STEP[stage.kind]} alternativeLabel>
            {WIZARD_STEPS.map((label) => (
              <Step key={label}>
                <StepLabel>{label}</StepLabel>
              </Step>
            ))}
          </Stepper>

          <FundingFrame read={read} readLine={(ago) => `Balances as the manager read them ${ago}.`} />

          {view?.configured && stage.kind === 'needs' && targets !== null ? (
            <NeedsStep view={view} needs={needs} labels={labels} onSend={() => setSending(true)} onCheckAgain={load} />
          ) : null}

          {stage.kind === 'sending' && followed && followed.items.length === 0 && !followed.settled ? (
            <Typography variant="body2">{EARLIER_SEND}</Typography>
          ) : null}
          {followed && (stage.kind === 'sending' || stage.kind === 'arriving') ? (
            <TransferProgress
              key={followed.bulkId}
              bulkId={followed.bulkId}
              initial={followed.items}
              labels={labels}
              onSettled={onSettled}
              onDismiss={() => undefined}
            />
          ) : null}

          {stage.kind === 'arriving' ? (
            <Stack spacing={1}>
              <Typography variant="body2">
                The transfers have settled. The wizard reads the nodes again every few seconds until they hold what “
                {request.action}” needs.
              </Typography>
              {slow ? <Alert severity="warning">{SLOW_ARRIVAL}</Alert> : null}
              {slow && arrival && arrival.missing.size > 0 ? (
                <Stack direction="row">
                  <Button
                    onClick={() => {
                      setNeeds(arrival.missing);
                      setFollowed(null);
                      setStage({ kind: 'needs' });
                    }}
                  >
                    Send what is still missing
                  </Button>
                </Stack>
              ) : null}
            </Stack>
          ) : null}

          {stage.kind === 'ready' ? (
            <Stack spacing={1}>
              <Typography variant="body2">
                The nodes hold what “{request.action}” needs. It reads the price again as it is asked for, and asks for
                your password as it always does. Its progress, with each transaction on the block explorer, shows on its
                tab.
              </Typography>
              <Stack direction="row">
                <Button variant="contained" onClick={run}>
                  {request.action}
                </Button>
              </Stack>
            </Stack>
          ) : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>

      {sending && view ? (
        <SendDialog
          check={checkSend(view, fundAll({}, needs))}
          onSent={(answer) => {
            setSending(false);
            setFollowed({ bulkId: answer.bulkId, items: answer.items, settled: false });
            setStage({ kind: 'sending' });
          }}
          onCancel={() => setSending(false)}
        />
      ) : null}
    </Dialog>
  );
}
