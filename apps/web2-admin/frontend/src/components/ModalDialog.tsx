import CloseIcon from '@mui/icons-material/Close';
import { Dialog, IconButton, type DialogProps } from '@mui/material';

/**
 * A modal that a click beside it leaves open, so a step under way is not lost to a stray click. The X at its top right
 * closes it, and so does Esc, except while `closeDisabled` holds it open: then the X is off and Esc does nothing. The
 * X is a modal's one way out: none has a Close or a Cancel button of its own, but for the Download panel of a finished
 * export, whose Close sits after Save file. It takes MUI's Dialog's props, with
 * `onClose` called without arguments.
 */
export function ModalDialog({
  onClose,
  closeDisabled = false,
  children,
  ...props
}: Omit<DialogProps, 'onClose' | 'sx'> & { onClose: () => void; closeDisabled?: boolean }) {
  return (
    <Dialog
      {...props}
      onClose={(_event, reason) => {
        if (reason !== 'backdropClick' && !closeDisabled) onClose();
      }}
      // The title stops short of the X, and a bar of buttons left with none takes no room.
      sx={{ '& .MuiDialogTitle-root': { pr: 8 }, '& .MuiDialogActions-root:empty': { display: 'none' } }}
    >
      <IconButton
        aria-label="close the dialog"
        onClick={onClose}
        disabled={closeDisabled}
        sx={{ position: 'absolute', top: 12, right: 12 }}
      >
        <CloseIcon />
      </IconButton>
      {children}
    </Dialog>
  );
}
