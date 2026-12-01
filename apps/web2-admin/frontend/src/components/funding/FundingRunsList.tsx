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
 * list. A finished run's line has Dismiss, which takes it off the list for everyone.
 */
export function FundingRunsList() {
  const { runs, max, listOpen, closeList, openRun, act } = useFundingRuns();
  const snackbar = useSnackbar();
  const [dismissing, setDismissing] = useState<ReadonlySet<string>>(new Set());

  const dismiss = (run: FundingRun) => {
    setDismissing((was) => new Set(was).add(run.id));
    act(run.id, 'dismiss')
      .catch((error: unknown) => snackbar.error(errorMessage(error, 'The run could not be dismissed.')))
      .finally(() =>
        setDismissing((was) => {
          const now = new Set(was);
          now.delete(run.id);
          return now;
        }),
      );
  };

  return (
    <ModalDialog open={listOpen} onClose={closeList} maxWidth="sm" fullWidth aria-labelledby="funding-runs-title">
      <DialogTitle id="funding-runs-title">Funding runs</DialogTitle>
      <DialogContent>
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          {fundingRunPlaces(runs, max)}. A finished run holds none.
        </Typography>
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
