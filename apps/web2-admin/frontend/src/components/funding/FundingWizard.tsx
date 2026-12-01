import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  CircularProgress,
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

import { ModalDialog } from '../ModalDialog';
import { formatUnits } from './amounts';
import { allNodes, checkSend, fundAll, GAS_WEI, TOKENS, type FundNeed } from './balance';
import type { FollowedBulk } from './BulkProgress';
import { FundingFrame, useFundingView } from './FundingFrame';
import { SendDialog } from './SendDialog';
import { TransferProgress } from './TransferProgress';
import type { FundingWizardRequest, WizardRunStep } from './wizard';
import { arrivalOf, walletShortfall, wizardTargets, type NodeTarget } from './wizardPlan';

/** How often the wizard reads the view again while it waits for a send to arrive on the nodes. */
export const ARRIVAL_POLL_MS = 10_000;

/** How long the wizard waits for a send to arrive before it says so, and offers to send what is still missing. */
export const ARRIVAL_SLOW_MS = 2 * 60_000;

/** The wizard's steps, as its stepper names them. The last is the operation's own progress, on its tab. */
export const WIZARD_STEPS = ["What's needed", 'Send', 'Arrival', 'Run', 'Done'] as const;

/** Said under each of the first three steps while there is nothing to fund, so the operation is asked for at once. */
export const NOT_NEEDED = 'Not needed';

/** The wizard's title: the operation alone when there is nothing to fund as it opens, else what it funds the nodes for. */
export function wizardTitle(action: string, funds: boolean): string {
  return funds ? `Fund the nodes for “${action}”` : action;
}

/** Said while the wizard waits for a send that was on its way when it opened. */
export const EARLIER_SEND =
  'A send from the brand wallet is still on its way. The wizard waits for it before it sends.';

/** Said over the operation's confirm step: what it lists is read afresh. */
export const RUN_FRESH = "What it asks for below is read again now, at today's price.";

/** Said once a send takes long to show on the nodes. */
export const SLOW_ARRIVAL =
  'The manager does not read all of it on the nodes yet. A transfer can take a few minutes to show, and one that failed never does: check the transfers above before you send what is still missing.';

/** Said while the wizard's own send is on its way. */
export const SENDING =
  'Sending from the brand wallet. The wizard stays open until each transfer is mined, usually within a minute.';

/** Said while the operation runs, of the action as its button names it. */
export function running(action: string): string {
  return `“${action}” is under way. The wizard stays open until it ends.`;
}

/** How long the wizard holds itself open over a send or the operation before it says that takes longer than usual. */
export const RUN_SLOW_MS = 10 * 60_000;

/** Said once a send or the operation takes longer than usual, when the wizard can be closed again. */
export const TAKING_LONG =
  'This takes longer than usual. It carries on without the wizard, so you can close it and follow it on the tab.';

/** How often the wizard's clock moves while a send or the operation runs, to tell when that takes long. */
const CLOCK_MS = 10_000;

/**
 * Where the wizard is: what is needed and the send (`needs`), the send's transfers on their way (`sending`), waiting
 * until the nodes hold what they need (`arriving`), and the operation itself (`run`): its confirm step, its progress,
 * and done. `since` is when the stage began.
 */
type Stage =
  | { kind: 'needs' }
  | { kind: 'sending'; since: number }
  | { kind: 'arriving'; since: number }
  | { kind: 'run'; step: WizardRunStep; since: number };

/** Whether the wizard works on its own, so it holds itself open: the send, the wait for the nodes, the operation. */
function working(stage: Stage): boolean {
  return stage.kind === 'sending' || stage.kind === 'arriving' || (stage.kind === 'run' && stage.step === 'progress');
}

/**
 * The step the stepper marks: Run for the operation's confirm step and progress, every step done once it ended. With
 * nothing to fund, Run from the start, while the wizard reads the view.
 */
function activeStep(stage: Stage, nothingToFund: boolean): number {
  if (stage.kind === 'run') return stage.step === 'done' ? WIZARD_STEPS.length : 3;
  if (nothingToFund) return 3;
  return { needs: 0, sending: 1, arriving: 2 }[stage.kind];
}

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
 * followed until its transfers settle, then waited for until the nodes hold it, then the operation itself, all in the
 * one modal: its confirm step at the price read afresh, as its tab's dialog draws it, its progress, and done, with each
 * transaction on the block explorer. A node short again at that price takes the wizard back to Send with the
 * difference alone.
 *
 * It reads the view as it opens, and counts what each node is to hold from that reading. A send already on its way is
 * followed first, so the wizard never races it. While it works, the step under way turns into a spinner, a line says
 * what is happening, and the wizard holds itself open until the step ends or takes longer than usual. Closing it never
 * stops what was sent or asked for: the tab reads its view again (`onClosed`) and shows it, and opening it again starts
 * from what is still missing. Each request starts it afresh.
 *
 * Every funding operation is asked for through it, so a request may need nothing: the wizard then opens at Run once
 * it has read the view, What's needed, Send and Arrival say {@link NOT_NEEDED}, and its title names the operation
 * alone. A node found short at the fresh price still takes it back to Send.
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
      setStage({ kind: 'sending', since: Date.now() });
    } else if (request.needs.size === 0) {
      setStage({ kind: 'run', step: 'confirm', since: Date.now() });
    }
  }, [view, targets, request.needs]);

  // While waiting, every reading is held against the targets.
  const arrival = useMemo(
    () => (view && targets && stage.kind === 'arriving' ? arrivalOf(view, targets) : null),
    [view, targets, stage.kind],
  );
  useEffect(() => {
    if (arrival && arrival.missing.size === 0 && !arrival.unread) {
      setStage({ kind: 'run', step: 'confirm', since: Date.now() });
    }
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

  // While a send or the operation runs, a clock moves, so the wizard can tell once that takes longer than usual.
  const ticking = stage.kind === 'sending' || (stage.kind === 'run' && stage.step === 'progress');
  useEffect(() => {
    if (!ticking) return undefined;
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, [ticking]);
  const takingLong = ticking && now - stage.since >= RUN_SLOW_MS;

  // It holds itself open while it works, until a step takes longer than usual: closing then stops nothing.
  const busy = working(stage);
  const holdOpen = busy && !slow && !takingLong;
  // Nothing to fund and no send to follow: What's needed, Send and Arrival say they are not needed, and are not ticked.
  const nothingToFund = needs.size === 0 && followed === null;
  const step = activeStep(stage, nothingToFund);

  // The operation found a node short again at the price it read: back to Send with what that reading says it lacks.
  const onShort = useCallback((missing: ReadonlyMap<string, FundNeed>, reading: FundingView) => {
    setNeeds(missing);
    setTargets(wizardTargets(reading, missing));
    setFollowed(null);
    setStage({ kind: 'needs' });
  }, []);
  const onStep = useCallback((next: WizardRunStep) => setStage({ kind: 'run', step: next, since: Date.now() }), []);

  const close = () => {
    request.onClosed();
    onClose();
  };

  return (
    <ModalDialog
      open
      onClose={close}
      closeDisabled={holdOpen}
      maxWidth="md"
      fullWidth
      aria-labelledby="funding-wizard-title"
    >
      <DialogTitle id="funding-wizard-title">{wizardTitle(request.action, request.needs.size > 0)}</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Stepper activeStep={step} alternativeLabel>
            {WIZARD_STEPS.map((label, index) => (
              <Step key={label} {...(nothingToFund && index < 3 ? { completed: false, disabled: true } : {})}>
                <StepLabel
                  {...(nothingToFund && index < 3
                    ? { optional: <Typography variant="caption">{NOT_NEEDED}</Typography> }
                    : {})}
                  icon={
                    busy && index === step ? (
                      <CircularProgress size={24} aria-label={`${label} under way`} />
                    ) : undefined
                  }
                >
                  {label}
                </StepLabel>
              </Step>
            ))}
          </Stepper>

          <FundingFrame read={read} readLine={(ago) => `Balances as the manager read them ${ago}.`} />

          {view?.configured && stage.kind === 'needs' && targets !== null ? (
            <NeedsStep view={view} needs={needs} labels={labels} onSend={() => setSending(true)} onCheckAgain={load} />
          ) : null}

          {stage.kind === 'sending' && followed ? (
            <Typography variant="body2">
              {followed.items.length === 0 && !followed.settled ? EARLIER_SEND : SENDING}
            </Typography>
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
                {`The transfers have settled. The wizard reads the nodes again every few seconds, and stays open until they hold what “${request.action}” needs.`}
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

          {stage.kind === 'run' ? (
            <Stack spacing={2}>
              {stage.step === 'confirm' ? (
                <Typography variant="body2">
                  {nothingToFund ? RUN_FRESH : `The nodes hold what “${request.action}” needs. ${RUN_FRESH}`}
                </Typography>
              ) : null}
              {stage.step === 'progress' ? <Typography variant="body2">{running(request.action)}</Typography> : null}
              {request.run({ onShort, onStep })}
            </Stack>
          ) : null}

          {takingLong ? <Alert severity="warning">{TAKING_LONG}</Alert> : null}
        </Stack>
      </DialogContent>

      {sending && view ? (
        <SendDialog
          check={checkSend(view, fundAll({}, needs))}
          onSent={(answer) => {
            setSending(false);
            setFollowed({ bulkId: answer.bulkId, items: answer.items, settled: false });
            setStage({ kind: 'sending', since: Date.now() });
          }}
          onCancel={() => setSending(false)}
        />
      ) : null}
    </ModalDialog>
  );
}
