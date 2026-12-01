/**
 * The console's modal frame: a click beside it leaves it open, while the X at its top right and Esc close it, except
 * while it holds itself open.
 */
import { DialogContent, DialogTitle } from '@mui/material';
import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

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
