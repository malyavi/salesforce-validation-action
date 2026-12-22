import {access, rm, writeFile}                      from 'node:fs/promises';
import {getState, mask, saveState, stripAnsi, tail} from './core.mjs';
import {run}                                        from './exec.mjs';
import {ConfigError}                                from './inputs.mjs';
import {followDeployment}                           from './poll.mjs';

/**
 * Talking to the org: logging in, running the deployment, and making sure the
 * credential and any unfinished job do not outlive the step.
 */

/** Salesforce deploy ids are 18 characters and start with the 0Af key prefix. */
export const DEPLOY_ID_PATTERN = /\b0Af[A-Za-z0-9]{15}\b/g;

/**
 * Normalises a private key into PEM text.
 *
 * Accepts a raw PEM or a base64-encoded one, because both are common ways to
 * paste a key into a repository secret — and a base64 blob pasted raw produces
 * an authentication failure that says nothing about the encoding.
 *
 * @param {string} key Raw PEM or base64-encoded private key
 * @return {string} PEM text with a trailing newline
 * @throws {ConfigError} When the value is neither
 */
export function toPem(key) {
  const pem = key.includes('-----BEGIN')
    ? key
    : Buffer.from(key.replace(/\s+/g, ''), 'base64').toString('utf8');

  if (!pem.includes('-----BEGIN')) {
    throw new ConfigError('The `jwt-key` input is not a PEM private key, raw or base64-encoded.');
  }
  return pem.endsWith('\n') ? pem : `${pem}\n`;
}

/**
 * Authenticates to the org and makes it the default for the rest of the step.
 *
 * Two ways in, because a repository has usually already chosen one: the JWT
 * bearer flow against a connected app, or an sfdx auth URL from
 * `sf org display --verbose`.
 *
 * @param {{ authUrl: string, jwtKey: string, username: string, instanceUrl: string, clientId: string, orgAlias: string, keyPath: string }} credentials Resolved credentials
 * @return {Promise<void>}
 */
export async function authenticate(credentials) {
  const {authUrl, jwtKey, username, instanceUrl, clientId, orgAlias, keyPath} = credentials;

  if (authUrl) {
    mask(authUrl);
    await writeFile(keyPath, authUrl.trim(), {mode: 0o600});
    await run('sf', ['org', 'login', 'sfdx-url', '--sfdx-url-file', keyPath, '--alias', orgAlias, '--set-default']);
    console.log(`Authenticated from an sfdx auth URL (${orgAlias})`);
    return;
  }

  // The consumer key is not a credential on its own, but keep it out of the
  // log so it stays redacted if it is ever moved into a secret.
  mask(clientId);
  await writeFile(keyPath, toPem(jwtKey), {mode: 0o600});

  await run('sf', [
    'org', 'login', 'jwt',
    '--client-id', clientId,
    '--jwt-key-file', keyPath,
    '--username', username,
    '--instance-url', instanceUrl,
    '--alias', orgAlias,
    '--set-default'
  ]);
  console.log(`Authenticated as ${username} at ${instanceUrl} (${orgAlias})`);
}

/**
 * Records the deployment now in flight, so that a cancelled job can still cancel
 * it in the org.
 *
 * A cancelled runner disappears; the org keeps validating for its full wait,
 * holding the deployment lock against every other run. The state is written to
 * the environment file so a later step of the same job can read it even though
 * this process is gone.
 *
 * @param {string} jobId Salesforce deployment job id
 * @param {string} orgAlias Org the deployment is running in
 * @return {Promise<void>}
 */
export async function registerActiveDeployment(jobId, orgAlias) {
  if (!jobId) {
    return;
  }
  await saveState('activeJobId', jobId);
  await saveState('activeOrgAlias', orgAlias);
}

/**
 * Clears the record once the deployment has finished one way or the other.
 *
 * @return {Promise<void>}
 */
export async function clearActiveDeployment() {
  await saveState('activeJobId', '');
  await saveState('activeOrgAlias', '');
}

/**
 * The CLI arguments that cancel a deployment in the org.
 *
 * `sf project deploy cancel` takes no `--no-prompt`, since it never asks
 * anything, and refuses an unknown flag before it reaches the org: with one
 * on it, every cancellation failed and a cancelled run left its deployment
 * running in the org, holding the org's deployment lock with nobody watching.
 *
 * @param {string} jobId Salesforce deployment job id
 * @param {string} orgAlias Org the deployment is running in
 * @return {string[]} The arguments to `sf`
 */
export function cancelCommand(jobId, orgAlias) {
  return ['project', 'deploy', 'cancel', '--job-id', jobId, '--target-org', orgAlias];
}

/**
 * Cancels a deployment in the org.
 *
 * Never throws: it runs while something else is already going wrong.
 *
 * @param {string} jobId Salesforce deployment job id
 * @param {string} orgAlias Org the deployment is running in
 * @return {Promise<void>}
 */
export async function cancelDeployment(jobId, orgAlias) {
  if (!jobId) {
    return;
  }
  console.log(`Cancelling Salesforce deployment ${jobId} on ${orgAlias}…`);
  try {
    await run('sf', cancelCommand(jobId, orgAlias));
    console.log(`Requested cancellation of ${jobId}.`);
  } catch (thrown) {
    console.warn(`Could not cancel deployment ${jobId}: ${thrown.message}`);
  }
}

/**
 * Removes the credential from the runner, cancels any unfinished deployment,
 * and revokes the session.
 *
 * Idempotent and never throws — it runs from the script's own `finally` and
 * again from a step with `if: always()`, and must not turn a green run red.
 *
 * The key file doubles as the "did we authenticate?" marker: it is absent when
 * the run never logged in, and absent again once a previous teardown finished,
 * so the logout is attempted exactly when there is a session to revoke.
 *
 * @param {{ orgAlias: string, keyPath: string }} options The org and the key file
 * @return {Promise<void>}
 */
export async function teardown({orgAlias, keyPath}) {
  try {
    const jobId = getState('activeJobId');
    const target = getState('activeOrgAlias') || orgAlias;
    if (jobId) {
      await cancelDeployment(jobId, target);
    }
  } catch {
    // Nothing in flight, or no state to read.
  } finally {
    await clearActiveDeployment();
  }

  const authenticated = await access(keyPath).then(() => true, () => false);
  if (!authenticated) {
    return;
  }

  await rm(keyPath, {force: true}).catch(() => {
  });
  await run('sf', ['org', 'logout', '--target-org', orgAlias, '--no-prompt']).catch(() => {
  });
}

/**
 * The CLI command for a check-only run at a test level.
 *
 * `sf project deploy validate` takes only the levels that run tests: it exists
 * to make a validation a quick deploy can promote, and the CLI refuses
 * `NoTestRun` on it before the org is asked anything. A check-only run with no
 * tests is `sf project deploy start --dry-run` — the same Metadata API request
 * with `checkOnly` set, the same job id in the output, the same report to read
 * back afterwards. The first UI-only delta the released action met failed on
 * exactly this, with "Expected --test-level=NoTestRun to be one of ...".
 *
 * @param {string} testLevel The level the run goes to the org with
 * @return {{ verb: string, args: string[] }} The verb after `sf project deploy`, and the flags that make the run check-only
 */
export function checkOnlyCommand(testLevel) {
  return testLevel === 'NoTestRun' ? {verb: 'start', args: ['--dry-run']} : {verb: 'validate', args: []};
}

/**
 * Runs a deployment or a validation: starts it with `--async`, follows it at the
 * `poll-interval` pace, and prints the org's account of it once it ends.
 *
 * Not the CLI's own `--wait`, which asks the org for the status once a second
 * and spends the org's daily API allowance doing it; see `lib/poll.mjs`.
 *
 * The id is read from the stream rather than from the final answer because the
 * point of having it is to cancel a run that never produces one. The transcript
 * returned, or carried by the failure as `output`, is the start's followed by
 * the report's, so a failing run's summary quotes the same component and test
 * failures the CLI printed when it waited itself.
 *
 * @param {string[]} args Arguments after `sf project deploy <verb>`, without `--wait` or `--async`
 * @param {{ verb: string, orgAlias: string, waitMinutes: number, intervalSeconds: number, onJobId?: (jobId: string) => void }} options
 *        The verb to run, the org, how long to wait for it, the longest pause between two readings, and a callback for the job id
 * @return {Promise<{ output: string, deployId: string }>} The CLI's output and the job id it reported
 * @throws {Error} Carrying `output`, when the CLI refused the run, the org did not succeed or the wait ran out —
 *         the last after cancelling the deployment
 */
export async function deploy(args, {verb, orgAlias, waitMinutes, intervalSeconds, onJobId}) {
  let jobId;
  const announce = (id) => {
    if (id && !jobId) {
      jobId = id;
      onJobId?.(id);
    }
  };
  const started = await run('sf', ['project', 'deploy', verb, '--target-org', orgAlias, ...args, '--async'], {
    onStdout: (chunk, accumulated) => announce(accumulated.match(DEPLOY_ID_PATTERN)?.at(-1))
  });
  announce(deployIdFrom(started));
  if (!jobId) {
    throw withOutput(new Error('The CLI started no deployment it named.'), started);
  }

  let status;
  try {
    status = await followDeployment(jobId, {orgAlias, waitMinutes, intervalSeconds});
  } catch (thrown) {
    // Nobody is watching it any more, and a deployment left running holds the
    // org's deployment lock against every run behind this one.
    await cancelDeployment(jobId, orgAlias);
    throw withOutput(thrown, started);
  }

  const output = started + await showReport(jobId, orgAlias);
  if (status.status !== 'Succeeded') {
    throw withOutput(new Error(`Deployment ${jobId} ended ${status.status}.`), output);
  }
  return {output, deployId: jobId};
}

/**
 * Prints the org's account of a finished deployment to the job log: the
 * components, the failures and the test results, as the CLI prints them when it
 * waits itself. One more request to the org.
 *
 * Never throws: the verdict is already read, and a report that could not be
 * printed is a line in the log rather than a red run.
 *
 * @param {string} jobId The deployment's job id
 * @param {string} orgAlias Org the deployment ran in
 * @return {Promise<string>} What the CLI printed
 */
async function showReport(jobId, orgAlias) {
  try {
    return await run('sf', ['project', 'deploy', 'report', '--job-id', jobId, '--target-org', orgAlias]);
  } catch (thrown) {
    console.log(`Could not print the report for ${jobId}: ${thrown.message}`);
    return thrown.output ?? '';
  }
}

/**
 * Gives a failure the transcript a caller quotes, and an exit code if it has none.
 *
 * @param {Error} failure The failure
 * @param {string} output The CLI's transcript so far
 * @return {Error} The same failure
 */
function withOutput(failure, output) {
  failure.output = output;
  failure.exitCode ??= 1;
  return failure;
}

/**
 * Reads the org's own structured result for a finished deployment.
 *
 * A second call rather than `--json` on the deployment itself, and that is the
 * point: `--json` prints nothing until the run ends, so a two-hour validation
 * would have an empty job log and a cancelled job could not cancel the
 * deployment it started. Asking for the report afterwards costs one API call
 * and keeps both.
 *
 * @param {string} jobId The deployment's job id
 * @param {string} orgAlias Org the deployment ran in
 * @return {Promise<object|null>} The CLI's parsed answer, or null when it could not be read
 */
export async function fetchDeployReport(jobId, orgAlias) {
  if (!jobId) {
    return null;
  }
  try {
    const output = await run(
      'sf',
      ['project', 'deploy', 'report', '--job-id', jobId, '--target-org', orgAlias, '--json'],
      {echo: false, capture: true}
    );
    return JSON.parse(output);
  } catch (thrown) {
    // Never fatal: this is a report on work that has already finished, and its
    // absence is worth a line in the log rather than a red run.
    console.log(`Could not read the deployment report for ${jobId}: ${thrown.message}`);
    return null;
  }
}

// How the Salesforce CLI opens the error it prints when a command fails before
// the org is asked anything: `Error (TypeInferenceError): …`, `Error: …`.
const CLI_ERROR_LINE = /^Error( \([A-Za-z]+\))?: /m;

// The most of a CLI transcript kept when it carries no line shaped like an
// error at all, so a stack of update notices does not become the message.
const CLI_TAIL_LINES = 20;

/**
 * The CLI's own error, out of the transcript of a run that failed before the
 * org answered anything.
 *
 * A deployment that never started has no job id and therefore no report to
 * read back: the CLI refused the request itself — a file whose metadata type it
 * could not infer, a project file it could not parse — and printed why to the
 * terminal and nowhere else. Without this the structured result said only that
 * the deployment did not succeed, with no component named and nothing for a
 * consumer to act on; a pipeline that hands the errors to whatever will fix
 * them had nothing to hand over.
 *
 * Everything from the first error line to the end is kept, minus the colour
 * codes, because the CLI's hints follow its message on their own lines. A
 * transcript with no error line keeps its tail.
 *
 * @param {string|undefined} output The command's merged stdout and stderr
 * @param {number} [maxMessage] The most characters to keep
 * @return {string|null} The message, or null when there was no output
 */
export function cliFailureMessage(output, maxMessage = 2000) {
  const text = stripAnsi(output).trimEnd();
  if (!text) {
    return null;
  }
  const match = text.match(CLI_ERROR_LINE);
  const message = (match ? text.slice(match.index) : tail(text, CLI_TAIL_LINES)).trim();
  return message.length > maxMessage ? `${message.slice(0, maxMessage)}…` : message;
}

/**
 * The failure detail a machine can read, out of the CLI's own answer.
 *
 * Capped and clipped on purpose: this is written into a file another system
 * reads, and one deployment can fail with hundreds of component errors whose
 * `problem` text runs to kilobytes each.
 *
 * @param {object|null} report The CLI's parsed answer
 * @param {{ maxEntries?: number, maxMessage?: number, fallbackMessage?: string|null, refusal?: string|null }} [limits] How
 *        much of it to keep; what to say when the report itself carries no message — the CLI's own error for a
 *        run that never reached the org, see `cliFailureMessage`; and the code of the refusal, when that is what
 *        stopped the run
 * @return {{ status: string, refusal?: string, message: string|null, errors: Array<object>, tests: Array<object>, coverage: string[] }}
 *         The summary; `refusal` is there only for a run that never got past Malyavi, where correcting the changes is not the remedy
 */
export function deployFailureDetail(report, limits = {}) {
  const {maxEntries = 25, maxMessage = 2000, fallbackMessage = null, refusal = null} = limits;
  const result = report?.result ?? {};
  const details = result.details ?? {};
  const testResult = details.runTestResult ?? {};
  const clip = (text) => (typeof text === 'string' && text.length > maxMessage
    ? `${text.slice(0, maxMessage)}…`
    : text ?? null);

  const errors = (details.componentFailures ?? []).slice(0, maxEntries).map((failure) => ({
    component: failure.fullName,
    type: failure.componentType,
    problem: clip(failure.problem),
    line: failure.lineNumber ?? null
  }));
  const tests = (testResult.failures ?? []).slice(0, maxEntries).map((failure) => ({
    name: failure.name,
    method: failure.methodName,
    message: clip(failure.message),
    stackTrace: clip(failure.stackTrace)
  }));
  const coverage = (testResult.codeCoverageWarnings ?? []).slice(0, maxEntries)
    .map((warning) => `${warning.name ? `${warning.name}: ` : ''}${warning.message}`);

  const ok = report?.status === 0 && result.success === true;
  const wordless = errors.length || tests.length ? null : 'The deployment did not succeed.';
  return {
    status: ok ? 'passed' : 'failed',
    ...(refusal ? {refusal} : {}),
    message: ok ? null : (report?.message ?? fallbackMessage ?? wordless),
    errors,
    tests,
    coverage
  };
}

/**
 * The deploy id in a command's output, which is what a quick deploy is made
 * from.
 *
 * The *last* match, not the first: the CLI prints the id as it starts and again
 * as it finishes, and a retried request prints more than one.
 *
 * @param {string} output The CLI's output
 * @return {string|undefined} The job id, or undefined when it printed none
 */
export function deployIdFrom(output) {
  return String(output ?? '').match(DEPLOY_ID_PATTERN)?.at(-1);
}
