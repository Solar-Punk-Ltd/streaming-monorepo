import {
  IMPORT_ACTIVE_STATES,
  IMPORT_PART_MAX_BYTES,
  type ImportActionRequest,
  type ImportSummary,
} from '@streaming-monorepo/web2-admin-common';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { actOnImport, createUploadStream, fetchCurrentImport, fetchImportOptions, startImport } from '../../api';
import { ApiError } from '../../http';
import { RateMeter, sendFile } from './sender';
import { fileMismatch, fileOf, importNeedsDecision } from './uploadText';

/** While an import is not finished, it is read this often. */
export const IMPORT_POLL_ACTIVE_MS = 2_000;
/** Otherwise this often, so an import another user starts shows up for everyone. */
export const IMPORT_POLL_IDLE_MS = 10_000;

/**
 * The upload panel. Its start view is opened from the Streams page for a new upload stream, with `streamId` null, or
 * from an upload stream's page for that stream. Its follow view, opened from the widget or once an upload started,
 * follows the import on the server.
 */
export interface UploadPanelState {
  open: boolean;
  view: 'start' | 'follow';
  streamId: string | null;
}

/** What this tab is sending: how much of the file the server holds, and the rate over the last seconds. */
export interface Sending {
  importId: string;
  bytesReceived: number;
  bytesPerSecond: number | null;
}

/** What a new upload stream is made of: what any stream is, its date being the video's. */
export interface NewUploadStream {
  title: string;
  description: string;
  /** The video's date, ISO 8601: the catalogue's date, and the instant its first segment is dated at. */
  scheduledStartTime: string;
}

/** What the panel's form gives to start an upload. */
export interface UploadChoice {
  file: File;
  batchId: string;
  qualities: string[];
  /** Whether the import publishes the stream once it is done. */
  publishWhenDone: boolean;
}

export interface ImportContextValue {
  /** The import on the server, which every signed-in user sees, or null. */
  current: ImportSummary | null;
  /** What this tab sends now, or null while it sends nothing. */
  sending: Sending | null;
  /** Why this tab's sending stopped on its own, until it sends again. */
  sendError: string | null;
  panel: UploadPanelState;
  /** Opens the start view, for a new upload stream with null. */
  openPanel: (streamId: string | null) => void;
  /** Opens the follow view, on the import on the server. */
  followPanel: () => void;
  closePanel: () => void;
  refresh: () => Promise<void>;
  /** Creates an upload stream, starts the import into it, and sends the file. */
  startNew: (stream: NewUploadStream, choice: UploadChoice) => Promise<void>;
  /** Starts the import into an upload stream that holds no recording, and sends the file. */
  startInto: (streamId: string, choice: UploadChoice) => Promise<void>;
  pause: () => Promise<void>;
  /** Goes on: with the file this tab holds, or with `file` picked again, which must be the one the import started with. */
  resume: (file?: File) => Promise<void>;
  /** Sends another file in place of the import's, from its start. */
  replaceFile: (file: File) => Promise<void>;
  changeStamp: (batchId: string) => Promise<void>;
  cancel: () => Promise<void>;
  dismiss: () => Promise<void>;
  /** Whether this tab holds the file of the import on the server, so Resume needs no file picked. */
  holdsFile: boolean;
  /** How many upload streams this tab created, so the stream list reads itself again after each, a refused start's too. */
  streamsCreated: number;
}

const nothing = async () => undefined;

/** Outside the provider, as a page rendered on its own is, there is no import and opening the panel does nothing. */
const ImportContext = createContext<ImportContextValue>({
  current: null,
  sending: null,
  sendError: null,
  panel: { open: false, view: 'start', streamId: null },
  openPanel: () => undefined,
  followPanel: () => undefined,
  closePanel: () => undefined,
  refresh: nothing,
  startNew: nothing,
  startInto: nothing,
  pause: nothing,
  resume: nothing,
  replaceFile: nothing,
  changeStamp: nothing,
  cancel: nothing,
  dismiss: nothing,
  holdsFile: false,
  streamsCreated: 0,
});

export function useImport(): ImportContextValue {
  return useContext(ImportContext);
}

/**
 * The import on the server, read every few seconds for as long as a user is signed in, the panel's state, and the
 * file this tab sends. One import exists at a time for the whole admin, so every user's console shows the same one.
 * The reads on the timer are background reads; the parts sent are not, so a long upload keeps its sender signed in.
 *
 * The file lives in this tab only. Closed or reloaded, the tab forgets it, and the server keeps what it received:
 * the panel then comes to front for the user who started it, once, to pick the file again and go on from there. The
 * same happens when the import pauses for a decision.
 */
export function ImportProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<ImportSummary | null>(null);
  const [panel, setPanel] = useState<UploadPanelState>({ open: false, view: 'start', streamId: null });
  const [sending, setSending] = useState<Sending | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [heldFor, setHeldFor] = useState<string | null>(null);
  const [streamsCreated, setStreamsCreated] = useState(0);
  const file = useRef<{ importId: string; file: File } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const meter = useRef(new RateMeter());
  const surfaced = useRef<string | null>(null);
  // The part size the server takes, as its options last said; the contract's constant until they are read.
  const partBytes = useRef(IMPORT_PART_MAX_BYTES);

  const look = useCallback(async (background: boolean) => {
    try {
      setCurrent(await fetchCurrentImport({ background }));
    } catch {
      // The next read tries again; a session that ended is the auth provider's to handle.
    }
  }, []);
  const refresh = useCallback(() => look(false), [look]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const active = current !== null && IMPORT_ACTIVE_STATES.includes(current.state);
  useEffect(() => {
    const timer = setInterval(() => void look(true), active ? IMPORT_POLL_ACTIVE_MS : IMPORT_POLL_IDLE_MS);
    return () => clearInterval(timer);
  }, [active, look]);

  const stopSending = useCallback(() => {
    abort.current?.abort();
    abort.current = null;
    setSending(null);
  }, []);

  /** Sends `picked` from `from`, where the server's copy of the import's file ends, until the end or a stop. */
  const send = useCallback(
    async (importId: string, picked: File, from: number) => {
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      file.current = { importId, file: picked };
      setHeldFor(importId);
      setSendError(null);
      meter.current.reset();
      meter.current.add(Date.now(), from);
      setSending({ importId, bytesReceived: from, bytesPerSecond: null });

      const stop = await sendFile({
        importId,
        file: picked,
        from,
        partBytes: partBytes.current,
        signal: controller.signal,
        onProgress: (bytesReceived) => {
          meter.current.add(Date.now(), bytesReceived);
          setSending({ importId, bytesReceived, bytesPerSecond: meter.current.rate() });
        },
      });

      if (abort.current === controller) {
        abort.current = null;
        setSending(null);
      }
      // Paused, cancelled or replaced elsewhere is no error: the import read again says where it stands.
      if (stop && 'message' in stop) setSendError(stop.message);
      await refresh();
    },
    [refresh],
  );

  // The server stopped taking the file: paused or cancelled by someone, or past receiving. This tab stops sending.
  useEffect(() => {
    if (!abort.current || !sending) return;
    if (!current || current.id !== sending.importId || current.state !== 'receiving') stopSending();
  }, [current, sending, stopSending]);

  // A reload, a closed tab or a pause that needs a decision brings the panel to front for its starter, once each.
  useEffect(() => {
    if (!current || !current.startedByYou) return;
    let reason: string | null = null;
    if (current.state === 'receiving' && abort.current === null && file.current?.importId !== current.id) {
      reason = `${current.id}@file`;
    } else if (importNeedsDecision(current)) {
      reason = `${current.id}@${current.pausedAt ?? ''}`;
    }
    if (reason === null || surfaced.current === reason) return;
    surfaced.current = reason;
    setPanel({ open: true, view: 'follow', streamId: null });
  }, [current]);

  // Leaving the page stops the sending, so the browser asks first while a file is on its way.
  useEffect(() => {
    if (!sending) return;
    const ask = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [sending]);

  useEffect(() => () => abort.current?.abort(), []);

  const act = useCallback(
    async (request: ImportActionRequest): Promise<ImportSummary | null> => {
      if (!current) return null;
      try {
        const answer = await actOnImport(current.id, request);
        setCurrent(answer);
        return answer;
      } catch (error) {
        await refresh();
        throw error;
      }
    },
    [current, refresh],
  );

  const begin = useCallback(
    async (streamId: string, choice: UploadChoice) => {
      // The stream's own options, read at the start: why it takes none now, the qualities it offers, and the part
      // size its server takes. A new upload stream's form offered the ladder before the stream existed.
      const options = await fetchImportOptions(streamId);
      if (options.refusal) throw new ApiError(options.refusal.message, 'import_refused', 409);
      partBytes.current = options.partMaxBytes;
      const offered = options.qualities.map((quality) => quality.name);
      const started = await startImport(streamId, {
        file: fileOf(choice.file),
        batchId: choice.batchId,
        qualities: offered.filter((name) => choice.qualities.includes(name)),
        publishWhenDone: choice.publishWhenDone,
      });
      setCurrent(started);
      setPanel({ open: true, view: 'follow', streamId: null });
      void send(started.id, choice.file, started.bytesReceived);
    },
    [send],
  );

  const startInto = useCallback((streamId: string, choice: UploadChoice) => begin(streamId, choice), [begin]);

  const startNew = useCallback(
    async (details: NewUploadStream, choice: UploadChoice) => {
      const stream = await createUploadStream(details);
      setStreamsCreated((count) => count + 1);
      try {
        await begin(stream.id, choice);
      } catch (error) {
        // The stream stays, a draft without a recording, and its page offers the upload again.
        setPanel({ open: true, view: 'start', streamId: stream.id });
        throw error;
      }
    },
    [begin],
  );

  const pause = useCallback(async () => {
    stopSending();
    await act({ action: 'pause' });
  }, [act, stopSending]);

  const resume = useCallback(
    async (picked?: File) => {
      if (!current) return;
      // The server holds the whole file: what is left is its own work, and no file is needed.
      if (current.bytesReceived >= current.file.sizeBytes) {
        await act({ action: 'resume' });
        return;
      }
      const held = picked ?? (file.current?.importId === current.id ? file.current.file : null);
      if (!held) throw new Error('Pick the file again to go on.');
      const mismatch = fileMismatch(held, current.file);
      if (mismatch) throw new Error(mismatch);
      const answer = current.state === 'paused' ? await act({ action: 'resume' }) : current;
      if (answer && answer.state === 'receiving') void send(answer.id, held, answer.bytesReceived);
    },
    [act, current, send],
  );

  const replaceFile = useCallback(
    async (picked: File) => {
      stopSending();
      const answer = await act({ action: 'replace_file', file: fileOf(picked) });
      if (answer && answer.state === 'receiving') void send(answer.id, picked, answer.bytesReceived);
    },
    [act, send, stopSending],
  );

  const changeStamp = useCallback(
    async (batchId: string) => {
      await act({ action: 'use_stamp', batchId });
    },
    [act],
  );

  const cancel = useCallback(async () => {
    stopSending();
    await act({ action: 'cancel' });
    file.current = null;
    setHeldFor(null);
    setSendError(null);
  }, [act, stopSending]);

  const dismiss = useCallback(async () => {
    await act({ action: 'dismiss' });
  }, [act]);

  const openPanel = useCallback((streamId: string | null) => setPanel({ open: true, view: 'start', streamId }), []);
  const followPanel = useCallback(() => setPanel({ open: true, view: 'follow', streamId: null }), []);
  const closePanel = useCallback(() => setPanel((was) => ({ ...was, open: false })), []);
  const holdsFile = current !== null && heldFor === current.id;

  const value = useMemo<ImportContextValue>(
    () => ({
      current,
      sending,
      sendError,
      panel,
      openPanel,
      followPanel,
      closePanel,
      refresh,
      startNew,
      startInto,
      pause,
      resume,
      replaceFile,
      changeStamp,
      cancel,
      dismiss,
      holdsFile,
      streamsCreated,
    }),
    [
      current,
      sending,
      sendError,
      panel,
      openPanel,
      followPanel,
      closePanel,
      refresh,
      startNew,
      startInto,
      pause,
      resume,
      replaceFile,
      changeStamp,
      cancel,
      dismiss,
      holdsFile,
      streamsCreated,
    ],
  );
  return <ImportContext.Provider value={value}>{children}</ImportContext.Provider>;
}
