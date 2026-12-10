import {
  type CatalogueNodeAnswer,
  type DeploymentSettingEntry,
  type DeploymentSettingsCatalog,
  getErrorMessage,
  INGEST_READ,
  type IngestHealthReading,
  parseBeePublishers,
  PURCHASE_LIVE_READ_GAP_MS,
  purchaseReplaceProblem,
  RTMP_INGEST_MEASURED,
  RTMP_INGEST_UNATTRIBUTED,
  SRT_INGEST_MEASURED,
} from '@streaming-infra-manager/common';

import { TRANSITIONAL_STATUSES } from '../../types/index.js';
import type { Profile } from '../../types/index.js';
import type { BeeStamp } from '../BeeClient.js';
import type { AdmissionHold, AdmissionRefusal } from '../deployAttempts.js';
import {
  CatalogueNodeInputError,
  DeployAttemptRefusedError,
  ManagerSettingsChangedError,
  ProfileBusyError,
} from '../errors/index.js';
import type {
  PurchasedCatalogueBatches,
  PurchasedRungBatches,
  PurchaseFollower,
  PurchaseStageApplier,
  PurchaseStageLook,
  RoleBatchReading,
} from '../funding/purchaseFollowUpPorts.js';
import type { IngestHealthService } from '../ingestHealth/IngestHealthService.js';
import { Logger } from '../Logger.js';
import type { ProfileRepository } from '../ProfileRepository.js';
import {
  type DeploymentSettingsService,
  DeploymentSettingsBeyondError,
  EngineSettingsRefusedError,
} from '../settings/DeploymentSettingsService.js';
import type { StampService } from '../StampService.js';

import type { CatalogueDesignationService } from './CatalogueDesignationService.js';
import { holdsStart, rungBatchFinding, rungBatchGateOf, waitingBatchesMessage } from './rungBatchGate.js';
import type { StagePoolStrings } from './StagePoolStrings.js';

/**
 * The parts of the manager that put a batch bought through the funding API to use, behind the three ports of
 * `../funding/purchaseFollowUpPorts.ts`: a rung's batch set as the Buy form sets one, a stage applied as its settings
 * Apply runs, and the catalogue batch designated as a move and released. `docs/features/postage-stamps.md`, "Bought
 * from the admin", is the page.
 */

const logger = Logger.getInstance();

/** What the three ports are built from: the services the manager's console drives the same parts with. */
export interface PurchaseFollowUpPortsDeps {
  profiles: Pick<ProfileRepository, 'findByName' | 'list'>;
  stamps: Pick<StampService, 'setStamp' | 'stampHealthFor'>;
  poolStrings: Pick<StagePoolStrings, 'followersOf' | 'nodesNamedBy'>;
  /**
   * One batch as a deployment's own Bee node answers `GET /stamps/{id}` for it, through its Bee API: the reader the
   * purchase follow-up reads a bought batch with. It rejects as that read does, with the node's HTTP status where the
   * node answered.
   */
  batchOnNode: (profile: Profile, batchId: string) => Promise<BeeStamp>;
  /**
   * Why a deploy of the stage would be refused now, with what holds it, or null: the deploy's own admission question,
   * read only. It claims nothing, writes no attempt and starts no deploy.
   */
  admission: (profile: Profile) => Promise<AdmissionRefusal | null>;
  settings: Pick<DeploymentSettingsService, 'catalog' | 'apply'>;
  ingest: Pick<IngestHealthService, 'read'>;
  catalogue: Pick<CatalogueDesignationService, 'read' | 'designate' | 'release'>;
  /** Waits between the two readings of whether a broadcast is live: a timer by default, none in the unit tests. */
  pause?: (ms: number) => Promise<void>;
  /** The clock, in ms: `Date.now` by default. */
  now?: () => number;
}

/** The three ports the funding side's purchase follow-up calls. */
export interface PurchaseFollowUpPorts {
  rungs: PurchasedRungBatches;
  stages: PurchaseStageApplier;
  catalogue: PurchasedCatalogueBatches;
}

/**
 * Builds the three ports over the manager's own services. What a port rejects with reaches the web2 admin, so it is a
 * sentence of this module's own, {@link PurchaseFollowUpError}, or the catalogue designation's own refusal. Any other
 * failure, which can carry a host's address, is logged here and answered as a plain sentence.
 */
export function purchaseFollowUpPorts(deps: PurchaseFollowUpPortsDeps): PurchaseFollowUpPorts {
  const rungs = new RungBatches(deps);
  const stages = new StageApplier(deps);
  const catalogue = new CatalogueBatches(deps);
  return {
    rungs: {
      current: (profileName) =>
        guarded(`reading the batch of ${profileName}`, 'The batch set on the deployment could not be read.', () =>
          rungs.current(profileName),
        ),
      set: (input) =>
        guarded(
          `setting batch ${shortBatch(input.batchId)} on ${input.profileName}`,
          'The bought batch could not be set on its deployment.',
          () => rungs.set(input),
        ),
      followers: (profileName) =>
        guarded(
          `reading the stages that follow ${profileName}`,
          'The stages that follow the rung could not be read.',
          () => rungs.followers(profileName),
        ),
    },
    stages: {
      look: (input) =>
        guarded(`looking at stage ${input.stageId}`, 'The stage could not be read.', () => stages.look(input)),
      othersReady: (input) =>
        guarded(`reading the rungs of stage ${input.stageId}`, 'The stage could not be read.', () =>
          stages.othersReady(input),
        ),
    },
    catalogue: {
      current: (profileName) =>
        guarded(`reading the catalogue batch of ${profileName}`, 'The catalogue batch could not be read.', () =>
          catalogue.current(profileName),
        ),
      designate: (input) =>
        guarded(
          `designating batch ${shortBatch(input.batchId)} as the catalogue batch`,
          'The bought batch could not be designated as the catalogue batch.',
          () => catalogue.designate(input),
        ),
      release: (input) =>
        guarded(
          `releasing batch ${shortBatch(input.previousBatchId)}`,
          'The previous catalogue batch could not be released.',
          () => catalogue.release(input),
        ),
    },
  };
}

/** A sentence a port rejects with, which names no host and no address, and reaches the web2 admin as it is. */
export class PurchaseFollowUpError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PurchaseFollowUpError';
  }
}

/**
 * Whether a text names a host or an address: an IPv4 or IPv6 address, a URL, a `user@host`, a `host:port`, or a
 * dotted name ending in a label of letters. A sentence that does is never passed on to the web2 admin as it is. It
 * errs towards yes, so a file name such as `srs.conf` counts as well.
 */
export function namesAnAddress(text: string): boolean {
  return ADDRESS_PATTERNS.some((pattern) => pattern.test(text));
}

const ADDRESS_PATTERNS: readonly RegExp[] = [
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/,
  /\[[0-9a-f:.]+\]/i,
  /\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,}\b/i,
  /\b[a-z][a-z0-9+.-]*:\/\//i,
  /[^\s@]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*/i,
  /\b[a-z0-9-]+:\d{2,5}\b/i,
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i,
];

/** What the admin reads where the manager's log holds the detail. */
const SEE_THE_LOG = 'The manager’s log says why.';

/** Why a stage's restart did not bring the batch, where the stage's own page says what the deploy met. */
export const UPLOADER_DID_NOT_START = 'The uploader did not start. The manager’s stage page shows why.';

/** Why a stage's restart waits: an earlier deploy attempt of its own, blocked or still open, holds it. */
export const OWN_DEPLOY_HELD =
  'An earlier deploy of this stage is held. Release it on the manager’s stage page; the restart follows on its own.';

/** Why a stage's restart waits: another stage's build holds the host's shared image tags. */
export const OTHER_DEPLOY_RUNNING =
  'A deploy of another stage is running on this host. The restart follows once it ends.';

/** What a stage's line says while a deploy of this kind holds its restart. */
function deployHeldMessage(hold: AdmissionHold): string {
  return hold === 'shared' ? OTHER_DEPLOY_RUNNING : OWN_DEPLOY_HELD;
}

/**
 * Runs one call of a port. A rejection with a sentence of this module's own, or with the catalogue designation's own
 * refusal, passes as it is; any other is logged with its detail and answered as `plain`, since its text can name a
 * host.
 */
async function guarded<T>(what: string, plain: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof PurchaseFollowUpError || err instanceof CatalogueNodeInputError) throw err;
    logger.warn(`[BatchPurchase] ${what} failed: ${getErrorMessage(err)}`);
    throw new PurchaseFollowUpError(`${plain} ${SEE_THE_LOG}`, { cause: err });
  }
}

/**
 * The keys a stage's batch reaches its uploader by: `BEE_PUBLISHERS`, the pool string of an ABR stage, and `STAMP`,
 * the batch of a stage that uploads to its own Bee node.
 */
export const PURCHASE_BATCH_KEYS: readonly string[] = ['BEE_PUBLISHERS', 'STAMP'];

/** Who the manager's own services log a purchase's change as, in place of a user. */
export function purchaseActor(requestId: string): string {
  return `the batch purchase ${requestId}`;
}

/** Who a stage's Apply started by a purchase is logged as. The look is not told which purchase asks. */
const PURCHASE_APPLY_ACTOR = 'a batch purchase';

/** How often a designation or a release that lost the revision to another writer reads it again and tries again. */
const REVISION_ATTEMPTS = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A batch id as the manager keeps one here: 64 hex digits, no `0x`, in lower case. */
function normalBatchId(batchId: string): string {
  return batchId.replace(/^0x/i, '').toLowerCase();
}

/** A batch id as a sentence names it: its first eight hex digits. */
function shortBatch(batchId: string): string {
  return `${normalBatchId(batchId).slice(0, 8)}…`;
}

/** Whether a value of one of {@link PURCHASE_BATCH_KEYS} pays with this batch: a pool string naming it, or the batch. */
function carriesBatch(value: string | null, batchId: string): boolean {
  if (value === null || value.trim() === '') return false;
  const entries = parseBeePublishers(value);
  if (entries && entries.length > 0) return entries.some((entry) => normalBatchId(entry.batchId) === batchId);
  return normalBatchId(value.trim()) === batchId;
}

/** Whether the running uploader pays with this batch: a batch key whose running value is the stored one and names it. */
function runsWithBatch(entries: readonly DeploymentSettingEntry[], batchId: string): boolean {
  return entries.some(
    (entry) =>
      PURCHASE_BATCH_KEYS.includes(entry.key) &&
      entry.running === 'same' &&
      (carriesBatch(entry.runningValue, batchId) || carriesBatch(entry.value, batchId)),
  );
}

/** Whether a stage's saved settings name this batch, so the next deploy or Apply pays with it. */
function savedWithBatch(entries: readonly DeploymentSettingEntry[], batchId: string): boolean {
  return entries.some((entry) => PURCHASE_BATCH_KEYS.includes(entry.key) && carriesBatch(entry.value, batchId));
}

/**
 * The look of a stage whose running uploader is behind on another saved setting beside the batch, naming the keys,
 * or null when the batch is the only one. An Apply would roll those out too, so an operator applies the stage.
 */
function waitingSettings(catalog: DeploymentSettingsCatalog): PurchaseStageLook | null {
  const waiting = catalog.drift.keys.filter((key) => !PURCHASE_BATCH_KEYS.includes(key));
  return waiting.length === 0 ? null : waitingOn(waiting);
}

/** The look of a stage that waits for an operator to apply these other saved settings. */
function waitingOn(keys: readonly string[]): PurchaseStageLook {
  return {
    apply: 'waiting_settings',
    message: `Other saved settings wait for an Apply beside the batch: ${keys.join(', ')}. Apply the stage in the manager.`,
  };
}

type Liveness = 'live' | 'idle' | 'unknown';

/** What one reading of the engine's ingest says of a broadcast. */
function livenessOf(reading: IngestHealthReading): Liveness {
  if (reading.state !== INGEST_READ) return 'unknown';
  if (reading.srt.state === SRT_INGEST_MEASURED && reading.srt.connections > 0) return 'live';
  if (reading.rtmp.state === RTMP_INGEST_MEASURED && reading.rtmp.connections > 0) return 'live';
  if (reading.rtmp.state === RTMP_INGEST_UNATTRIBUTED) return 'unknown';
  return 'idle';
}

/** The rung side: a batch set on a deployment's own Bee node as the Buy form sets one. */
class RungBatches implements PurchasedRungBatches {
  constructor(private readonly deps: PurchaseFollowUpPortsDeps) {}

  async current(profileName: string): Promise<RoleBatchReading> {
    const profile = await profileNamed(this.deps, profileName);
    const batchId = profile.stamp_id ? normalBatchId(profile.stamp_id) : null;
    const health = await this.deps.stamps.stampHealthFor(profile, profile.stamp_id);
    return { batchId, state: health.state };
  }

  async set(input: { profileName: string; batchId: string; requestId: string }): Promise<PurchaseFollower[]> {
    const profile = await profileNamed(this.deps, input.profileName);
    const batchId = normalBatchId(input.batchId);
    const setNow = profile.stamp_id ? normalBatchId(profile.stamp_id) : null;
    if (setNow !== batchId) {
      if (setNow !== null) {
        // Another batch than the one the purchase replaces may have been set meanwhile; one that works stays.
        const state = (await this.deps.stamps.stampHealthFor(profile, profile.stamp_id)).state;
        const problem = purchaseReplaceProblem('rung', state);
        if (problem) {
          throw new PurchaseFollowUpError(
            `The bought batch was not set on ${profile.name}, because batch ${shortBatch(setNow)} is set there now. ${problem}`,
          );
        }
      }
      // The Buy form's own set, which brings the stored pool string of every stage that follows the rung up to date.
      await this.deps.stamps.setStamp(profile.name, batchId);
      logger.info(
        `[BatchPurchase] ${purchaseActor(input.requestId)} set batch ${shortBatch(batchId)} on ${profile.name}`,
      );
    }
    return this.followersOf(profile);
  }

  async followers(profileName: string): Promise<PurchaseFollower[]> {
    return this.followersOf(await profileNamed(this.deps, profileName));
  }

  private async followersOf(profile: Profile): Promise<PurchaseFollower[]> {
    const followers = await this.deps.poolStrings.followersOf(profile.name);
    // A deployment that is no rung of a pool is a stage that uploads to its own Bee node.
    if (followers === null) return [{ stageId: profile.instance_id, name: profile.name, following: true }];
    return followers.map(({ stage, following }) => ({ stageId: stage.instance_id, name: stage.name, following }));
  }
}

/** An Apply this process started for a purchase, and how it ended when it ended without the batch. */
interface StartedApply {
  at: number;
  error: string | null;
  /** Whether the manager's log holds why it failed, so a look that finds it failed again logs nothing. */
  logged: boolean;
}

/**
 * The Applies a look started are kept by stage and batch: several rung purchases can follow one stage, and each keeps
 * its own, so one purchase's look never takes another's failed Apply for none and starts the Apply again.
 */
function startedKey(stageId: string, batchId: string): string {
  return `${stageId}:${batchId}`;
}

/**
 * The stage side: one look at one stage, which moves it one step at most. The Apply is the stage's settings Apply,
 * the one **Apply now** runs, and the look remembers in this process the Applies it started, so one that ended
 * without the batch answers `failed` until the follow-up is asked to check again. A manager that restarted has
 * forgotten them, and starts the Apply again where one is due.
 *
 * A restart a deploy refused waits for that deploy (`waiting_deploy`): each look at such a stage only asks whether a
 * deploy would be refused now, reading, and goes on as for any stage once none would.
 */
class StageApplier implements PurchaseStageApplier {
  /** By {@link startedKey}. */
  private readonly started = new Map<string, StartedApply>();
  /** The sentence of the hold each waiting restart last logged, by {@link startedKey}, so it is logged once a hold. */
  private readonly holds = new Map<string, string>();
  private readonly pause: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: PurchaseFollowUpPortsDeps) {
    this.pause = deps.pause ?? sleep;
    this.now = deps.now ?? (() => Date.now());
  }

  async look(input: {
    stageId: string;
    batchId: string;
    force: boolean;
    retryFailed: boolean;
    waitingDeploy?: boolean;
  }): Promise<PurchaseStageLook> {
    const batchId = normalBatchId(input.batchId);
    const profiles = await this.deps.profiles.list();
    const stage = profiles.find((profile) => profile.instance_id === input.stageId);
    if (!stage) {
      this.forget(input.stageId, batchId);
      return { apply: 'stopped', message: 'The stage is no longer on this manager.' };
    }
    if ((TRANSITIONAL_STATUSES as readonly string[]).includes(stage.status)) {
      return { apply: 'applying', message: null };
    }

    const catalog = await this.deps.settings.catalog(stage.name);
    if (runsWithBatch(catalog.entries, batchId)) {
      this.forget(input.stageId, batchId);
      return { apply: 'applied', message: null };
    }
    if (!catalog.running) {
      this.forget(input.stageId, batchId);
      return { apply: 'stopped', message: 'The stage does not run. Its next start pays with the new batch.' };
    }
    if (!(await this.follows(stage, batchId, profiles))) {
      return {
        apply: 'not_following',
        message: 'The stage’s pool string was not taken from this rung’s pool, so the manager leaves it as it is.',
      };
    }

    const waiting = waitingSettings(catalog);
    if (waiting) return waiting;
    if (!savedWithBatch(catalog.entries, batchId)) {
      return {
        apply: 'failed',
        message: 'The stage’s saved settings do not name the new batch, so an Apply would not bring it.',
      };
    }

    const earlier = this.started.get(startedKey(input.stageId, batchId));
    if (earlier) {
      if (!input.retryFailed) {
        // An Apply that ended without the batch, because a rung's batch is refused now, waits for that rung like a
        // stage never applied: it is applied again once every rung passes.
        if (earlier.error === null) {
          const refused = await this.refusedRungs(stage, catalog.entries, null);
          if (refused.length > 0) {
            this.started.delete(startedKey(input.stageId, batchId));
            return { apply: 'waiting_batches', message: waitingBatchesMessage(refused) };
          }
        }
        return { apply: 'failed', message: earlier.error ?? this.endedWithout(stage, earlier) };
      }
      // Asked to check again: the failure is taken up, and a wait for a broadcast before the Apply is no failure.
      this.started.delete(startedKey(input.stageId, batchId));
    }

    // A restart a deploy refused waits while a deploy would still be refused: the look only asks, reading, and
    // claims, writes and deploys nothing. Once none would, it goes on as for any stage.
    if (input.waitingDeploy) {
      const held = await this.deps.admission(stage);
      if (held) return this.waitForDeploy(stage, batchId, held);
      if (this.holds.delete(startedKey(input.stageId, batchId))) {
        logger.info(`[BatchPurchase] ${stage.name}: no deploy holds its restart now`);
      }
    }

    // The uploader starts only when every rung it pays with has a batch its start check takes: a restart before then
    // leaves it refusing to start, so the stage waits, and every look reads the rungs again.
    const refused = await this.refusedRungs(stage, catalog.entries, null);
    if (refused.length > 0) return { apply: 'waiting_batches', message: waitingBatchesMessage(refused) };

    if (!input.force) {
      const live = await this.liveness(stage);
      if (live === 'live') return { apply: 'waiting_live', message: null };
      if (live === 'unknown') {
        return {
          apply: 'waiting_unknown',
          message:
            'The manager cannot tell whether a broadcast is live on this stage, so it waits for a restart from the admin.',
        };
      }
    }

    // Read again after the live readings, or a restart's word: the Apply rolls out every setting the stage is behind
    // on, and one saved meanwhile is not the purchase's to roll out.
    const now = await this.deps.settings.catalog(stage.name);
    if (runsWithBatch(now.entries, batchId)) return { apply: 'applied', message: null };
    const waitingNow = waitingSettings(now);
    if (waitingNow) return waitingNow;
    return this.apply(stage, batchId);
  }

  /** Forgets what this process kept of a stage's restart for a batch, once that restart is over. */
  private forget(stageId: string, batchId: string): void {
    this.started.delete(startedKey(stageId, batchId));
    this.holds.delete(startedKey(stageId, batchId));
  }

  /**
   * The look of a stage whose restart a deploy holds, `waiting_deploy`, with the sentence for its kind of hold. The
   * hold's own sentence, which names the attempt, goes to the log when the stage starts to wait and again when the
   * hold changes, never on every look.
   */
  private waitForDeploy(stage: Profile, batchId: string, held: AdmissionRefusal): PurchaseStageLook {
    const key = startedKey(stage.instance_id, batchId);
    if (this.holds.get(key) !== held.reason) {
      this.holds.set(key, held.reason);
      logger.info(`[BatchPurchase] ${stage.name}: its restart waits for a deploy: ${held.reason}`);
    }
    return { apply: 'waiting_deploy', message: deployHeldMessage(held.hold) };
  }

  /**
   * Whether every rung the stage pays with, but the one on `rungProfileName`, has a batch the uploader's start check
   * takes, as {@link refusedRungs} reads them. A stage that is gone or does not run answers false.
   */
  async othersReady(input: { stageId: string; rungProfileName: string }): Promise<boolean> {
    const stage = (await this.deps.profiles.list()).find((profile) => profile.instance_id === input.stageId);
    if (!stage) return false;
    const catalog = await this.deps.settings.catalog(stage.name);
    if (!catalog.running) return false;
    return (await this.refusedRungs(stage, catalog.entries, input.rungProfileName)).length === 0;
  }

  /**
   * The rungs, by name, whose batch the stage's uploader would refuse to start with after an Apply: each batch its
   * next deploy writes, `BEE_PUBLISHERS` for a stage that pays through a pool and `STAMP` for one that uploads to its
   * own Bee node, read on its node through Bee's API and judged as the start check judges it under the stage's own
   * settings (`rungBatchGate.ts`). A rung on `except`, a deployment's name, is left out. One the check would only warn
   * about holds nothing and is logged: a node that does not answer, or one that is no deployment of this manager.
   */
  private async refusedRungs(
    stage: Profile,
    entries: readonly DeploymentSettingEntry[],
    except: string | null,
  ): Promise<string[]> {
    const gate = rungBatchGateOf(entries);
    if (gate.mode === 'warn') return [];
    const value = (key: string) => entries.find((entry) => entry.key === key)?.value?.trim() || null;
    const pool = value('BEE_PUBLISHERS');
    const stamp = value('STAMP');
    let rungs: { rung: string; batchId: string; node: Profile | null }[];
    if (pool !== null) {
      const named = await this.deps.poolStrings.nodesNamedBy(pool);
      if (!named) return [];
      rungs = named;
    } else if (stamp !== null) {
      rungs = [{ rung: stage.name, batchId: normalBatchId(stamp), node: stage }];
    } else {
      return [];
    }
    const checked = except === null ? rungs : rungs.filter((rung) => rung.node?.name !== except);
    const findings = await Promise.all(
      checked.map(async (rung) => {
        if (!rung.node)
          return { rung, finding: 'unreadable' as const, why: 'its node is no deployment of this manager' };
        try {
          const read = { stamp: await this.deps.batchOnNode(rung.node, rung.batchId) };
          return {
            rung,
            finding: rungBatchFinding(read, gate),
            why: 'its node answered without the fields the check reads',
          };
        } catch (err) {
          return { rung, finding: rungBatchFinding({ error: err }, gate), why: getErrorMessage(err) };
        }
      }),
    );
    const refused: string[] = [];
    for (const { rung, finding, why } of findings) {
      if (holdsStart(finding, gate.mode)) {
        refused.push(rung.rung);
      } else if (finding === 'unreadable') {
        logger.info(
          `[BatchPurchase] ${stage.name}: the batch of rung ${rung.rung} could not be read (${why}), which the uploader's start check only warns about under ${gate.mode}, so it holds no restart`,
        );
      }
    }
    return refused;
  }

  /**
   * Whether the stage takes the rung's batch: a stage that is the deployment the batch was set on, or one whose pool
   * string is the pool's own. One whose string was pasted, or names that rung no more, does not.
   */
  private async follows(stage: Profile, batchId: string, profiles: readonly Profile[]): Promise<boolean> {
    const rung = profiles.find((profile) => profile.stamp_id && normalBatchId(profile.stamp_id) === batchId);
    if (!rung || rung.name === stage.name) return true;
    const followers = await this.deps.poolStrings.followersOf(rung.name);
    if (followers === null) return true;
    return followers.some((follower) => follower.stage.name === stage.name && follower.following);
  }

  /** Two readings of the stage's ingest, {@link PURCHASE_LIVE_READ_GAP_MS} apart: live if either is. */
  private async liveness(stage: Profile): Promise<Liveness> {
    const first = await this.readLiveness(stage);
    if (first === 'live') return 'live';
    await this.pause(PURCHASE_LIVE_READ_GAP_MS);
    const second = await this.readLiveness(stage);
    if (second === 'live') return 'live';
    return first === 'unknown' || second === 'unknown' ? 'unknown' : 'idle';
  }

  private async readLiveness(stage: Profile): Promise<Liveness> {
    try {
      return livenessOf(await this.deps.ingest.read(stage.name));
    } catch (err) {
      logger.warn(`[BatchPurchase] ${stage.name}: its ingest could not be read: ${getErrorMessage(err)}`);
      return 'unknown';
    }
  }

  private async apply(stage: Profile, batchId: string): Promise<PurchaseStageLook> {
    const at = this.now();
    try {
      await this.deps.settings.apply(stage.name, stage.instance_id, PURCHASE_APPLY_ACTOR, {
        only: PURCHASE_BATCH_KEYS,
      });
    } catch (err) {
      // A deploy of the stage started since it was read, another purchase's Apply among them. It writes the pool's
      // current string, so the next look finds the batch there, or starts an Apply of its own then.
      // A setting saved since the look read the drift: the Apply carries the batch and nothing else, so it waits.
      if (err instanceof DeploymentSettingsBeyondError) return waitingOn(err.keys);
      if (err instanceof ProfileBusyError) {
        logger.info(`[BatchPurchase] ${stage.name}: a deploy of it is under way, so it was not applied again`);
        return { apply: 'applying', message: null };
      }
      // A deploy holds the stage, an earlier attempt of its own or another stage's build: the restart waits for it.
      // A refusal that names no hold is waited for as the stage's own, and the next look's question finds none.
      if (err instanceof DeployAttemptRefusedError) {
        this.started.delete(startedKey(stage.instance_id, batchId));
        return this.waitForDeploy(stage, batchId, { hold: err.hold ?? 'own', reason: err.reason });
      }
      // The engine settings refusal says what to fix, and is passed on unless it names an address; any other refusal
      // can carry a host's, from a deploy or an ssh failure, and goes to the log alone.
      const passed = err instanceof EngineSettingsRefusedError && !namesAnAddress(err.reason);
      const error = passed ? `The Apply did not start: ${err.reason}` : UPLOADER_DID_NOT_START;
      this.started.set(startedKey(stage.instance_id, batchId), { at, error, logged: true });
      logger.warn(`[BatchPurchase] ${stage.name}: the Apply did not start: ${getErrorMessage(err)}`);
      return { apply: 'failed', message: error };
    }
    this.started.set(startedKey(stage.instance_id, batchId), { at, error: null, logged: false });
    logger.info(`[BatchPurchase] ${stage.name}: applied for batch ${shortBatch(batchId)}`);
    return { apply: 'applying', message: null };
  }

  /**
   * Why an Apply this process started ended without the batch, in a sentence that names no host. The deploy's own
   * error since, where it left one, can name one: it goes to the manager's log, once, and the stage's page shows it.
   */
  private endedWithout(stage: Profile, started: StartedApply): string {
    const since = stage.last_error_at !== null && stage.last_error_at.getTime() >= started.at;
    if (!since || !stage.last_error) return 'The Apply ended, and the uploader does not pay with the new batch.';
    if (!started.logged) {
      logger.warn(`[BatchPurchase] ${stage.name}: the Apply failed: ${stage.last_error}`);
      started.logged = true;
    }
    return UPLOADER_DID_NOT_START;
  }
}

/** The catalogue side: the designation the Manager settings page makes, as a move, and its release. */
class CatalogueBatches implements PurchasedCatalogueBatches {
  constructor(private readonly deps: PurchaseFollowUpPortsDeps) {}

  async current(profileName: string): Promise<RoleBatchReading> {
    const designation = (await this.deps.catalogue.read()).designation;
    if (!designation || designation.profileName !== profileName) return { batchId: null, state: 'none' };
    const batchId = normalBatchId(designation.batchId);
    const profile = await this.deps.profiles.findByName(profileName);
    if (!profile) return { batchId, state: 'unknown' };
    return { batchId, state: (await this.deps.stamps.stampHealthFor(profile, batchId)).state };
  }

  async designate(input: {
    profileName: string;
    batchId: string;
    requestId: string;
  }): Promise<{ previousBatchId: string | null }> {
    const batchId = normalBatchId(input.batchId);
    for (let attempt = 1; ; attempt += 1) {
      const answer = await this.deps.catalogue.read();
      if (answer.designation?.batchId === batchId && answer.designation.profileName === input.profileName) {
        return { previousBatchId: answer.movingFrom?.batchId ?? null };
      }
      await this.refuseWorkingDesignation(answer.designation);
      const pinned = answer.pinned?.batchId ?? null;
      try {
        const saved = await this.deps.catalogue.designate(
          {
            expectedRevision: answer.revision,
            profileName: input.profileName,
            batchId,
            move: pinned !== null && pinned !== batchId,
          },
          purchaseActor(input.requestId),
        );
        return { previousBatchId: saved.movingFrom?.batchId ?? null };
      } catch (err) {
        // A refusal of the designation's own, CatalogueNodeInputError, carries its sentence as its message.
        if (err instanceof ManagerSettingsChangedError && attempt < REVISION_ATTEMPTS) continue;
        throw err;
      }
    }
  }

  /**
   * Refuses to move the catalogue off a designated batch that still works: the designation runs long after the
   * purchase was checked, an hour later or after a check days later, and a batch designated meanwhile by another hand
   * stays. One that expired, that its node holds no more, or none, is moved off.
   */
  private async refuseWorkingDesignation(designation: CatalogueNodeAnswer['designation']): Promise<void> {
    if (!designation) return;
    const holder = await this.deps.profiles.findByName(designation.profileName);
    const state = holder ? (await this.deps.stamps.stampHealthFor(holder, designation.batchId)).state : 'unknown';
    const problem = purchaseReplaceProblem('catalogue', state);
    if (problem) {
      throw new PurchaseFollowUpError(
        `The bought batch was not designated, because batch ${shortBatch(designation.batchId)} is the catalogue batch now. ${problem}`,
      );
    }
  }

  async release(input: { batchId: string; previousBatchId: string; requestId: string }): Promise<void> {
    const batchId = normalBatchId(input.batchId);
    const previousBatchId = normalBatchId(input.previousBatchId);
    for (let attempt = 1; ; attempt += 1) {
      const answer = await this.deps.catalogue.read();
      const pinned = answer.pinned?.batchId ?? null;
      if (pinned !== batchId) {
        throw new PurchaseFollowUpError(
          `The catalogue has moved on from batch ${shortBatch(batchId)} since, so batch ${shortBatch(previousBatchId)} is not released for this purchase.`,
        );
      }
      if (!answer.movingFrom) return;
      if (answer.movingFrom.batchId !== previousBatchId) {
        throw new PurchaseFollowUpError(
          `The catalogue is moving from batch ${shortBatch(answer.movingFrom.batchId)} now, not from batch ${shortBatch(previousBatchId)}, so nothing was released for this purchase.`,
        );
      }
      try {
        await this.deps.catalogue.release({ expectedRevision: answer.revision }, purchaseActor(input.requestId));
        return;
      } catch (err) {
        // A refusal of the designation's own, CatalogueNodeInputError, carries its sentence as its message.
        if (err instanceof ManagerSettingsChangedError && attempt < REVISION_ATTEMPTS) continue;
        throw err;
      }
    }
  }
}

async function profileNamed(deps: PurchaseFollowUpPortsDeps, name: string): Promise<Profile> {
  const profile = await deps.profiles.findByName(name);
  if (!profile) throw new PurchaseFollowUpError(`There is no deployment called ${name} on this manager.`);
  return profile;
}
