import {run} from './exec.mjs';

/**
 * Following a deployment the org is running, at a pace the org's API allowance
 * can afford.
 *
 * The CLI's own `--wait` asks the org for the deployment's status once a
 * second for as long as it runs, and every ask is an API request counted
 * against the org's daily allowance. A validation that runs the Apex tests for
 * fifteen minutes spent about nine hundred requests on asking, so a Developer
 * Edition org's fifteen thousand were gone after a handful of pull requests. The
 * deployment is started with `--async` instead and its status read here: a few
 * seconds apart at first, so a run of markup alone is not kept waiting, then
 * once every `poll-interval` seconds. Fifteen minutes then cost about thirty.
 */

/** The statuses after which the org does nothing more with a deployment. */
const FINISHED = new Set(['Succeeded', 'SucceededPartial', 'Failed', 'Canceled']);

/** Seconds before the first reading, doubled for each one after up to the interval. */
const FIRST_DELAY_SECONDS = 5;

/**
 * Readings in a row that may fail before the run stops following.
 *
 * A reading is one request across the internet, and one that fails says
 * nothing about the deployment; five in a row, at least a couple of minutes,
 * is the org or the runner gone.
 */
export const MAX_READ_FAILURES = 5;

/**
 * Seconds to wait before a reading.
 *
 * @param {number} attempt How many readings came before this one
 * @param {number} intervalSeconds The longest wait between two readings
 * @return {number} Seconds to wait
 */
export function delayBefore(attempt, intervalSeconds) {
  return Math.min(intervalSeconds, FIRST_DELAY_SECONDS * 2 ** attempt);
}

/**
 * One line for the job log saying where the deployment has got to.
 *
 * The CLI drew a progress bar while it waited; a run started with `--async`
 * draws nothing, and a log silent for fifteen minutes reads as a hung job.
 *
 * @param {object} status The deployment's status, as `sf project deploy report --json` answers it
 * @param {number} elapsedSeconds Seconds since the deployment started
 * @return {string} The line
 */
export function progressLine(status, elapsedSeconds) {
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = Math.floor(elapsedSeconds % 60);
  const parts = [status.status ?? 'Unknown'];
  if (status.numberComponentsTotal) {
    parts.push(`components ${status.numberComponentsDeployed ?? 0}/${status.numberComponentsTotal}`);
  }
  if (status.numberComponentErrors) {
    parts.push(`${status.numberComponentErrors} component error(s)`);
  }
  if (status.numberTestsTotal) {
    parts.push(`tests ${status.numberTestsCompleted ?? 0}/${status.numberTestsTotal}`);
  }
  if (status.numberTestErrors) {
    parts.push(`${status.numberTestErrors} test failure(s)`);
  }
  return `[${minutes}m ${String(seconds).padStart(2, '0')}s] ${parts.join(', ')}`;
}

/**
 * Whether the org has finished with a deployment.
 *
 * @param {object} status The deployment's status
 * @return {boolean} True once nothing more will happen to it
 */
export function isFinished(status) {
  return status?.done === true || FINISHED.has(status?.status);
}

/**
 * Reads a deployment's status once: one request to the org.
 *
 * @param {string} jobId The deployment's job id
 * @param {string} orgAlias Org the deployment is running in
 * @return {Promise<object>} The status the CLI answered
 * @throws {Error} When the CLI could not read it
 */
export async function readStatus(jobId, orgAlias) {
  const output = await run(
    'sf',
    ['project', 'deploy', 'report', '--job-id', jobId, '--target-org', orgAlias, '--json'],
    {echo: false, capture: true}
  );
  const answer = JSON.parse(output);
  if (answer.status !== 0 || !answer.result) {
    throw new Error(answer.message ?? 'The CLI answered without a status.');
  }
  return answer.result;
}

/**
 * Waits for the org to finish a deployment, reading its status a little at a
 * time.
 *
 * Throws when the wait runs out or the status cannot be read, and leaves the
 * deployment as it is: the caller's cleanup decides whether to cancel it.
 *
 * @param {string} jobId The deployment's job id
 * @param {{ orgAlias: string, waitMinutes: number, intervalSeconds: number, read?: Function, sleep?: Function, now?: Function }} options
 *        The org, how long to wait for it, the longest pause between two readings, and stand-ins for a test
 * @return {Promise<object>} The finished deployment's status
 * @throws {Error} When it did not finish in time or its status could not be read; a reading's own error, at once,
 *         when that error is marked `isFinal`
 */
export async function followDeployment(jobId, options) {
  const {
    orgAlias,
    waitMinutes,
    intervalSeconds,
    read = readStatus,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now
  } = options;
  const started = now();
  const deadline = started + waitMinutes * 60_000;
  let failures = 0;

  for (let attempt = 0; ; attempt += 1) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      const minutes = `${waitMinutes} minute${waitMinutes === 1 ? '' : 's'}`;
      throw new Error(`Deployment ${jobId} did not finish within ${minutes}.`);
    }
    await sleep(Math.min(delayBefore(attempt, intervalSeconds) * 1000, remaining));

    let status;
    try {
      status = await read(jobId, orgAlias);
      failures = 0;
    } catch (thrown) {
      // Refused rather than failed: the next reading would be refused as well.
      if (thrown.isFinal) {
        throw thrown;
      }
      failures += 1;
      console.log(`Could not read the status of ${jobId} (${failures} of ${MAX_READ_FAILURES}): ${thrown.message}`);
      if (failures >= MAX_READ_FAILURES) {
        throw new Error(
          `Stopped following deployment ${jobId}: its status could not be read ${failures} times in a row.`
        );
      }
      continue;
    }

    console.log(progressLine(status, (now() - started) / 1000));
    if (isFinished(status)) {
      return status;
    }
  }
}
