import type { FundingRun } from '@streaming-monorepo/web2-admin-common';
import {
  Box,
  Button,
  DialogContent,
  DialogTitle,
  List,
  ListItem,
  ListItemButton,
  ListItemText,
  Stack,
  Typography,
} from '@mui/material';
import { useState } from 'react';

import { errorMessage } from '../../errors';
import { ModalDialog } from '../ModalDialog';
import { useSnackbar } from '../Snackbar';
import { fundingRunLine, fundingRunPlaces, fundingRunStarter, fundingRunTone } from './fundingRunText';
import { useFundingRuns } from './fundingRunSeams';

/** The colour of a line's words on where its run stands, by the run's tone. */
const LINE_COLOR = { warning: 'warning.main', success: 'success.main', primary: 'text.secondary' } as const;

/**
 * The list of the funding runs, which the header's indicator opens (`docs/architecture/funding-runs.md`, "The header
 * and the list"): the open runs first, oldest first, then the finished ones nobody dismissed, as the API answers them.
 * Each line shows the run's title, who started it and where it stands, and opens the run's wizard in place of the
 * list. A finished run's line has Dismiss, which takes it off the list for everyone. Dismiss all, on the line of the
 * places in use, dismisses every finished run, one after the other, so each answer is the list as it stands after the
 * one before.
 */
export function FundingRunsList() {
  const { runs, max, listOpen, closeList, openRun, act } = useFundingRuns();
  const snackbar = useSnackbar();
  const [dismissing, setDismissing] = useState<ReadonlySet<string>>(new Set());
  const finished = runs.filter((run) => run.actions.includes('dismiss'));

  const marked = (ids: readonly string[]) => setDismissing((was) => new Set([...was, ...ids]));
  const settled = (id: string) =>
    setDismissing((was) => {
      const now = new Set(was);
      now.delete(id);
      return now;
    });
  /** Dismisses one run, and says why when it could not. */
  const dismissOne = (run: FundingRun) =>
    act(run.id, 'dismiss')
      .catch((error: unknown) => snackbar.error(errorMessage(error, 'The run could not be dismissed.')))
      .finally(() => settled(run.id));

  const dismiss = (run: FundingRun) => {
    marked([run.id]);
    void dismissOne(run);
  };
  const dismissAll = async () => {
    const these = finished.filter((run) => !dismissing.has(run.id));
    marked(these.map((run) => run.id));
    for (const run of these) await dismissOne(run);
  };

  return (
    <ModalDialog open={listOpen} onClose={closeList} maxWidth="sm" fullWidth aria-labelledby="funding-runs-title">
      <DialogTitle id="funding-runs-title">Funding runs</DialogTitle>
      <DialogContent>
        {/* The same gap on each side as a line's: its words start 16 px in, and its Dismiss ends 16 px in. */}
        <Stack direction="row" spacing={2} sx={{ alignItems: 'center', justifyContent: 'space-between', px: 2 }}>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            {fundingRunPlaces(runs, max)}. A finished run holds none.
          </Typography>
          {finished.length > 0 ? (
            <Button
              size="small"
              disabled={finished.every((run) => dismissing.has(run.id))}
              onClick={() => void dismissAll()}
              sx={{ flexShrink: 0 }}
            >
              Dismiss all
            </Button>
          ) : null}
        </Stack>
        {runs.length === 0 ? (
          <Typography sx={{ mt: 2 }}>No funding runs.</Typography>
        ) : (
          <List aria-label="funding runs">
            {runs.map((run) => (
              <ListItem
                key={run.id}
                disablePadding
                secondaryAction={
                  run.actions.includes('dismiss') ? (
                    <Button size="small" disabled={dismissing.has(run.id)} onClick={() => dismiss(run)}>
                      Dismiss
                    </Button>
                  ) : undefined
                }
              >
                <ListItemButton onClick={() => openRun(run.id)}>
                  <ListItemText
                    primary={run.title}
                    secondary={
                      <>
                        <Box component="span" sx={{ display: 'block' }}>
                          {fundingRunStarter(run)}
                        </Box>
                        <Box component="span" sx={{ display: 'block', color: LINE_COLOR[fundingRunTone(run)] }}>
                          {fundingRunLine(run)}
                        </Box>
                      </>
                    }
                  />
                </ListItemButton>
              </ListItem>
            ))}
          </List>
        )}
      </DialogContent>
    </ModalDialog>
  );
}
