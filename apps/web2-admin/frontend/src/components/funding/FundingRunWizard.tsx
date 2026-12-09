import { useCallback, useMemo, useState, type ReactNode } from 'react';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import {
  Alert,
  Button,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  Step,
  StepLabel,
  Stepper,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  fundingRunTransfers,
  operationNeedsPassword,
  type FundingRun,
  type FundingRunActionRequest,
  type FundingRunNeedRequest,
  type FundingRunOperationRequest,
  type FundingRunStep,
  type FundingTransferKind,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import { errorMessage } from '../../errors';
import { ApiError } from '../../http';
import { ConfirmDialog } from '../ConfirmDialog';
import { ModalDialog } from '../ModalDialog';
import { formatUnits } from './amounts';
import { checkSend, fundAll, GAS_WEI, TOKENS, type FundNeed, type SendCheck } from './balance';
import { FEE_NOTE } from './SendDialog';
import { FundingFrame, useFundingView } from './FundingFrame';
import { useFundingRuns, type FundingRunWizardProps } from './fundingRunSeams';
import { PasswordDialog } from './PasswordDialog';
import { RunOperation } from './RunOperations';
import { TransferProgress } from './TransferProgress';

/** The wizard's steps, as its stepper names them. */
export const RUN_STEPS = ["What's needed", 'Send', 'Arrival', 'Run', 'Done'] as const;

/** Said under each of the first three steps of a run with nothing to fund, which starts at Run. */
export const NOT_NEEDED = 'Not needed';

/** The wizard's title: the operation alone when the run funds nothing, else what it funds the nodes for. */
export function runWizardTitle(run: FundingRun): string {
  return run.needs.length > 0 ? `Fund the nodes for “${run.title}”` : run.title;
}

/** Who started the run, said under its title. */
export function startedLine(run: FundingRun): string {
  return `Started by ${run.startedByYou ? 'you' : run.startedBy}.`;
}

/** Said at What's needed while another send holds the brand wallet. */
export const WAITS_FOR_SEND = 'Waits for another send from the brand wallet. Send comes on once that send has settled.';

/** Said while a node could not be read, so the run sends nothing until it is. */
export const NODE_UNREAD = 'A node could not be read, so nothing is sent until it is read again.';

/** Said while the run's send is on its way. */
export const RUN_SENDING = 'Sending from the brand wallet. Each transfer is usually mined within a minute.';

/** Said while the run waits for its send to show on the nodes. */
export function arrivingLine(title: string): string {
  return `The transfers have settled. The nodes are read again every few seconds, until they hold what “${title}” needs.`;
}

/** Said once a send takes long to show on the nodes. */
export const SLOW_ARRIVAL =
  'The manager does not read all of it on the nodes yet. A transfer can take a few minutes to show, and one that failed never does: check the transfers above before you send what is still missing.';

/** Said over the operation's confirm step: what it lists is read afresh. */
export const RUN_FRESH = "What it asks for below is read again now, at today's price.";

/** Said while the operation runs. */
export function underWayLine(title: string): string {
  return `“${title}” is under way.`;
}

/** Said once the run is done. */
export const RUN_DONE = 'Done. Dismiss takes the run off the Funding list, for everyone.';

/** Said once the run failed, when the admin says no more of why. */
export const RUN_FAILED = 'The run failed.';

/** The labels of the run's own actions, as the API offers them. */
export const ACTION_LABELS: Readonly<Record<FundingRunActionRequest['action'], string>> = {
  cancel: 'Cancel run',
  end: 'End run',
  dismiss: 'Dismiss',
};

/** What Cancel run asks before it cancels: its title and what it says. */
export const CANCEL_RUN_TITLE = 'Cancel this run?';
export const CANCEL_RUN_PROMPT =
  'Nothing was sent and nothing was asked for, so the run just goes: it leaves the Funding list for everyone.';

/** What End run asks before it ends the run: its title and what it says. */
export const END_RUN_TITLE = 'End this run?';
export const END_RUN_PROMPT =
  'The run ends as failed, and its operation is not asked for. What was sent stays on the nodes.';

/** The actions that ask first, with the question each asks. */
const ASKS_FIRST: Readonly<Partial<Record<FundingRunActionRequest['action'], { title: string; prompt: string }>>> = {
  cancel: { title: CANCEL_RUN_TITLE, prompt: CANCEL_RUN_PROMPT },
  end: { title: END_RUN_TITLE, prompt: END_RUN_PROMPT },
};

/** The actions that take the run off the list, so its wizard closes once one is done. */
const LEAVES_THE_LIST: ReadonlySet<FundingRunActionRequest['action']> = new Set(['cancel', 'dismiss']);

/** The step the stepper marks: Run for the confirm step and the progress, every step done once the run finished. */
function activeStep(step: FundingRunStep): number {
  switch (step) {
    case 'needs':
      return 0;
    case 'sending':
      return 1;
    case 'arriving':
      return 2;
    case 'confirm':
    case 'running':
      return 3;
    case 'done':
      return RUN_STEPS.length;
  }
}

/** Whether the run works on its own at this step, so the step under way shows a spinner. */
function working(step: FundingRunStep): boolean {
  return step === 'sending' || step === 'arriving' || step === 'running';
}

function amountOf(value: string, kind: FundingTransferKind): string {
  return `${formatUnits(value, TOKENS[kind].decimals)} ${TOKENS[kind].name}`;
}

/** A balance in base units, or null when it is not one. */
function units(value: string | null | undefined): bigint | null {
  return value !== null && value !== undefined && /^\d+$/.test(value) ? BigInt(value) : null;
}

/** What a send of `needs` comes to, and why the brand wallet cannot make it, as the Balance tab's send checks it. */
function sendCheck(view: FundingView, needs: readonly FundingRunNeedRequest[]): SendCheck {
  const byNode = new Map<string, FundNeed>(
    needs.map((need) => [need.nodeId, { fundPlur: need.fundPlur, noGas: need.noGas }]),
  );
  return checkSend(view, fundAll({}, byNode));
}

/** Each node short of funds, with the xBZZ and the xDAI the brand wallet sends it. */
function NeedsTable({
  needs,
  labels,
}: {
  needs: readonly FundingRunNeedRequest[];
  labels: ReadonlyMap<string, string>;
}) {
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
        {needs.map((need) => (
          <TableRow key={need.nodeId}>
            <TableCell>{labels.get(need.nodeId) ?? need.nodeId}</TableCell>
            <TableCell align="right">{need.fundPlur === null ? '—' : amountOf(need.fundPlur, 'xbzz')}</TableCell>
            <TableCell align="right">{need.noGas ? amountOf(GAS_WEI, 'xdai') : '—'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * What a send sends, `needs`, what that comes to, and whether the brand wallet holds it, read as the step is shown.
 * While it does not, or a node's address is not confirmed, the step says why and offers Check again in place of the
 * send. The send's button, `sendLabel`, is offered while the run's actions take `send`.
 */
function SendStep({
  run,
  needs,
  labels,
  sendLabel,
  onSend,
}: {
  run: FundingRun;
  needs: readonly FundingRunNeedRequest[];
  labels: ReadonlyMap<string, string>;
  sendLabel: string;
  onSend: () => void;
}) {
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;
  const check = useMemo(() => (view?.configured ? sendCheck(view, needs) : null), [view, needs]);
  const maySend = run.actions.includes('send');

  // The wallet's own lines say how much more it needs; the others, such as an address to confirm, as checkSend says them.
  const short = check
    ? (['xbzz', 'xdai'] as const).flatMap((kind) => {
        const balance = units(kind === 'xdai' ? view?.wallet?.xdaiWei : view?.wallet?.xbzzPlur);
        if (!check.over[kind] || balance === null) return [];
        const total = check.totals[kind];
        return [{ kind, balance: balance.toString(), lacks: (BigInt(total) - balance).toString(), total }];
      })
    : [];
  const problems = (check?.problems ?? []).filter(
    (problem) => !/^That is more .* than the brand wallet holds\.$/.test(problem),
  );
  const stops = short.length > 0 || problems.length > 0;

  return (
    <Stack spacing={2}>
      <FundingFrame read={read} readLine={(ago) => `Balances as the manager read them ${ago}.`} />
      <NeedsTable needs={needs} labels={labels} />
      {check ? (
        <Typography variant="body2">
          In all: {amountOf(check.totals.xbzz, 'xbzz')} and {amountOf(check.totals.xdai, 'xdai')}, from the brand
          wallet.
        </Typography>
      ) : null}
      {short.map(({ kind, balance, lacks, total }) => (
        <Alert key={kind} severity="error">
          The brand wallet holds {amountOf(balance, kind)}, {amountOf(lacks, kind)} short of the {amountOf(total, kind)}{' '}
          to send. Send {TOKENS[kind].name} to the brand wallet, {view?.wallet?.address}, then check again.
        </Alert>
      ))}
      {problems.map((problem) => (
        <Alert key={problem} severity="error">
          {problem}
        </Alert>
      ))}
      {run.unread ? <Typography variant="body2">{NODE_UNREAD}</Typography> : null}
      {run.waitingFor === 'send' ? <Typography variant="body2">{WAITS_FOR_SEND}</Typography> : null}
      {maySend ? (
        <Stack direction="row" spacing={1}>
          {stops ? (
            <Button onClick={load}>Check again</Button>
          ) : (
            <Button variant="contained" disabled={check === null} onClick={onSend}>
              {sendLabel}
            </Button>
          )}
        </Stack>
      ) : null}
    </Stack>
  );
}

/**
 * The run's send, behind the password of the user who presses Send: the transfers the admin makes of `needs`, what
 * they come to, and the fee note. A wrong password empties the field for another try; the admin's other refusals,
 * too many tries among them, are said in it.
 */
function RunSendDialog({
  runId,
  needs,
  labels,
  onDone,
}: {
  runId: string;
  needs: readonly FundingRunNeedRequest[];
  labels: ReadonlyMap<string, string>;
  onDone: () => void;
}) {
  const { send } = useFundingRuns();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const transfers = fundingRunTransfers(needs);
  const total = (kind: FundingTransferKind) =>
    transfers
      .filter((transfer) => transfer.kind === kind)
      .reduce((sum, transfer) => sum + BigInt(transfer.amount), 0n)
      .toString();

  const confirm = async (password: string): Promise<'wrong-password' | void> => {
    setBusy(true);
    setError(null);
    try {
      await send(runId, password);
      onDone();
    } catch (e: unknown) {
      setError(errorMessage(e, 'The transfers could not be sent.'));
      setBusy(false);
      if (e instanceof ApiError && e.code === 'invalid_credentials') return 'wrong-password';
    }
    return undefined;
  };

  return (
    <PasswordDialog
      title={`Send ${transfers.length} transfer${transfers.length === 1 ? '' : 's'} from the brand wallet?`}
      confirmText="Send"
      busy={busy}
      error={error}
      onConfirm={confirm}
      onCancel={onDone}
    >
      <Table size="small" aria-label="Transfers to send">
        <TableBody>
          {transfers.map((transfer) => (
            <TableRow key={`${transfer.nodeId}:${transfer.kind}`}>
              <TableCell>{labels.get(transfer.nodeId) ?? transfer.nodeId}</TableCell>
              <TableCell align="right">{amountOf(transfer.amount, transfer.kind)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <Typography variant="body2">
        In all: {amountOf(total('xdai'), 'xdai')} and {amountOf(total('xbzz'), 'xbzz')}.
      </Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>
        {FEE_NOTE}
      </Typography>
    </PasswordDialog>
  );
}

/**
 * The funding wizard of one run: What's needed, Send, Arrival, Run and Done, drawn from the run as the provider reads
 * it. It holds no step of its own: every step it takes goes to the admin through the runs' context, and the run it is
 * given next says where it stands. `docs/architecture/funding-runs.md`, "The wizard".
 *
 * - What's needed lists what each node is sent and whether the brand wallet holds it. Send asks for the password of the
 *   user who presses it. While another send holds the brand wallet, or a node could not be read, it says so.
 * - Send follows the run's latest send, and Arrival the nodes until they hold their targets; once that is slow, Send
 *   what is still missing sends the difference.
 * - Run draws the operation's confirm step at the price read afresh, then its progress (`RunOperation`). A node short
 *   again there fixes the run's needs afresh, and the run is back at What's needed. An operation the brand wallet pays
 *   for by contract, a top-up of an added batch or a deposit into an added chequebook or a gateway's, asks for the
 *   password of the user who presses Run first.
 * - Done shows the results, and whether the run is done or failed.
 *
 * While the run works on its own, the step under way is a spinner and a line says what is happening. Cancel run, End
 * run and Dismiss are offered as the run's actions offer them; Cancel run and End run ask first. The wizard closes at any moment with the X or Esc, which
 * stops nothing, and the arrow at its top left closes it and opens the list of the runs.
 */
export function FundingRunWizard({ run, onClose }: FundingRunWizardProps): ReactNode {
  const { fixNeeds, ask, act, openList } = useFundingRuns();
  const [sending, setSending] = useState<readonly FundingRunNeedRequest[] | null>(null);
  const [acting, setActing] = useState<FundingRunActionRequest['action'] | null>(null);
  const [asking, setAsking] = useState<FundingRunActionRequest['action'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The operation waiting for the password, with how its caller learns the outcome.
  const [locked, setLocked] = useState<LockedOperation | null>(null);

  const labels = useMemo(() => new Map(run.needs.map((need) => [need.nodeId, need.nodeLabel])), [run.needs]);
  const needs = useMemo<FundingRunNeedRequest[]>(
    () => run.needs.map(({ nodeId, fundPlur, noGas }) => ({ nodeId, fundPlur, noGas })),
    [run.needs],
  );
  const step = activeStep(run.step);
  const busy = working(run.step);
  const nothingToFund = run.needs.length === 0 && run.sends.length === 0;
  const latestSend = run.sends.at(-1) ?? null;
  const showsSend =
    latestSend !== null &&
    (run.step === 'sending' || run.step === 'arriving' || (run.step === 'done' && run.operation === null));
  const showsOperation =
    run.step === 'confirm' || run.step === 'running' || (run.step === 'done' && run.operation !== null);

  const runId = run.id;
  const onShort = useCallback(
    (short: readonly FundingRunNeedRequest[]) => {
      setError(null);
      fixNeeds(runId, short).catch((e: unknown) => setError(errorMessage(e, 'The needs could not be fixed afresh.')));
    },
    [fixNeeds, runId],
  );
  const askFor = useCallback(
    (operation: FundingRunOperationRequest): Promise<void> =>
      operationNeedsPassword(operation)
        ? new Promise((resolve, reject) => setLocked({ operation, resolve, reject }))
        : ask(runId, operation),
    [ask, runId],
  );

  const take = async (action: FundingRunActionRequest['action']) => {
    setActing(action);
    setError(null);
    try {
      await act(runId, action);
      if (LEAVES_THE_LIST.has(action)) onClose();
    } catch (e: unknown) {
      setError(errorMessage(e, 'The run could not be changed.'));
    } finally {
      setActing(null);
      setAsking(null);
    }
  };
  const question = asking === null ? undefined : ASKS_FIRST[asking];
  const actions = run.actions.filter(
    (action): action is FundingRunActionRequest['action'] =>
      action === 'cancel' || action === 'end' || action === 'dismiss',
  );

  return (
    <ModalDialog open onClose={onClose} maxWidth="md" fullWidth aria-labelledby="funding-run-wizard-title">
      {/* Mirrors the X at the top right; the title starts after it. */}
      <Tooltip title="Back to the funding runs">
        <IconButton
          aria-label="back to the funding runs"
          onClick={() => {
            onClose();
            openList();
          }}
          sx={{ position: 'absolute', top: 12, left: 12 }}
        >
          <ArrowBackIcon />
        </IconButton>
      </Tooltip>
      <DialogTitle id="funding-run-wizard-title" sx={{ pl: 8 }}>
        {runWizardTitle(run)}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {startedLine(run)}
          </Typography>
          <Stepper activeStep={step} alternativeLabel>
            {RUN_STEPS.map((label, index) => (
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

          {run.readError !== null ? <Alert severity="warning">{run.readError}</Alert> : null}

          {run.step === 'needs' ? (
            <SendStep run={run} needs={needs} labels={labels} sendLabel="Send" onSend={() => setSending(needs)} />
          ) : null}

          {run.step === 'sending' ? <Typography variant="body2">{RUN_SENDING}</Typography> : null}
          {showsSend ? (
            <TransferProgress
              key={latestSend.bulkId}
              bulkId={latestSend.bulkId}
              initial={latestSend.items}
              labels={labels}
              onSettled={() => undefined}
            />
          ) : null}

          {run.step === 'arriving' ? (
            <Stack spacing={1}>
              <Typography variant="body2">{arrivingLine(run.title)}</Typography>
              {run.slow ? <Alert severity="warning">{SLOW_ARRIVAL}</Alert> : null}
              {run.slow && run.missing.length > 0 ? (
                <SendStep
                  run={run}
                  needs={run.missing}
                  labels={labels}
                  sendLabel="Send what is still missing"
                  onSend={() => setSending(run.missing)}
                />
              ) : null}
            </Stack>
          ) : null}

          {run.step === 'confirm' ? (
            <Typography variant="body2">
              {nothingToFund ? RUN_FRESH : `The nodes hold what “${run.title}” needs. ${RUN_FRESH}`}
            </Typography>
          ) : null}
          {run.step === 'running' ? <Typography variant="body2">{underWayLine(run.title)}</Typography> : null}
          {showsOperation ? (
            <RunOperation
              key={run.operation === null ? 'confirm' : 'record'}
              run={run}
              onShort={onShort}
              ask={askFor}
            />
          ) : null}

          {run.step === 'done' && run.state === 'done' ? <Alert severity="success">{RUN_DONE}</Alert> : null}
          {run.step === 'done' && run.state === 'failed' ? (
            <Alert severity="error">{run.failure ?? RUN_FAILED}</Alert>
          ) : null}

          {error ? <Alert severity="error">{error}</Alert> : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        {actions.map((action) => (
          <Button
            key={action}
            disabled={acting !== null}
            startIcon={acting === action ? <CircularProgress size={16} /> : null}
            onClick={() => (ASKS_FIRST[action] ? setAsking(action) : void take(action))}
          >
            {ACTION_LABELS[action]}
          </Button>
        ))}
      </DialogActions>

      {asking !== null && question ? (
        <ConfirmDialog
          open
          title={question.title}
          message={question.prompt}
          confirmText={ACTION_LABELS[asking]}
          busy={acting !== null}
          onConfirm={() => void take(asking)}
          onCancel={() => setAsking(null)}
        />
      ) : null}

      {sending ? <RunSendDialog runId={runId} needs={sending} labels={labels} onDone={() => setSending(null)} /> : null}
      {locked ? (
        <RunOperationPasswordDialog
          locked={locked}
          ask={(password) => ask(runId, { ...locked.operation, password })}
          onDone={() => setLocked(null)}
        />
      ) : null}
    </ModalDialog>
  );
}

/** Said when the password of an operation the brand wallet pays for is not given. */
export const PASSWORD_NOT_GIVEN = 'Nothing was asked for: the operation waits for your password.';

/** An operation held for the password: the request, and the outcome its caller waits on. */
interface LockedOperation {
  operation: FundingRunOperationRequest;
  resolve: () => void;
  reject: (reason: unknown) => void;
}

/**
 * The password an operation the brand wallet pays for asks for at Run, before it is asked for. A wrong password empties
 * the field for another try; any other refusal goes back to the confirm step, which says it; closing the dialog asks
 * for nothing.
 */
function RunOperationPasswordDialog({
  locked,
  ask,
  onDone,
}: {
  locked: LockedOperation;
  ask: (password: string) => Promise<void>;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async (password: string): Promise<'wrong-password' | void> => {
    setBusy(true);
    setError(null);
    try {
      await ask(password);
      locked.resolve();
      onDone();
    } catch (e: unknown) {
      setBusy(false);
      if (e instanceof ApiError && e.code === 'invalid_credentials') {
        setError(errorMessage(e, 'The password is not right.'));
        return 'wrong-password';
      }
      locked.reject(e);
      onDone();
    }
    return undefined;
  };

  return (
    <PasswordDialog
      title="The brand wallet pays for this"
      confirmText="Run"
      busy={busy}
      error={error}
      onConfirm={confirm}
      onCancel={() => {
        locked.reject(new Error(PASSWORD_NOT_GIVEN));
        onDone();
      }}
    >
      <Typography variant="body2">
        It tops up an added batch or deposits into an added or a gateway chequebook by contract, from the brand wallet.
      </Typography>
    </PasswordDialog>
  );
}
