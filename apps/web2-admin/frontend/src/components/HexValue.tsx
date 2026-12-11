import { Box, Link, Typography } from '@mui/material';

import { shortHex } from '../format';
import { monoFont } from '../theme/createAdminTheme';
import { CopyButton } from './CopyButton';

/**
 * A hex value shown on its own, an address, a batch id, a hash or a reference, and every id read character by
 * character: in the mono font, short by default or whole when asked, with the whole of it as its tooltip and the copy
 * button after it, named by `label` ("Wallet address", "Batch id", "Transaction hash"). With `href` the value is a
 * link, a transaction to the explorer, and still copies. Short, it keeps to one line; whole, it wraps anywhere.
 *
 * A value inside a sentence or a dialog's prose stays plain text: this is for a value that stands in a cell, a line
 * or a field of its own.
 */
export function HexValue({
  value,
  label,
  whole = false,
  href,
  variant = 'body2',
  color,
}: {
  value: string;
  /** What the value is, as the copy button and its message name it. */
  label: string;
  /** Show the value whole, wrapping where it must, in place of its short form. */
  whole?: boolean;
  /** Where the value links to, opened in a new tab. */
  href?: string;
  variant?: 'body2' | 'caption';
  /** The text's colour, `text.secondary` for a value under a name. */
  color?: string;
}) {
  const shown = whole ? value : shortHex(value);
  const wrap = whole
    ? { overflowWrap: 'anywhere' as const, wordBreak: 'break-all' as const }
    : { whiteSpace: 'nowrap' };
  const text = { fontFamily: monoFont, ...wrap, ...(color ? { color } : {}) };
  return (
    <Box
      component="span"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.25,
        maxWidth: '100%',
        minWidth: 0,
        verticalAlign: 'middle',
        ...(whole ? {} : { whiteSpace: 'nowrap' }),
      }}
    >
      {href ? (
        <Link href={href} target="_blank" rel="noopener noreferrer" variant={variant} title={value} sx={text}>
          {shown}
        </Link>
      ) : (
        <Typography component="span" variant={variant} title={value} sx={text}>
          {shown}
        </Typography>
      )}
      <CopyButton value={value} label={label} dense={variant === 'caption'} />
    </Box>
  );
}
