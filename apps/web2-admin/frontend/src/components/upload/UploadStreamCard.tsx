import { takesImport, type Stream } from '@streaming-monorepo/web2-admin-common';
import UploadIcon from '@mui/icons-material/Upload';
import { Alert, Box, Button, LinearProgress, Paper, Stack, Typography } from '@mui/material';
import { useEffect, useRef } from 'react';

import { useImport } from './ImportProvider';
import { importNeedsDecision, importStatusLine, isProcessing, percentReceived, processingPercent } from './uploadText';

/** What the card says of an upload stream that holds no video yet. */
export const UPLOAD_STREAM_EMPTY =
  'This stream holds no video yet. Upload a file: the admin writes it to Swarm onto an archive stamp, and the stream is published once it holds its recording.';

/**
 * An upload stream's page shows this where a broadcast stream shows its encoder details: an upload stream has no
 * stage, no key and no encoder. While it holds no video it offers Upload; while its import runs it says where that
 * stands. Once the import is done, the page reads the stream again, which then holds its recording.
 */
export function UploadStreamCard({ stream, onFinished }: { stream: Stream; onFinished: () => void }) {
  const { current, openPanel, followPanel } = useImport();
  const ours = current !== null && current.streamId === stream.id ? current : null;
  const wasRunning = useRef(false);

  // The import of this stream finishing gives it its recording, which the page shows once it reads the stream again.
  useEffect(() => {
    if (ours && ours.state !== 'done') wasRunning.current = true;
    else if (ours?.state === 'done' && wasRunning.current) {
      wasRunning.current = false;
      onFinished();
    }
  }, [ours, onFinished]);

  if (ours && ours.state !== 'done') {
    const progress =
      ours.state === 'receiving'
        ? percentReceived(ours.file.sizeBytes, ours.bytesReceived)
        : isProcessing(ours.state)
          ? processingPercent(ours)
          : undefined;
    return (
      <Paper variant="outlined" sx={{ p: 3 }} role="region" aria-label="upload">
        <Stack spacing={1.5}>
          <Typography variant="h6" component="h2">
            Upload
          </Typography>
          {ours.state === 'paused' ? (
            <Alert severity={importNeedsDecision(ours) ? 'warning' : 'info'}>{importStatusLine(ours)}</Alert>
          ) : (
            <Typography variant="body2">{importStatusLine(ours)}</Typography>
          )}
          {progress === undefined ? null : (
            <LinearProgress
              aria-hidden
              variant={progress === null ? 'indeterminate' : 'determinate'}
              value={progress ?? 0}
            />
          )}
          <Box>
            <Button variant="outlined" onClick={followPanel}>
              Open the upload
            </Button>
          </Box>
        </Stack>
      </Paper>
    );
  }

  if (!takesImport(stream)) return null;

  return (
    <Paper variant="outlined" sx={{ p: 3 }} role="region" aria-label="upload">
      <Stack spacing={1.5}>
        <Typography variant="h6" component="h2">
          Upload a video
        </Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          {UPLOAD_STREAM_EMPTY}
        </Typography>
        <Box>
          <Button variant="contained" startIcon={<UploadIcon />} onClick={() => openPanel(stream.id)}>
            Upload
          </Button>
        </Box>
      </Stack>
    </Paper>
  );
}
