import { useState, type FormEvent } from 'react';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import EditIcon from '@mui/icons-material/Edit';
import {
  Alert,
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  FUNDING_ADDED_COMMENT_MAX_LENGTH,
  FUNDING_ADDED_LABEL_MAX_LENGTH,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { errorMessage } from '../../errors';
import { ApiError } from '../../http';
import { ModalDialog } from '../ModalDialog';
import { PasswordDialog } from './PasswordDialog';

/**
 * Adding a batch or a chequebook by hand, which the brand wallet then tops up or deposits into by contract, taking one
 * off the list, and changing its label or its comment. Removing asks for the acting user's password; adding and a
 * change ask for none. The manager checks an added item on the chain before it lists it, and a removal or a change
 * changes nothing on the chain. `docs/architecture/funding.md`, "Added batches and chequebooks".
 */

export type AddedKind = 'batch' | 'chequebook';

/**
 * What the batch id field shows, fixed, before what is typed. A Bee node prints a batch id without it, so the field
 * takes the 64 digits as they are copied, and the id is sent with it.
 */
const BATCH_ID_PREFIX = '0x';

/**
 * What the batch id field keeps of a typed or pasted value: trimmed, and without a leading `0x`, which the field shows
 * itself.
 */
export function batchIdDigitsOf(typed: string): string {
  const trimmed = typed.trim();
  return trimmed.slice(0, BATCH_ID_PREFIX.length).toLowerCase() === BATCH_ID_PREFIX
    ? trimmed.slice(BATCH_ID_PREFIX.length)
    : trimmed;
}

/** What an id is checked as: a batch id's digits without the `0x`, an address with it. */
const ID_PATTERN: Readonly<Record<AddedKind, RegExp>> = {
  batch: /^[0-9a-fA-F]{64}$/,
  chequebook: /^0x[0-9a-fA-F]{40}$/,
};

/** The typed id as it is checked: a batch id's digits, an address trimmed. */
function typedIdOf(kind: AddedKind, typed: string): string {
  return kind === 'batch' ? batchIdDigitsOf(typed) : typed.trim();
}

/** The typed id as it is sent: a batch id with `0x` before its digits, an address as typed. */
function sentIdOf(kind: AddedKind, typed: string): string {
  return kind === 'batch' ? `${BATCH_ID_PREFIX}${batchIdDigitsOf(typed)}` : typed.trim();
}

/** Why the typed id cannot be added, or null. A batch id is read without the `0x` its field shows. */
export function addedIdProblem(kind: AddedKind, typed: string): string | null {
  const id = typedIdOf(kind, typed);
  if (id === '') return null;
  if (ID_PATTERN[kind].test(id)) return null;
  return kind === 'batch' ? 'A batch id is 64 hex digits.' : 'An address is 0x and 40 hex digits.';
}

/** Why the typed label cannot be used, or null. */
export function addedLabelProblem(typed: string): string | null {
  return typed.trim().length > FUNDING_ADDED_LABEL_MAX_LENGTH
    ? `A label is ${FUNDING_ADDED_LABEL_MAX_LENGTH} characters at most.`
    : null;
}

/** Why the typed comment cannot be used, or null. */
export function addedCommentProblem(typed: string): string | null {
  return typed.trim().length > FUNDING_ADDED_COMMENT_MAX_LENGTH
    ? `A comment is ${FUNDING_ADDED_COMMENT_MAX_LENGTH} characters at most.`
    : null;
}

/** A typed comment as it is saved: trimmed, and null for none. */
function commentOf(typed: string): string | null {
  return typed.trim() === '' ? null : typed.trim();
}

/** What the comment field says under it while the comment fits. */
const COMMENT_HELP = 'Optional. Shown in the row, under the label.';

/** What the dialog says of what it adds: the brand wallet pays, and how. */
export const ADDED_INTRO: Readonly<Record<AddedKind, string>> = {
  batch:
    'A batch no node of ours uses. The brand wallet tops it up by contract, and the manager checks it exists and has not expired first.',
  chequebook:
    'A chequebook no node of ours issues. The brand wallet deposits into it by contract, and the manager checks the chequebook factory deployed it first.',
};

/** The button under a group that opens the add dialog, and the dialog while it is open. */
export function AddAddedButton({ kind, onAdded }: { kind: AddedKind; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Stack direction="row">
        <Button size="small" startIcon={<AddIcon />} onClick={() => setOpen(true)}>
          {kind === 'batch' ? 'Add batch' : 'Add chequebook'}
        </Button>
      </Stack>
      {open ? (
        <AddAddedDialog
          kind={kind}
          onClose={() => setOpen(false)}
          onAdded={() => {
            setOpen(false);
            onAdded();
          }}
        />
      ) : null}
    </>
  );
}

function AddAddedDialog({ kind, onClose, onAdded }: { kind: AddedKind; onClose: () => void; onAdded: () => void }) {
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idProblem = addedIdProblem(kind, id);
  const labelProblem = addedLabelProblem(label);
  const commentProblem = addedCommentProblem(comment);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (typedIdOf(kind, id) === '' || label.trim() === '' || idProblem || labelProblem) {
      setError(kind === 'batch' ? 'Type the batch id and a label.' : 'Type the address and a label.');
      return;
    }
    if (commentProblem) {
      setError(commentProblem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (kind === 'batch') await api.addFundingBatch(sentIdOf(kind, id), label.trim(), commentOf(comment));
      else await api.addFundingChequebook(sentIdOf(kind, id), label.trim(), commentOf(comment));
      onAdded();
    } catch (err: unknown) {
      setError(errorMessage(err, `The ${kind} could not be added.`));
      setBusy(false);
    }
  };

  return (
    <ModalDialog open onClose={onClose} closeDisabled={busy} maxWidth="sm" fullWidth>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <DialogTitle>{kind === 'batch' ? 'Add a batch' : 'Add a chequebook'}</DialogTitle>
        <DialogContent>
          <Stack spacing={2}>
            <Typography variant="body2">{ADDED_INTRO[kind]}</Typography>
            <TextField
              label={kind === 'batch' ? 'Batch id' : 'Chequebook address'}
              value={id}
              onChange={(e) => setId(kind === 'batch' ? batchIdDigitsOf(e.target.value) : e.target.value)}
              disabled={busy}
              error={idProblem !== null}
              helperText={idProblem ?? ' '}
              autoFocus
              fullWidth
              slotProps={
                kind === 'batch'
                  ? { input: { startAdornment: <InputAdornment position="start">{BATCH_ID_PREFIX}</InputAdornment> } }
                  : undefined
              }
            />
            <TextField
              label="Label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              disabled={busy}
              error={labelProblem !== null}
              helperText={labelProblem ?? ' '}
              fullWidth
            />
            <TextField
              label="Comment"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              disabled={busy}
              error={commentProblem !== null}
              helperText={commentProblem ?? COMMENT_HELP}
              fullWidth
            />
            {error ? <Alert severity="error">{error}</Alert> : null}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button type="submit" variant="contained" disabled={busy}>
            Add
          </Button>
        </DialogActions>
      </form>
    </ModalDialog>
  );
}

/**
 * The pencil and the trash button of an added item's row, in the slot of its {@link ItemCard}: Edit opens the dialog
 * that renames it or changes its comment, and the trash button asks for its removal. Either left out, null, is not
 * shown.
 */
export function AddedActions({
  kind,
  label,
  onEdit,
  onRemove,
}: {
  kind: AddedKind;
  label: string;
  onEdit: (() => void) | null;
  onRemove: (() => void) | null;
}) {
  return (
    <>
      {onEdit ? (
        <Tooltip title="Edit">
          <IconButton size="small" aria-label={`Edit the added ${kind} ${label}`} onClick={onEdit} sx={{ p: 0.25 }}>
            <EditIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : null}
      {onRemove ? (
        <Tooltip title="Remove from the list">
          <IconButton size="small" aria-label={`Remove the added ${kind} ${label}`} onClick={onRemove} sx={{ p: 0.25 }}>
            <DeleteIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : null}
    </>
  );
}

/** An added item to rename or comment on: its label and its comment now, null when it has none. */
export interface AddedEdit {
  kind: AddedKind;
  id: string;
  label: string;
  comment: string | null;
}

/**
 * Changes the label of an added item, sets, changes or clears its comment, an empty field clearing it, or both. Save
 * sends only what changed, and does nothing when nothing did. It asks for no password: nothing changes on the chain,
 * and nothing is paid. Open for as long as it is mounted; its X is the only way out.
 */
export function AddedEditDialog({
  edit,
  onClose,
  onSaved,
}: {
  edit: AddedEdit;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [label, setLabel] = useState(edit.label);
  const [comment, setComment] = useState(edit.comment ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labelProblem = addedLabelProblem(label);
  const commentProblem = addedCommentProblem(comment);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (label.trim() === '' || labelProblem) {
      setError(labelProblem ?? 'Type a label.');
      return;
    }
    if (commentProblem) {
      setError(commentProblem);
      return;
    }
    const change: { label?: string; comment?: string | null } = {};
    if (label.trim() !== edit.label) change.label = label.trim();
    if (commentOf(comment) !== edit.comment) change.comment = commentOf(comment);
    if (change.label === undefined && change.comment === undefined) {
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.editFundingAdded(edit.kind, edit.id, change);
      onSaved();
    } catch (err: unknown) {
      setError(errorMessage(err, `The ${edit.kind} could not be saved.`));
      setBusy(false);
    }
  };

  return (
    <ModalDialog open onClose={onClose} closeDisabled={busy} maxWidth="sm" fullWidth>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <DialogTitle>{`Edit ${edit.label}`}</DialogTitle>
        <DialogContent>
          <Stack spacing={2}>
            <TextField
              label="Label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              disabled={busy}
              error={labelProblem !== null}
              helperText={labelProblem ?? ' '}
              autoFocus
              fullWidth
            />
            <TextField
              label="Comment"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              disabled={busy}
              error={commentProblem !== null}
              helperText={commentProblem ?? COMMENT_HELP}
              fullWidth
            />
            {error ? <Alert severity="error">{error}</Alert> : null}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button type="submit" variant="contained" disabled={busy || labelProblem !== null || commentProblem !== null}>
            Save
          </Button>
        </DialogActions>
      </form>
    </ModalDialog>
  );
}

/** An added item a removal is asked for. */
export interface AddedRemoval {
  kind: AddedKind;
  id: string;
  label: string;
}

/** Asks for the password, then takes an added item off the list. Nothing changes on the chain. */
export function RemoveAddedDialog({
  removal,
  onClose,
  onRemoved,
}: {
  removal: AddedRemoval;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async (password: string): Promise<'wrong-password' | void> => {
    setBusy(true);
    setError(null);
    try {
      await api.removeFundingAdded(password, removal.kind, removal.id);
      onRemoved();
    } catch (e: unknown) {
      setError(errorMessage(e, `The ${removal.kind} could not be removed.`));
      setBusy(false);
      if (e instanceof ApiError && e.code === 'invalid_credentials') return 'wrong-password';
    }
    return undefined;
  };

  return (
    <PasswordDialog
      title={`Remove ${removal.label} from the list?`}
      confirmText="Remove"
      busy={busy}
      error={error}
      onConfirm={confirm}
      onCancel={onClose}
    >
      <Typography variant="body2">
        {`The brand wallet stops paying for this ${removal.kind}. Nothing changes on the chain, and it can be added again.`}
      </Typography>
    </PasswordDialog>
  );
}
