import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HexValue } from '../components/HexValue';
import { shortHex } from '../format';
import { mockFetch, renderWithProviders } from './helpers';

const ADDRESS = '0x1111111111111111111111111111111111111111';
const HASH = `0x${'ab'.repeat(32)}`;

function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

afterEach(() => {
  Reflect.deleteProperty(navigator as object, 'clipboard');
});

function render(ui: ReactNode) {
  mockFetch([]);
  return renderWithProviders(ui);
}

describe('a hex value', () => {
  it('shows the value short in the mono font on one line, with the whole of it as its tooltip', () => {
    render(<HexValue value={ADDRESS} label="Wallet address" />);

    const text = screen.getByText(shortHex(ADDRESS));
    expect(text).toHaveAttribute('title', ADDRESS);
    expect(getComputedStyle(text).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(text).fontFamily).toMatch(/mono/i);
    expect(screen.queryByText(ADDRESS)).not.toBeInTheDocument();
  });

  it('shows the value whole when asked, wrapping anywhere', () => {
    render(<HexValue value={ADDRESS} label="Wallet address" whole />);

    const text = screen.getByText(ADDRESS);
    expect(text).toHaveAttribute('title', ADDRESS);
    expect(getComputedStyle(text).overflowWrap).toBe('anywhere');
  });

  it('copies the whole value with its copy button, named by its label, and says so', async () => {
    const writeText = stubClipboard();
    render(<HexValue value={ADDRESS} label="Chequebook address" variant="caption" />);

    fireEvent.click(screen.getByRole('button', { name: 'copy chequebook address' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(ADDRESS));
    expect(await screen.findByText('Chequebook address copied to your clipboard.')).toBeInTheDocument();
  });

  it('links to href in a new tab and still copies, a transaction to the explorer', async () => {
    const writeText = stubClipboard();
    render(<HexValue value={HASH} label="Transaction hash" href={`https://explorer.example.test/tx/${HASH}`} />);

    const link = screen.getByRole('link', { name: shortHex(HASH) });
    expect(link).toHaveAttribute('href', `https://explorer.example.test/tx/${HASH}`);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('title', HASH);
    fireEvent.click(screen.getByRole('button', { name: 'copy transaction hash' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(HASH));
  });
});
