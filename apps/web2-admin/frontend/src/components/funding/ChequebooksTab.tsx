import { useCallback, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { Alert, Box, Button, InputAdornment, Paper, Stack, TextField, Typography } from '@mui/material';
import { XBZZ_DECIMALS, type FundingChequebookItem, type FundingView } from '@streaming-monorepo/web2-admin-common';

import {
  AddAddedButton,
  AddedCommentDialog,
  RemoveAddedDialog,
  type AddedCommentEdit,
  type AddedRemoval,
} from './AddedItems';
import { acceptsAmountTyping, formatShort, formatUnits } from './amounts';
import { fundingOnly } from './balance';
import { followBulk, type FollowedBulk } from './BulkProgress';
import { ChequebookProgress } from './ChequebookProgress';
import { ChequebookTable } from './ChequebookTable';
import {
  chequebookGroups,
  checkChequebooks,
  depositCount,
  MINUS,
  movableChequebooks,
  NO_CHEQUEBOOKS_REPORTED,
  readTarget,
  reportsChequebooks,
  TARGET_CAPTION,
  TARGET_FLOOR_TEXT,
  withdrawalCount,
  type ChequebookCheck,
  type ChequebookSelection,
  type ChequebookTotal,
} from './chequebooks';
import { FundingFrame, useFundingView } from './FundingFrame';
import { chequebookRunStart, useFundingRunStart, useRunChanges } from './fundingRunStart';
import { SelectAllBar, withTicks } from './Ticks';

/** Said when the manager reports no stage, so there is no chequebook to list. */
export const NO_STAGES = 'The manager reports no stages yet.';

/**
 * The target, the chequebook balance wanted, in xBZZ: digits and one dot only, as the amount fields take them, with
 * the floor beside it. A target the page cannot take outlines the field in red, with why as its tooltip, and the bar
 * says it too.
 */
function TargetControls({ target, onTarget }: { target: string; onTarget: (target: string) => void }) {
  const read = readTarget(target);
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={2}>
        <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
          <TextField
            size="small"
            label="Target"
            value={target}
            onChange={(e) => {
              if (acceptsAmountTyping(e.target.value)) onTarget(e.target.value);
            }}
            error={read.kind === 'invalid'}
            title={read.kind === 'invalid' ? read.problem : undefined}
            slotProps={{
              htmlInput: { inputMode: 'decimal' },
              input: { endAdornment: <InputAdornment position="end">xBZZ</InputAdornment> },
            }}
            sx={{
              width: 240,
              flexShrink: 0,
              '& .MuiInputBase-input': { textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
            }}
          />
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            {TARGET_FLOOR_TEXT}
          </Typography>
        </Stack>
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {TARGET_CAPTION}
        </Typography>
      </Stack>
    </Paper>
  );
}

/** What the moves of one way come to, to three decimals with its sign, and the exact amount on hover. */
function Total({ sign, total }: { sign: string; total: ChequebookTotal }) {
  return (
    <Box
      component="span"
      title={`${sign}${formatUnits(total.totalPlur, XBZZ_DECIMALS)} xBZZ`}
      sx={{ fontVariantNumeric: 'tabular-nums' }}
    >
      {`${sign}${formatShort(total.totalPlur, XBZZ_DECIMALS)} xBZZ`}
    </Box>
  );
}

/** What Apply would do, in a line: how many deposits and withdrawals, and what each way moves in all. */
function Summary({ check }: { check: ChequebookCheck }) {
  const { deposits, withdrawals } = check;
  return (
    <>
      {`To apply: ${depositCount(deposits.count)}`}
      {deposits.count > 0 ? (
        <>
          {', '}
          <Total sign="+" total={deposits} />
        </>
      ) : null}
      {`; ${withdrawalCount(withdrawals.count)}`}
      {withdrawals.count > 0 ? (
        <>
          {', '}
          <Total sign={MINUS} total={withdrawals} />
        </>
      ) : null}
      {'.'}
    </>
  );
}

/**
 * What Apply would do, why it cannot ask for it yet, and Start Wizard, which starts a funding run for the moves
 * (`onStart`). Start Wizard is on while nothing stands in the way, or only funding: a node short of xBZZ for its
 * deposit or holding no xDAI, which the run sends. Any other reason turns it off, and so does a start on its way. A
 * chequebook bulk still on its way does not: a run started meanwhile waits for its turn at Run. A refused start is said
 * under the reasons.
 */
function ChequebookBar({
  check,
  starting,
  refusal,
  onStart,
  onClearRefusal,
}: {
  check: ChequebookCheck;
  starting: boolean;
  refusal: string | null;
  onStart: () => void;
  onClearRefusal: () => void;
}) {
  // Said once each: two nodes that share a label would otherwise give the same sentence twice.
  const problems = [...new Set(check.problems)];
  const can = check.problems.length === 0 || fundingOnly(check.problems, check.ledgerOf);
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={1}>
        <Typography variant="body2">
          <Summary check={check} />
        </Typography>
        {problems.map((problem) => (
          <Typography key={problem} variant="caption" sx={{ color: 'text.secondary' }}>
            {problem}
          </Typography>
        ))}
        {refusal ? (
          <Alert severity="warning" onClose={onClearRefusal}>
            {refusal}
          </Alert>
        ) : null}
        <Stack direction="row">
          <Button variant="contained" disabled={!can || starting} onClick={onStart}>
            Start Wizard
          </Button>
        </Stack>
      </Stack>
    </Paper>
  );
}

/**
 * The Chequebooks tab: bring the chequebooks of the catalogue node and of every stage's nodes to a target, each node
 * paying from its own wallet. The catalogue node's chequebook comes first, since it pays its peers for every recording
 * copied onto an archive stamp, then each stage's chequebooks under its name. Type the
 * target, tick chequebooks, and each ticked one shows its move: a deposit of the difference from its node's wallet when
 * it is under the target, a withdrawal of the difference into its node's wallet when it is over it, and no change at
 * it. Start Wizard, under the tables, starts a funding run for the moves as ticked (`fundingRunStart.ts`), named by
 * their count, such as "Apply 2 chequebook moves", with exactly what each node short of xBZZ for its deposit, or of
 * xDAI for the gas, which its row says in red, lacks; the run's wizard opens over the page, sends it from the brand
 * wallet, and asks for the moves and follows them. A ticked chequebook that an open run holds opens that run's wizard
 * instead, and a refused start, such as all five places being in use, is said in the bar. A run that starts takes the
 * ticks, and the tab reads its view again each time a run moves on. A gateway's chequebook is shown read-only. A
 * chequebook bulk on its way, the one the view says is open, is followed above the tables, after a reload too; Start
 * Wizard stays on meanwhile, and a run started then waits for its turn at Run. Select all, above the tables, ticks
 * every chequebook that has a tick box, and Clear unticks them all; the tick box in front of a group's name ticks or
 * clears the group's.
 *
 * The target and the ticks, `selection`, are the Funding page's, so they stay while another tab is shown; a run that
 * starts takes the ticks and leaves the target. The tab reads the view again each time it is shown, and a tick left on
 * a chequebook that has lost its tick box since is neither counted nor asked for.
 */
export function ChequebooksTab({
  selection,
  onSelection,
}: {
  selection: ChequebookSelection;
  onSelection: Dispatch<SetStateAction<ChequebookSelection>>;
}) {
  const { target, ticked } = selection;
  const [followed, setFollowed] = useState<FollowedBulk<FundingChequebookItem> | null>(null);

  const onRead = useCallback(
    (next: FundingView) => setFollowed((current) => followBulk(current, next.openChequebookBulkId)),
    [],
  );
  const read = useFundingView(onRead);
  const { view, load } = read;
  // A run that moved on may have moved the chequebooks the tab lists, or funded their nodes.
  useRunChanges(load);
  const runStart = useFundingRunStart();

  const groups = useMemo(() => (view ? chequebookGroups(view) : []), [view]);
  // The added chequebook whose removal from the list is asked for.
  const [removingAdded, setRemovingAdded] = useState<AddedRemoval | null>(null);
  // The added chequebook whose comment is being set.
  const [commentingAdded, setCommentingAdded] = useState<AddedCommentEdit | null>(null);
  const movable = useMemo(() => [...new Set(groups.flatMap((group) => movableChequebooks(group)))], [groups]);
  const check = useMemo(() => (view ? checkChequebooks(view, selection) : null), [view, selection]);

  const onSettled = useCallback(() => {
    setFollowed((current) => current && { ...current, settled: true });
    load();
  }, [load]);

  const tick = useCallback(
    (nodeId: string) =>
      onSelection((current) => {
        const next = new Set(current.ticked);
        if (!next.delete(nodeId)) next.add(nodeId);
        return { ...current, ticked: next };
      }),
    [onSelection],
  );
  const setTicks = useCallback(
    (nodeIds: readonly string[], on: boolean) =>
      onSelection((current) => ({ ...current, ticked: withTicks(current.ticked, nodeIds, on) })),
    [onSelection],
  );
  const clearTicks = useCallback(() => onSelection((current) => ({ ...current, ticked: new Set() })), [onSelection]);
  const setTarget = (next: string) => onSelection((current) => ({ ...current, target: next }));

  /**
   * Starts a funding run for the moves as ticked now, or opens the run that holds a ticked chequebook. A run that
   * starts takes the ticks: it moves the chequebooks as they were ticked, whatever is ticked here after.
   */
  const startWizard = async () => {
    const request = check ? chequebookRunStart(check) : null;
    if (request === null) return;
    if ((await runStart.start(request)) === 'started') clearTicks();
  };

  return (
    <Stack spacing={3}>
      <FundingFrame read={read} readLine={(ago) => `Chequebooks as the manager read them ${ago}.`} />

      {view?.configured ? (
        <>
          {followed ? (
            <ChequebookProgress
              key={followed.bulkId}
              bulkId={followed.bulkId}
              initial={followed.items}
              onSettled={onSettled}
              onDismiss={() => setFollowed(null)}
            />
          ) : null}
          <TargetControls target={target} onTarget={setTarget} />
          {/* Said whenever no stage is reported, the catalogue node's chequebook listed above it or not. */}
          {view.stages.length === 0 ? (
            <Paper variant="outlined" sx={{ p: 6, textAlign: 'center' }}>
              <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                {NO_STAGES}
              </Typography>
            </Paper>
          ) : null}
          {groups.length > 0 && !reportsChequebooks(view) ? (
            <Alert severity="info">{NO_CHEQUEBOOKS_REPORTED}</Alert>
          ) : null}
          {groups.length > 0 ? (
            <SelectAllBar keys={movable} ticked={ticked} onTicks={setTicks} onClear={clearTicks} />
          ) : null}
          {groups.map((group) => (
            <ChequebookTable
              key={group.key}
              group={group}
              ticked={ticked}
              check={check}
              onTick={tick}
              onTicks={setTicks}
              {...(group.added
                ? {
                    footer: <AddAddedButton kind="chequebook" onAdded={load} />,
                    onRemoveAdded: (node) =>
                      setRemovingAdded({
                        kind: 'chequebook',
                        id: node.chequebook?.address ?? '',
                        label: node.label,
                      }),
                    onCommentAdded: (node) =>
                      setCommentingAdded({
                        kind: 'chequebook',
                        id: node.chequebook?.address ?? '',
                        label: node.label,
                        comment: group.comments?.get(node.nodeId) ?? null,
                      }),
                  }
                : {})}
            />
          ))}
          {check ? (
            <ChequebookBar
              check={check}
              starting={runStart.starting}
              refusal={runStart.refusal}
              onStart={() => void startWizard()}
              onClearRefusal={runStart.clearRefusal}
            />
          ) : null}
        </>
      ) : null}
      {removingAdded ? (
        <RemoveAddedDialog
          removal={removingAdded}
          onClose={() => setRemovingAdded(null)}
          onRemoved={() => {
            setRemovingAdded(null);
            load();
          }}
        />
      ) : null}
      {commentingAdded ? (
        <AddedCommentDialog
          edit={commentingAdded}
          onClose={() => setCommentingAdded(null)}
          onSaved={() => {
            setCommentingAdded(null);
            load();
          }}
        />
      ) : null}
    </Stack>
  );
}
