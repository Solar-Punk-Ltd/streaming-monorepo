import { Button, DialogActions, DialogContent, DialogContentText, DialogTitle } from '@mui/material';
import type { ReactNode } from 'react';

import { ModalDialog } from './ModalDialog';

/**
 * Asks before an action: its button does it, and the X at the top right, or Esc, leaves it undone. There is no Cancel,
 * so a question such as "Cancel the export?" shows the one button that does it.
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmText = 'Confirm',
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmText?: string;
  busy?: boolean;
  onConfirm: () => void;
  /** The X at the top right, and Esc. */
  onCancel: () => void;
}) {
  return (
    <ModalDialog open={open} onClose={onCancel} closeDisabled={busy} maxWidth="xs" fullWidth>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <DialogContentText component="div">{message}</DialogContentText>
      </DialogContent>
      <DialogActions>
        <Button onClick={onConfirm} color="error" disabled={busy}>
          {confirmText}
        </Button>
      </DialogActions>
    </ModalDialog>
  );
}
