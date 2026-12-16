import {writeFile}                               from 'node:fs/promises';
import {commentConfig, updateCommentSection}     from '../lib/comment.mjs';
import {resolveConfig, treeList}                 from '../lib/config.mjs';
import {error, group, setOutput, summary, warn}  from '../lib/core.mjs';
import {buildDelta, isEmpty, resolveScope}       from '../lib/delta.mjs';
import {pruneDestructive, renderPruned}          from '../lib/destructive.mjs';
import {renderFlowDeletions, stageFlowDeletions} from '../lib/flows.mjs';
import {failureMessage}                          from '../lib/inputs.mjs';
import {renderDeltaSummary}                      from '../lib/manifest.mjs';
import {recordValidation}                        from '../lib/record.mjs';
import {
  renderFailed,
  renderNothing,
  renderPassed,
  renderRefusal,
  summaryFailed,
  summaryNothing,
  summaryPassed
}                                                from '../lib/report.mjs';
import {
  authenticate,
  checkOnlyCommand,
  clearActiveDeployment,
  cliFailureMessage,
  deploy,
  deployFailureDetail,
  fetchDeployReport,
  registerActiveDeployment,
  teardown
}                                                from '../lib/salesforce.mjs';
import {isSuperseded, runContext}                from '../lib/superseded.mjs';
import {resolveTestLevel}                        from '../lib/test-level.mjs';
import {installToolchain}                        from '../lib/toolchain.mjs';

/**
 * Validates the metadata a change touches against a real org: a check-only
 * deployment, which runs the Apex tests and saves nothing.
 *
 * The order of the first few steps is deliberate. The delta is built before the
 * org is touched, so a change with no metadata in it costs no login. The login
 * happens before the summary is written, because pruning the deletions needs
 * the org and the summary should describe what will actually be attempted
 * rather than what the git diff alone implied.
 *
 * A passing run can leave a record of itself — `record-validation` — that the
 * deploy action promotes with a quick deploy once the change lands, instead of
 * running the tests again. See `lib/record.mjs`.
 */

/** Set once the comment has been written, so the failure handler does not write a second one. */
let commented = false;

/** The resolved configuration, for the signal handlers and the failure handler. */
let config = null;

/** The deployment's job id, as soon as the CLI prints it — a failed run has one too. */
let jobId = null;

let shuttingDown = false;

/**
 * Cancels the org-side deployment when the runner is taken away.
 *
 * A cancelled runner simply disappears; the org keeps validating for its full
 * wait, holding the deployment lock against every run behind it. Cancelling is
 * the difference between a cancelled pull request costing nothing and costing
 * everyone else half an hour.
 *
 * @param {string} signal The signal received
 * @return {Promise<void>}
 */
async function handleSignal(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`\nReceived ${signal}. Cancelling the validation…`);
  await teardown({orgAlias: config?.orgAlias, keyPath: config?.keyPath});
  process.exit(1);
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => handleSignal(signal));
}

/**
 * Resolves the configuration, builds the delta, validates it, reports it.
 *
 * @return {Promise<void>}
 */
async function main() {
  config = await resolveConfig();
  if (config.cwd !== '.') {
    // Once, here, rather than threaded through every call: the CLI, git and
    // every file read then agree about where they are.
    process.chdir(config.cwd);
  }

  if (config.stage === 'queue') {
    console.log(`Merge queue: validating the merge group at \`${config.testLevel}\`.`);
  } else if (config.stage === 'pull-request') {
    console.log(
      `Merge queue: validating the pull request at \`${config.testLevel}\`, without a record for a quick deploy; ` +
      'the merge group gets the full run.'
    );
  }

  if (config.skipIfSuperseded && await isSuperseded(await runContext(config))) {
    await publishOutcome('skipped');
    return;
  }

  if (config.installToolchain) {
    await group('Install the Salesforce CLI', () => installToolchain({...config, needsDelta: config.delta}));
  }

  const delta = config.delta
    ? await group('Build the delta manifest', () => buildDelta(config))
    : {
      baseSha: 'the whole source directory',
      package: {isEmpty: false},
      destructive: {isEmpty: true},
      extraChanged: false
    };

  // Published before the org is touched, so a later step can upload the
  // manifests or report the scope even when the validation itself fails.
  await publishDelta(delta);

  if (config.delta && isEmpty(delta)) {
    console.log(`No deployable metadata changed; nothing to validate.`);
    await summary(summaryNothing(config, delta));
    await comment(renderNothing(config, `no metadata changes to validate under ${treeList(config, 'or')}.`));
    await publishOutcome('skipped');
    return;
  }

  await group('Authenticate to the org', () => authenticate(config));

  if (config.delta && config.pruneDestructive && !delta.destructive.isEmpty) {
    const pruned = await group(
      'Check the deletions against the org',
      () => pruneDestructive(delta.destructive, config)
    );
    delta.destructive = pruned.manifest;
    await summary(renderDeltaSummary(delta, config) + renderPruned(pruned));

    if (isEmpty(delta)) {
      console.log('Every change here is a deletion the org has already applied; nothing to validate.');
      await comment(renderNothing(
        config,
        'nothing to validate — the only changes were deletions the org had already applied.'
      ));
      // Republished: pruning changed what the deletion count means.
      await publishDelta(delta);
      await publishOutcome('skipped');
      return;
    }
  } else if (config.delta) {
    await summary(renderDeltaSummary(delta, config));
  }

  // After the pruning, so a flow the org has already lost is not looked up;
  // and before the scope is resolved, because it rewrites both manifests.
  if (config.delta && config.retireFlows && !delta.destructive.isEmpty) {
    const staged = await group('Check the deleted flows against the org', () => stageFlowDeletions(delta, config));
    await summary(renderFlowDeletions(staged));
    await publishDelta(delta);
  }

  await validate(delta);
}

/**
 * Runs the check-only deployment.
 *
 * @param {object} delta The delta description
 * @return {Promise<void>}
 */
async function validate(delta) {
  const scope = await group('Resolve the validation scope', () => resolveScope(delta, config));

  // A delta of markup alone — components, pages, email templates — is
  // validated without the Apex tests, whatever level was asked for: nothing in
  // it is reachable from one. The level that actually ran is what the record
  // carries, so a deployment that asks for more knows not to promote it.
  const testing = resolveTestLevel(delta, config);
  if (testing.skipped) {
    console.log(testing.reason);
  }
  const ran = {...config, testLevel: testing.testLevel, tests: testing.tests};

  // A dry run rather than a validation when no tests run: the CLI's `validate`
  // refuses `NoTestRun`, and the org sees the same check-only request either way.
  const command = checkOnlyCommand(ran.testLevel);
  const args = [
    ...scope.args,
    ...command.args,
    '--test-level', ran.testLevel,
    ...ran.tests.flatMap((name) => ['--tests', name])
  ];

  let result;
  try {
    result = await deploy(args, {
      verb: command.verb,
      orgAlias: config.orgAlias,
      waitMinutes: config.waitMinutes,
      intervalSeconds: config.pollInterval,
      // Recorded as soon as the CLI prints it, so the cleanup step can cancel
      // a validation this process never gets to see the end of — and so the
      // structured report can be asked for even when the run failed.
      onJobId: (id) => {
        jobId = id;
        registerActiveDeployment(id, config.orgAlias);
      }
    });
  } catch (thrown) {
    await clearActiveDeployment();
    // The transcript travels with the failure: a run the CLI refused before
    // the org was asked has no job, no report and nothing but this to say why.
    await writeJsonReport(jobId, thrown.output ?? thrown.message);
    await summary(summaryFailed(config, scope, thrown.output ?? thrown.message));
    await comment(renderFailed(config, delta));
    await publishOutcome('failed');
    throw thrown;
  }

  await clearActiveDeployment();
  await writeJsonReport(result.deployId ?? jobId);

  // Recorded before it is reported, so the summary can say where.
  const recordTag = config.recordValidation
    ? await group(
      'Record the validation for a quick deploy',
      () => recordValidation(delta, ran, result.deployId ?? jobId)
    )
    : '';
  await setOutput('validation-tag', recordTag);

  // A pull request's run under `merge-queue` is not offered for a quick deploy:
  // the queue validates what actually merges, and that is the one to promote.
  const promotable = config.stage === 'pull-request' ? undefined : result.deployId;
  await summary(summaryPassed(ran, scope, promotable, recordTag, testing.reason));
  await comment(renderPassed(config, delta, promotable));
  await publishOutcome('passed', result.deployId);
}

/**
 * Writes the org's own structured result to the file the caller asked for, and
 * publishes what it counted.
 *
 * For a caller that has to act on a failure rather than read about it: a
 * pipeline that hands the errors to whatever will fix them, a bot that
 * annotates the diff. Skipped silently when no file was asked for.
 *
 * A run the CLI refused before the org was asked anything — a file whose type
 * it could not infer — has no job and so no report to read back; its
 * transcript is the only account of what went wrong, and it becomes the
 * result's `message` rather than a line saying the deployment did not succeed.
 *
 * Never fatal. The verdict is already decided by the time this runs, and a
 * report that could not be written is a line in the log rather than a red run
 * on top of a red run.
 *
 * @param {string|undefined} deployId The deployment's job id
 * @param {string} [cliOutput] The CLI's transcript, when the run failed
 * @return {Promise<void>}
 */
async function writeJsonReport(deployId, cliOutput) {
  if (!config.jsonReport) {
    return;
  }

  const report = await fetchDeployReport(deployId, config.orgAlias);
  const detail = deployFailureDetail(report, {fallbackMessage: cliFailureMessage(cliOutput)});
  try {
    await writeFile(config.jsonReport, `${JSON.stringify(detail, null, 2)}\n`, 'utf8');
    console.log(`Wrote the deployment report to ${config.jsonReport}.`);
  } catch (thrown) {
    warn(`Could not write the deployment report to ${config.jsonReport}: ${thrown.message}`);
  }

  await setOutput('json-report-path', config.jsonReport);
  await setOutput('component-failures', detail.errors.length);
  await setOutput('test-failures', detail.tests.length);
}

/**
 * Writes this action's section of the shared comment, once.
 *
 * @param {string} markdown The section's content
 * @return {Promise<void>}
 */
async function comment(markdown) {
  await updateCommentSection(config.section, markdown, commentConfig());
  commented = true;
}

/**
 * Publishes what the delta says, which is known before the org is involved.
 *
 * @param {object} delta The delta description
 * @return {Promise<void>}
 */
async function publishDelta(delta) {
  await setOutput('components', delta?.package?.componentCount ?? 0);
  await setOutput('deletions', delta?.destructive?.componentCount ?? 0);
  await setOutput('base-sha', delta?.baseSha ?? '');
  await setOutput('manifest-path', delta?.package?.path ?? '');
  await setOutput('destructive-path', delta?.destructive?.path ?? '');
}

/**
 * Publishes the verdict.
 *
 * @param {string} outcome `passed`, `failed` or `skipped`
 * @param {string} [deployId] The validation's job id, when there is one
 * @return {Promise<void>}
 */
async function publishOutcome(outcome, deployId) {
  await setOutput('outcome', outcome);
  await setOutput('deploy-id', deployId ?? '');
}

try {
  await main();
} catch (thrown) {
  error(failureMessage(thrown));
  if (!commented) {
    // A refusal the caller can act on — a missing credential, a malformed
    // input — is worth saying on the pull request; a failed validation has
    // already said everything in its own section.
    await updateCommentSection(
      config?.section ?? 'validation',
      renderRefusal(config, thrown.exitCode === undefined
        ? thrown.message
        : 'the validation could not be completed; read the job log.'),
      commentConfig()
    );
  }
  await setOutput('outcome', 'failed');
  process.exitCode = 1;
} finally {
  if (config?.logout) {
    await teardown({orgAlias: config.orgAlias, keyPath: config.keyPath});
  }
}
