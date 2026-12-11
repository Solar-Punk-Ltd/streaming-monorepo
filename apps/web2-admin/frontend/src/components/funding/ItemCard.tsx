import type { ReactNode } from 'react';
import { Stack, Typography } from '@mui/material';

import { HexValue } from '../HexValue';

/**
 * The first cell of a funding row, the same for a node and an added batch or chequebook, in up to three lines: the
 * name, which never wraps and has the whole of it as its tooltip; a grey caption, left out when there is none; and
 * the hex value, short with its copy button, or a grey word in its place. `slot` follows the last line, the hex
 * value's when there is one: a node's chip, or an added item's pencil and trash. A red error line comes under them.
 */
export function ItemCard({
  name,
  title = name,
  caption = null,
  hex = null,
  noHex = null,
  slot = null,
  error = null,
}: {
  name: string;
  /** The name's tooltip, when the name shown is not the whole of it. */
  title?: string;
  caption?: string | null;
  /** The value of the third line, and what its copy button calls it. */
  hex?: { value: string; label: string } | null;
  /** What the third line says, grey, when it has no value. */
  noHex?: string | null;
  slot?: ReactNode;
  error?: string | null;
}) {
  const third =
    hex !== null ? (
      <HexValue key="hex" value={hex.value} label={hex.label} variant="caption" />
    ) : noHex !== null ? (
      <Typography key="hex" variant="caption" noWrap sx={{ color: 'text.secondary' }}>
        {noHex}
      </Typography>
    ) : null;
  const lines: ReactNode[] = [
    <Typography key="name" variant="body2" noWrap title={title} sx={{ minWidth: 0 }}>
      {name}
    </Typography>,
  ];
  if (caption) {
    lines.push(
      <Typography key="caption" variant="caption" noWrap title={caption} sx={{ minWidth: 0, color: 'text.secondary' }}>
        {caption}
      </Typography>,
    );
  }
  if (third) lines.push(third);
  const last = lines.length - 1;
  return (
    <Stack spacing={0.25} sx={{ minWidth: 0 }}>
      {lines.map((line, index) =>
        index === last && slot ? (
          <Stack key="last" direction="row" spacing={0.5} sx={{ alignItems: 'center', minWidth: 0 }}>
            {line}
            <Stack direction="row" sx={{ alignItems: 'center', flexShrink: 0 }}>
              {slot}
            </Stack>
          </Stack>
        ) : (
          line
        ),
      )}
      {error ? (
        <Typography variant="caption" sx={{ color: 'error.main' }}>
          {error}
        </Typography>
      ) : null}
    </Stack>
  );
}
