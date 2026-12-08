import { EXPORT_ACTIVE_STATES, exportFilePath, importHoldsPlace } from '@streaming-monorepo/web2-admin-common';
import AccountBalanceWalletIcon from '@mui/icons-material/AccountBalanceWallet';
import ArchiveIcon from '@mui/icons-material/Archive';
import CloseIcon from '@mui/icons-material/Close';
import DownloadIcon from '@mui/icons-material/Download';
import SaveAltIcon from '@mui/icons-material/SaveAlt';
import UploadIcon from '@mui/icons-material/Upload';
import { Badge, Box, IconButton, LinearProgress, Typography, useMediaQuery, type Theme } from '@mui/material';
import type { MouseEvent, ReactNode } from 'react';

import { errorMessage } from '../errors';
import { ArchiveProvider, useArchive } from './archive/ArchiveProvider';
import {
  archiveMoving,
  archiveNeedsDecision,
  archivePercent,
  archiveQualities,
  archiveWidgetLine,
} from './archive/archiveJobText';
import { ExportProvider, useExport } from './export/ExportProvider';
import { needsDecision, outdatedLine, percentRead, widgetLine } from './export/exportText';
import { FundingRunsProvider } from './funding/FundingRunsProvider';
import { fundingRunsLine, fundingRunsName, fundingRunsTone } from './funding/fundingRunText';
import { useFundingRuns } from './funding/fundingRunSeams';
import { useSnackbar } from './Snackbar';
import { ImportProvider, useImport } from './upload/ImportProvider';
import {
  importNeedsDecision,
  importWidgetLine,
  isProcessing,
  NOT_PUBLISHED,
  percentReceived,
  processingPercent,
  publishLine,
  waitingFor,
} from './upload/uploadText';

/**
 * The export, the archive, the upload and the funding runs on the server, which every page and every signed-in user
 * shares.
 */
export function JobProviders({ children }: { children: ReactNode }) {
  return (
    <ExportProvider>
      <ArchiveProvider>
        <ImportProvider>
          <FundingRunsProvider>{children}</FundingRunsProvider>
        </ImportProvider>
      </ArchiveProvider>
    </ExportProvider>
  );
}

/**
 * The jobs on the server as indicators in the header of every page, for every signed-in user: the export's, the
 * archive's and the upload's, side by side, then the funding runs'. Of the export, the archive and the upload, the one
 * that holds the place a job has comes first, so a running archive shows before a kept export file, and a running
 * export before an archive a user paused. Below `sm` each is its icon, with its close button once the job is done.
 */
export function JobIndicators() {
  const { current: archive } = useArchive();
  const { current: upload } = useImport();
  const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down('sm'), { noSsr: true });
  const exportIndicator = <ExportIndicator key="export" narrow={narrow} />;
  const archiveIndicator = <ArchiveIndicator key="archive" narrow={narrow} />;
  const uploadIndicator = <UploadIndicator key="upload" narrow={narrow} />;
  const jobs =
    upload !== null && importHoldsPlace(upload.state)
      ? [uploadIndicator, exportIndicator, archiveIndicator]
      : archive !== null && archive.holdsPlace
        ? [archiveIndicator, exportIndicator, uploadIndicator]
        : [exportIndicator, archiveIndicator, uploadIndicator];
  const indicators = [...jobs, <FundingIndicator key="funding" narrow={narrow} />];
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: narrow ? 0.5 : 1,
        minWidth: 0,
        flexShrink: narrow ? 0 : 1,
        ml: narrow ? 1 : 2,
        mr: narrow ? 0.5 : 2,
        // With no job on the server it takes no room in the header.
        '&:empty': { display: 'none' },
      }}
    >
      {indicators}
    </Box>
  );
}

/** The export's indicator: its stream and quality, how far it read, and once done, Save file and close. */
function ExportIndicator({ narrow }: { narrow: boolean }) {
  const { current, openPanel, act } = useExport();
  const snackbar = useSnackbar();
  if (!current) return null;
  const active = EXPORT_ACTIVE_STATES.includes(current.state);
  if (!active && current.dismissed) return null;

  return (
    <JobIndicator
      job="export"
      Icon={DownloadIcon}
      tone={needsDecision(current) ? 'warning' : active ? 'primary' : 'success'}
      name={`${current.streamTitle} · ${current.quality}`}
      line={widgetLine(current)}
      lineWarning={outdatedLine(current) !== null}
      progress={active ? percentRead(current) : undefined}
      narrow={narrow}
      onOpen={() => openPanel(null)}
      onClose={
        current.state === 'done'
          ? () => {
              act('dismiss').catch((error: unknown) => snackbar.error(errorMessage(error, 'It could not be closed.')));
            }
          : undefined
      }
      save={
        current.state === 'done' ? (
          <IconButton
            size="small"
            component="a"
            href={exportFilePath(current.id)}
            download={current.fileName ?? true}
            aria-label="Save file"
            onClick={(event: MouseEvent) => event.stopPropagation()}
          >
            <SaveAltIcon fontSize="small" />
          </IconButton>
        ) : undefined
      }
    />
  );
}

/** The archive's indicator: its stream and qualities, where it stands, and once done, close. */
function ArchiveIndicator({ narrow }: { narrow: boolean }) {
  const { current, openPanel, act } = useArchive();
  const snackbar = useSnackbar();
  if (!current) return null;
  if (current.state === 'done' && current.dismissed) return null;
  const done = current.state === 'done';

  return (
    <JobIndicator
      job="archive"
      Icon={ArchiveIcon}
      tone={archiveNeedsDecision(current) ? 'warning' : done ? 'success' : 'primary'}
      name={`${current.streamTitle} · ${archiveQualities(current)}`}
      line={archiveWidgetLine(current)}
      progress={archiveMoving(current) ? archivePercent(current) : undefined}
      narrow={narrow}
      onOpen={() => openPanel(null)}
      onClose={
        done
          ? () => {
              act({ action: 'dismiss' }).catch((error: unknown) =>
                snackbar.error(errorMessage(error, 'It could not be closed.')),
              );
            }
          : undefined
      }
    />
  );
}

/** The upload's indicator: its stream and file, how far it is, and once done, close. */
function UploadIndicator({ narrow }: { narrow: boolean }) {
  const { current, sending, followPanel, dismiss } = useImport();
  const snackbar = useSnackbar();
  if (!current) return null;
  if (current.state === 'done' && current.dismissed) return null;
  const done = current.state === 'done';
  const mine = sending !== null && sending.importId === current.id ? sending : null;
  const received = mine ? Math.max(mine.bytesReceived, current.bytesReceived) : current.bytesReceived;
  const waiting = mine ? null : waitingFor(current, Date.now());
  const line = importWidgetLine(current, received, waiting);
  const publish = publishLine(current);

  return (
    <JobIndicator
      job="upload"
      Icon={UploadIcon}
      tone={importNeedsDecision(current) ? 'warning' : done ? 'success' : 'primary'}
      name={`${current.streamTitle} · ${current.file.fileName}`}
      line={publish ? `${line} · ${publish}` : line}
      lineWarning={waiting !== null || publish === NOT_PUBLISHED}
      progress={
        current.state === 'receiving'
          ? percentReceived(current.file.sizeBytes, received)
          : isProcessing(current.state)
            ? processingPercent(current)
            : undefined
      }
      narrow={narrow}
      onOpen={followPanel}
      onClose={
        done
          ? () => {
              dismiss().catch((error: unknown) => snackbar.error(errorMessage(error, 'It could not be closed.')));
            }
          : undefined
      }
    />
  );
}

/**
 * The funding runs' indicator, while there is a run (`docs/architecture/funding-runs.md`, "The header and the list"):
 * how many runs there are, and where they stand. It is orange while a run waits for a person or has failed, green when
 * every run is done, and opens the list of the runs, where a line opens its run's wizard.
 */
function FundingIndicator({ narrow }: { narrow: boolean }) {
  const { runs, openList } = useFundingRuns();
  if (runs.length === 0) return null;

  return (
    <JobIndicator
      job="funding runs"
      Icon={AccountBalanceWalletIcon}
      tone={fundingRunsTone(runs)}
      name={fundingRunsName(runs.length)}
      line={fundingRunsLine(runs)}
      progress={undefined}
      count={runs.length}
      narrow={narrow}
      onOpen={openList}
    />
  );
}

/** Orange when the job needs a decision, green once it is done, the look's accent otherwise. */
type Tone = 'primary' | 'warning' | 'success';

interface JobIndicatorProps {
  /** The name assistive technology gives the indicator, and the job its open button names. */
  job: 'archive' | 'export' | 'upload' | 'funding runs';
  Icon: typeof ArchiveIcon;
  tone: Tone;
  /** The stream's title and the qualities, `Opening keynote · 720p`, or how many funding runs there are. */
  name: string;
  /** Where the job stands, in a few words. */
  line: string;
  /** Shows the line as a warning while the job's tone does not: a kept export file that is out of date. */
  lineWarning?: boolean;
  /** The bar while the job moves: how far, 0 to 100, null while that is unknown; undefined for no bar. */
  progress: number | null | undefined;
  /** How many there are, which the narrow icon shows in its badge in place of the dot. */
  count?: number;
  narrow: boolean;
  onOpen: () => void;
  /** Closes a finished job for this user, from a close button on either width; undefined while it is unfinished. */
  onClose?: () => void;
  /** Save file, for a finished export. Only the wide indicator shows it: on a narrow one the panel offers it. */
  save?: ReactNode;
}

/**
 * One job in the header. Clicking it opens the job's panel, and so does its icon, a button a keyboard reaches. Below
 * `sm` it is the icon, with a dot when the job needs a decision or is done, or with its count, and a label that gives
 * the stream and where it stands, and a finished job keeps its close button beside it.
 */
function JobIndicator({
  job,
  Icon,
  tone,
  name,
  line,
  lineWarning = false,
  progress,
  count,
  narrow,
  onOpen,
  onClose,
  save,
}: JobIndicatorProps) {
  const close = onClose ? (
    // Narrow, it sits close to its own icon, so it reads as that job's and not the next one's.
    <IconButton
      size="small"
      aria-label={`close the ${job}`}
      onClick={stopThen(onClose)}
      sx={narrow ? { ml: -0.5 } : undefined}
    >
      <CloseIcon fontSize="small" />
    </IconButton>
  ) : null;

  if (narrow) {
    return (
      <Box role="status" aria-label={job} sx={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
        <IconButton aria-label={`${name}: ${line}`} onClick={onOpen} sx={{ color: `${tone}.main` }}>
          {count === undefined ? (
            <Badge variant="dot" color={tone} invisible={tone === 'primary'}>
              <Icon />
            </Badge>
          ) : (
            <Badge badgeContent={count} color={tone}>
              <Icon />
            </Badge>
          )}
        </IconButton>
        {close}
      </Box>
    );
  }

  return (
    <Box
      role="status"
      aria-label={job}
      onClick={onOpen}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        flex: '0 1 300px',
        minWidth: 0,
        py: 0.5,
        pl: 0.25,
        pr: 0.75,
        border: 1,
        borderLeft: 3,
        borderColor: 'divider',
        borderLeftColor: `${tone}.main`,
        borderRadius: 1,
        cursor: 'pointer',
        '&:hover': { bgcolor: 'action.hover' },
      }}
    >
      <IconButton size="small" aria-label={`open the ${job}`} onClick={stopThen(onOpen)} sx={{ color: `${tone}.main` }}>
        <Icon fontSize="small" />
      </IconButton>
      <Box sx={{ minWidth: 0, flexGrow: 1 }}>
        <Typography variant="body2" noWrap title={name} sx={{ fontWeight: 500, lineHeight: 1.3 }}>
          {name}
        </Typography>
        <Typography
          variant="caption"
          component="div"
          noWrap
          title={line}
          sx={{ lineHeight: 1.3, color: tone === 'warning' || lineWarning ? 'warning.main' : 'text.secondary' }}
        >
          {line}
        </Typography>
        {progress === undefined ? null : (
          // The line above says how far in words, so the bar is for the eye alone.
          <LinearProgress
            aria-hidden
            variant={progress === null ? 'indeterminate' : 'determinate'}
            value={progress ?? 0}
            color={tone}
            sx={{ mt: 0.5, height: 3, borderRadius: 1 }}
          />
        )}
      </Box>
      {save}
      {close}
    </Box>
  );
}

/** A click on a button inside an indicator, which the indicator around it must not take as its own. */
function stopThen(then: () => void) {
  return (event: MouseEvent) => {
    event.stopPropagation();
    then();
  };
}
