/**
 * Two deploys cannot create containers in one project at once, and two
 * shared-tag builds cannot run on one daemon at once.
 *
 * Unit test, no database and no Docker. `pnpm test` in manager/.
 *
 * The stack names its built images by service alone, so a container could
 * be created from the other project's image while both built. Every deploy
 * attempt now holds its project until it resolves by evidence, and an
 * attempt on a version with shared tags holds the daemon against every
 * other such attempt. A manager that comes back finds the rows.
 */
import assert from 'node:assert/strict';
import { throwawayRoot } from '../support/throwawayRoot.js';
import { ALLOCATION_CONTRACT } from '../support/allocationContract.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { StackContract } from '@streaming-infra-manager/common';

import { DeployAttemptRefusedError } from '../../src/domain/errors/index.js';

const root = throwawayRoot('deploy-guard-');
process.env.SHLS_ROOT = root;
process.env.BEE_DATA_ROOT = join(root, 'data');
writeFileSync(join(root, '.env'), 'ENGINE=srs\n', 'utf8');

const { makeProfile } = await import('../support/profileFixtures.js');
const { orchestratorHarness, untilRunning } = await import('../support/orchestratorHarness.js');

const contract = (sharedImageTags: boolean): StackContract => ({
  ports: [...ALLOCATION_CONTRACT.ports],
  maxSlot: 999,
  requiredSecrets: [],
  engineDefaults: {},
  features: { srsApiPort: false, chequebookGate: false, sharedImageTags, playerRelease: false },
  chequebookMinBzz: null,
  engineConfig: { srs: false, ome: false },
  engineImages: { srs: null, ome: null },
  warnings: [],
  allocationProblem: null,
});

async function setup(sharedImageTags = true) {
  const harness = orchestratorHarness([
    makeProfile({ name: 'stage', stamp_id: 'a'.repeat(64) }),
    makeProfile({ name: 'other', port_slot: 2, stamp_id: 'a'.repeat(64) }),
  ]);
  await harness.versions.setContract(1, contract(sharedImageTags));
  // These tests say what the containers show. Nothing is recreated on its own.
  harness.daemon.autoRecreate = false;
  harness.daemon.set('stage', 'srs', ['c-srs-1']);
  harness.daemon.set('stage', 'stream-uploader', ['c-up-1']);
  harness.daemon.set('stage', 'bee-uploader', ['c-bee-1']);
  const row = (name: string) => harness.profiles.rows.get(name)!;
  /** What a deploy that recreated every container leaves behind. */
  const recreated = (project: string) => {
    for (const service of ['srs', 'stream-uploader', 'bee-uploader'])
      harness.daemon.set(project, service, [`${service}-new`]);
  };
  return { harness, row, recreated };
}

async function untilStatus(
  harness: Awaited<ReturnType<typeof setup>>['harness'],
  name: string,
  status: string,
): Promise<void> {
  for (let tick = 0; tick < 300; tick += 1) {
    if (harness.profiles.statusOf(name) === status) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${name} never reached ${status}`);
}

describe('a deploy attempt', () => {
  it("is opened before the script runs, with the project's containers as they were and the services it touches", async () => {
    const { harness, row } = await setup();

    await harness.orchestrator.startDeploy(row('stage'), undefined);

    const [attempt] = harness.attempts.rows;
    assert.equal(attempt?.project, 'stage');
    assert.equal(attempt?.kind, 'shared');
    assert.equal(attempt?.daemonId, 'daemon-1');
    assert.deepEqual([...(attempt?.preJobContainerIds ?? [])].sort(), ['c-bee-1', 'c-srs-1', 'c-up-1']);
    assert.deepEqual([...(attempt?.services ?? [])].sort(), ['bee-uploader', 'srs', 'stream-uploader']);
    assert.equal(harness.runner.runs.length, 1, 'the script ran once the attempt was open');
  });

  it('is fixed-image on a version whose built services name no image', async () => {
    const { harness, row } = await setup(false);

    await harness.orchestrator.startDeploy(row('stage'), undefined);

    assert.equal(harness.attempts.rows[0]?.kind, 'fixed');
  });

  it('releases when the script ends and every touched service shows a new container', async () => {
    const { harness, row, recreated } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);

    recreated('stage');
    harness.runner.finish(0);
    await untilRunning(harness.profiles, 'stage');

    assert.equal(harness.attempts.rows[0]?.state, 'released');
  });

  // Since 2026-09-11 the rule is that Compose leaves a container alone only when it has
  // nothing to do with it, which it knows only once its build is over. Before
  // this every Retry of an unchanged deployment ended blocked.
  it('releases a deploy that ended cleanly and left a touched service on the container it had', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);

    harness.daemon.set('stage', 'srs', ['srs-new']);
    harness.runner.finish(0);
    await untilRunning(harness.profiles, 'stage');

    assert.equal(harness.attempts.rows[0]?.state, 'released');
    assert.equal(harness.profiles.statusOf('stage'), 'RUNNING', 'the deployment itself came up');
  });

  it('blocks, naming the service, when a clean deploy left a touched service with no container at all', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);

    harness.daemon.set('stage', 'srs', ['srs-new']);
    harness.daemon.set('stage', 'stream-uploader', []);
    harness.runner.finish(0);
    await untilRunning(harness.profiles, 'stage');

    assert.equal(harness.attempts.rows[0]?.state, 'blocked');
    assert.match(harness.attempts.rows[0]?.reason ?? '', /stream-uploader/);
    assert.equal(harness.profiles.statusOf('stage'), 'RUNNING', 'the deployment itself came up');
  });

  it('blocks when the script fails and nothing new was created', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);

    harness.runner.finish(0, 1);
    await untilStatus(harness, 'stage', 'ERROR');

    assert.equal(harness.attempts.rows[0]?.state, 'blocked');
  });
});

describe('what an unresolved attempt refuses', () => {
  it('refuses the same project, naming the attempt, and takes no claim', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    harness.runner.finish(0, 1);
    await untilStatus(harness, 'stage', 'ERROR');
    assert.equal(harness.attempts.rows[0]?.state, 'blocked');

    await assert.rejects(
      harness.orchestrator.startDeploy(row('stage'), undefined),
      (err: unknown) =>
        err instanceof DeployAttemptRefusedError && /stage/.test(err.reason) && /job-|attempt/.test(err.reason),
    );
    assert.equal(
      harness.profiles.statusOf('stage'),
      'ERROR',
      'the refused deploy took no claim, so the row is where the failed one left it',
    );
    assert.equal(harness.attempts.rows.length, 1);
  });

  it('refuses a shared-tag deploy of another project while a shared-tag attempt runs, and admits a fixed-image one', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);

    await assert.rejects(
      harness.orchestrator.startDeploy(row('other'), undefined),
      (err: unknown) => err instanceof DeployAttemptRefusedError && /stage/.test(err.reason),
    );
    assert.equal(harness.profiles.statusOf('other'), 'RUNNING');

    await harness.versions.setContract(1, contract(false));
    await harness.orchestrator.startDeploy(row('other'), undefined);
    assert.equal(harness.attempts.rows.length, 2);
  });

  it('is admitted again once a person released the blocked attempt', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    harness.runner.finish(0, 1);
    await untilStatus(harness, 'stage', 'ERROR');

    const released = await harness.orchestrator.releaseAttempt(harness.attempts.rows[0]!.id, 'operator');
    assert.equal(released?.releasedBy, 'operator');

    await harness.orchestrator.startDeploy(row('stage'), undefined);
    assert.equal(harness.attempts.rows.length, 2);
  });

  it("says on the refusal what holds it: the project's own attempt, blocked or running, or another's shared build", async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);

    const holdOf = (name: string) =>
      harness.orchestrator.startDeploy(row(name), undefined).then(
        () => assert.fail(`${name} was admitted`),
        (err: unknown) => {
          assert.ok(err instanceof DeployAttemptRefusedError);
          return err.hold;
        },
      );
    assert.equal(await holdOf('stage'), 'own', 'still running');
    assert.equal(await holdOf('other'), 'shared');

    harness.runner.finish(0, 1);
    await untilStatus(harness, 'stage', 'ERROR');
    assert.equal(await holdOf('stage'), 'own', 'blocked');
  });

  it('answers the admission question read only: no claim, no attempt, no deploy', async () => {
    const { harness, row } = await setup();
    assert.equal(await harness.orchestrator.admissionRefusal(row('other')), null);
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    harness.runner.finish(0, 1);
    await untilStatus(harness, 'stage', 'ERROR');
    const runs = harness.runner.runs.length;
    const references = harness.ledger.references.length;

    const own = await harness.orchestrator.admissionRefusal(row('stage'));
    assert.equal(own?.hold, 'own');
    assert.match(own?.reason ?? '', /blocked deploy attempt/);
    assert.equal(
      (await harness.orchestrator.admissionRefusal(row('other')))?.hold,
      'shared',
      'a blocked shared-tag attempt still holds the daemon',
    );

    assert.equal(harness.profiles.statusOf('stage'), 'ERROR', 'nothing was claimed');
    assert.equal(harness.attempts.rows.length, 1, 'no attempt was written');
    assert.equal(harness.runner.runs.length, runs, 'no deploy ran');
    assert.equal(harness.ledger.references.length, references, 'no ledger row was written');

    await harness.orchestrator.releaseAttempt(harness.attempts.rows[0]!.id, 'operator');
    assert.equal(await harness.orchestrator.admissionRefusal(row('stage')), null, 'admitted once released');
  });

  it('ignores an attempt on another daemon', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    harness.runner.finish(0);
    await untilRunning(harness.profiles, 'stage');
    harness.daemon.id = 'daemon-2';

    await harness.orchestrator.startDeploy(row('stage'), undefined);
    assert.equal(harness.attempts.rows.length, 2);
  });
});

describe('what boot does with the attempts a gone manager left open', () => {
  it('releases one whose every touched service shows a new container, and blocks the rest', async () => {
    const { harness, row, recreated } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    await harness.orchestrator.startDeploy(row('other'), undefined).catch(() => undefined);
    // The manager died with the attempt open. The next one observes.
    recreated('stage');

    const outcome = await harness.orchestrator.reconcileAttempts();

    assert.deepEqual(outcome, { released: ['stage'], blocked: [] });
    assert.equal(harness.attempts.rows[0]?.state, 'released');
  });

  it('blocks one whose containers show nothing new, and says so', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);

    const outcome = await harness.orchestrator.reconcileAttempts();

    assert.deepEqual(outcome, { released: [], blocked: ['stage'] });
    assert.match(harness.attempts.rows[0]?.reason ?? '', /srs, stream-uploader, bee-uploader|never seen/);
  });
});

describe('what ends an attempt without its script', () => {
  it('blocks when the script never started, so nothing holds the host open for nothing', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);

    harness.runner.abort(0, 'spawn bash ENOENT');
    await untilStatus(harness, 'stage', 'ERROR');

    assert.equal(harness.attempts.rows[0]?.state, 'blocked');
    assert.match(harness.attempts.rows[0]?.reason ?? '', /never seen/);
  });

  it('requires explicit release of an unresolved attempt before its deployment can be removed', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    harness.runner.finish(0, 1);
    await untilStatus(harness, 'stage', 'ERROR');
    assert.equal(harness.attempts.rows[0]?.state, 'blocked');

    await assert.rejects(harness.orchestrator.startRemove(row('stage')), /unresolved/);
    await harness.orchestrator.releaseAttempt(
      harness.attempts.rows[0]!.id,
      'operator checked that the attempt cannot create more containers',
    );
    await harness.orchestrator.startRemove(row('stage'));
    harness.daemon.containers.delete('stage');
    harness.runner.finish(1, 0);
    for (let tick = 0; tick < 300 && harness.profiles.rows.has('stage'); tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(harness.profiles.rows.has('stage'), false, 'the deployment is gone');
    assert.equal(harness.attempts.rows[0]?.state, 'released');
    assert.match(harness.attempts.rows[0]?.releasedBy ?? '', /operator checked/);

    harness.profiles.rows.set('stage', makeProfile({ name: 'stage', stamp_id: 'a'.repeat(64) }));
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    assert.equal(harness.attempts.rows.length, 2, 'the new deployment of that name is admitted');
  });

  it('refuses, with the deployment as it was, a deploy that passed the check and lost the guard', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    harness.attempts.precheckBlind = true;

    await assert.rejects(
      harness.orchestrator.startDeploy(row('other'), undefined),
      (err: unknown) => err instanceof DeployAttemptRefusedError,
    );

    assert.equal(harness.profiles.statusOf('other'), 'RUNNING', 'a refusal changes nothing');
    assert.equal(harness.attempts.rows.length, 1);
    assert.equal(harness.runner.runs.length, 1, 'nothing was spawned for it');
  });
});

describe('what the pages are told', () => {
  it('says attempt.changed when an attempt opens and again when it is judged', async () => {
    const { harness, row, recreated } = await setup();
    const told: string[] = [];
    harness.events.subscribe((event) => told.push(event.type));

    await harness.orchestrator.startDeploy(row('stage'), undefined);
    assert.equal(told.filter((type) => type === 'attempt.changed').length, 1, 'once for the opening');

    recreated('stage');
    harness.runner.finish(0);
    await untilRunning(harness.profiles, 'stage');
    assert.equal(told.filter((type) => type === 'attempt.changed').length, 2, 'and once for the judgement');
  });

  it('says attempt.changed when a person releases one, and nothing about versions', async () => {
    const { harness, row } = await setup();
    await harness.orchestrator.startDeploy(row('stage'), undefined);
    harness.runner.finish(0, 1);
    await untilStatus(harness, 'stage', 'ERROR');
    const told: string[] = [];
    harness.events.subscribe((event) => told.push(event.type));

    await harness.orchestrator.releaseAttempt(harness.attempts.rows[0]!.id, 'operator');

    assert.deepEqual(told, ['attempt.changed']);
  });
});
