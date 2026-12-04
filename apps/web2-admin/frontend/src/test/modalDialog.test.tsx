/**
 * The console's modal frame: a click beside it leaves it open, while the X at its top right and Esc close it, except
 * while it holds itself open. The modals on it have no Cancel of their own.
 */
import { DialogContent, DialogTitle } from '@mui/material';
import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '../components/ConfirmDialog';
import { PasswordDialog } from '../components/funding/PasswordDialog';
import { ModalDialog } from '../components/ModalDialog';
import { clickBesideModal, renderWithProviders } from './helpers';

/** Opens a modal with a title and a line, holding its close or not, and answers its dialog. */
function openModal(onClose: () => void, closeDisabled = false) {
  renderWithProviders(
    <ModalDialog open onClose={onClose} closeDisabled={closeDisabled} aria-labelledby="modal-title">
      <DialogTitle id="modal-title">A modal</DialogTitle>
      <DialogContent>What it asks</DialogContent>
    </ModalDialog>,
  );
  return screen.getByRole('dialog', { name: 'A modal' });
}

/** A dialog's buttons by name, in order: the X by its label, then each button by its text. */
function buttonNames(dialog: HTMLElement): string[] {
  return within(dialog)
    .getAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? button.textContent ?? '');
}

describe('the modal frame', () => {
  it('stays open on a click beside it', () => {
    const onClose = vi.fn();
    const dialog = openModal(onClose);

    clickBesideModal();
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog).toBeInTheDocument();
  });

  it('closes on the X at its top right', () => {
    const onClose = vi.fn();
    const dialog = openModal(onClose);

    fireEvent.click(within(dialog).getByRole('button', { name: 'close the dialog' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Esc', () => {
    const onClose = vi.fn();
    const dialog = openModal(onClose);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('holds itself open while its close is held: the X is off, and Esc does nothing', () => {
    const onClose = vi.fn();
    const dialog = openModal(onClose, true);

    expect(within(dialog).getByRole('button', { name: 'close the dialog' })).toBeDisabled();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    clickBesideModal();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the title its own name, without the X', () => {
    const dialog = openModal(vi.fn());

    expect(within(dialog).getByRole('heading', { name: 'A modal' })).toBeInTheDocument();
  });
});

describe('the modals on the frame', () => {
  it('a question shows only the button that does it, and its X answers no', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    renderWithProviders(
      <ConfirmDialog
        open
        title="Cancel the export?"
        message="The export stops."
        confirmText="Cancel export"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Cancel the export?' });

    expect(buttonNames(dialog)).toEqual(['close the dialog', 'Cancel export']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'close the dialog' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('the password asks with its one button, and its X answers no', () => {
    const onCancel = vi.fn();
    renderWithProviders(
      <PasswordDialog
        title="Send from the brand wallet"
        confirmText="Send"
        busy={false}
        error={null}
        onConfirm={async () => undefined}
        onCancel={onCancel}
      >
        What it sends
      </PasswordDialog>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Send from the brand wallet' });

    expect(buttonNames(dialog)).toEqual(['close the dialog', 'Send']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'close the dialog' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
