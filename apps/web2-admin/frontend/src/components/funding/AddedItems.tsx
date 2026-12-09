import { useState } from 'react';
import AddIcon from '@mui/icons-material/Add';
import { Button, Stack, TextField, Typography } from '@mui/material';
import { FUNDING_ADDED_LABEL_MAX_LENGTH } from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { errorMessage } from '../../errors';
import { ApiError } from '../../http';
import { PasswordDialog } from './PasswordDialog';

/**
 * Adding a batch or a chequebook by hand, which the brand wallet then tops up or deposits into by contract, and taking
 * one off the list. Both ask for the acting user's password. The manager checks an added item on the chain before it
 * lists it, and a removal changes nothing on the chain. `docs/architecture/funding.md`, "Added batches and
 * chequebooks".
 */

export type AddedKind = 'batch' | 'chequebook';

const ID_PATTERN: Readonly<Record<AddedKind, RegExp>> = {
  batch: /^0x[0-9a-fA-F]{64}$/,
  chequebook: /^0x[0-9a-fA-F]{40}$/,
};

/** Why the typed id cannot be added, or null. */
export function addedIdProblem(kind: AddedKind, typed: string): string | null {
  if (typed.trim() === '') return null;
  if (ID_PATTERN[kind].test(typed.trim())) return null;
  return kind === 'batch' ? 'A batch id is 0x and 64 hex digits.' : 'An address is 0x and 40 hex digits.';
}

/** Why the typed label cannot be used, or null. */
export function addedLabelProblem(typed: string): string | null {
  return typed.trim().length > FUNDING_ADDED_LABEL_MAX_LENGTH
    ? `A label is ${FUNDING_ADDED_LABEL_MAX_LENGTH} characters at most.`
    : null;
}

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idProblem = addedIdProblem(kind, id);
  const labelProblem = addedLabelProblem(label);

  const confirm = async (password: string): Promise<'wrong-password' | void> => {
    if (id.trim() === '' || label.trim() === '' || idProblem || labelProblem) {
      setError(kind === 'batch' ? 'Type the batch id and a label.' : 'Type the address and a label.');
      return undefined;
    }
    setBusy(true);
    setError(null);
    try {
      if (kind === 'batch') await api.addFundingBatch(password, id.trim(), label.trim());
      else await api.addFundingChequebook(password, id.trim(), label.trim());
      onAdded();
    } catch (e: unknown) {
      setError(errorMessage(e, `The ${kind} could not be added.`));
      setBusy(false);
      if (e instanceof ApiError && e.code === 'invalid_credentials') return 'wrong-password';
    }
    return undefined;
  };

  return (
    <PasswordDialog
      title={kind === 'batch' ? 'Add a batch' : 'Add a chequebook'}
      confirmText="Add"
      busy={busy}
      error={error}
      onConfirm={confirm}
      onCancel={onClose}
    >
      <Typography variant="body2">{ADDED_INTRO[kind]}</Typography>
      <TextField
        label={kind === 'batch' ? 'Batch id' : 'Chequebook address'}
        value={id}
        onChange={(e) => setId(e.target.value)}
        disabled={busy}
        error={idProblem !== null}
        helperText={idProblem ?? ' '}
        fullWidth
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
    </PasswordDialog>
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
