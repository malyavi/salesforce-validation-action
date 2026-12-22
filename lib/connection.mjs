import {getState, printVerbatim}                               from './core.mjs';
import {assemblePackage, resolveScope, scopeLabel}             from './delta.mjs';
import {normalized, renderDeployResult}                        from './deploy-result.mjs';
import {existingMembers, FOLDER_SCOPED_TYPES}                  from './destructive.mjs';
import {withholdFromCommands}                                  from './exec.mjs';
import {flowVersions}                                          from './flows.mjs';
import {JOB_SECRETS, malyaviClient, MalyaviRefusal, OPERATION} from './malyavi.mjs';
import {metadataApi, zipPackage}                               from './metadata-api.mjs';
import {followDeployment}                                      from './poll.mjs';
import {
  authenticate,
  checkOnlyCommand,
  clearActiveDeployment,
  cliFailureMessage,
  deploy,
  fetchDeployReport,
  registerActiveDeployment,
  teardown
}                                                              from './salesforce.mjs';

/**
 * The two ways a run reaches the org, behind one set of calls, so that
 * everything decided around them — the delta, the pruning, the test level, the
 * comment, the record — is decided once and comes out the same.
 *
 *  - **With a credential**: the Salesforce CLI logs in and makes every call.
 *  - **Through Malyavi**: the CLI only builds the package, and every call to
 *    the org is made here with a token and a proof Malyavi answered for it.
 *
 * @typedef {object} Connection
 * @property {() => Promise<void>} connect Logs in, or makes sure the run can ask to be let in
 * @property {(typeName: string) => Promise<Set<string>|null>} listMembers A type's components in the org, or null when they cannot be listed
 * @property {(names: string[]) => Promise<Map<string, object>|null>} flowVersions Flows' versions in the org, or null when they cannot be read
 * @property {(delta: object) => Promise<object>} resolveScope What to validate, with a `label` for the summary
 * @property {(scope: object, ran: object, onJobId: (id: string) => void) => Promise<{ output: string, deployId: string }>} deploy Runs the check-only deployment
 * @property {(jobId: string|undefined) => Promise<object|null>} fetchReport The structured result, as the CLI answers it
 * @property {(thrown: Error) => string|null} failureReason What a report without a message of its own says of a failed run
 * @property {() => Promise<void>} teardown Cancels what is still running and leaves nothing behind; never throws
 */

/** Flow names one lookup takes. */
const FLOWS_PER_LOOKUP = 100;

/**
 * The connection a configuration asks for.
 *
 * @param {object} config Resolved configuration
 * @return {Connection} The connection
 */
export function connectionFor(config) {
  return config.malyavi ? malyaviConnection(config) : cliConnection(config);
}

/**
 * A run with a credential of its own.
 *
 * @param {object} config Resolved configuration
 * @return {Connection} The connection
 */
export function cliConnection(config) {
  const {orgAlias, keyPath} = config;
  return {
    connect: () => authenticate(config),
    listMembers: (typeName) => existingMembers(typeName, orgAlias),
    flowVersions: (names) => flowVersions(names, orgAlias),
    resolveScope: (delta) => resolveScope(delta, config),

    async deploy(scope, ran, onJobId) {
      // A dry run rather than a validation when no tests run: the CLI's
      // `validate` refuses `NoTestRun`, and the org sees the same check-only
      // request either way.
      const command = checkOnlyCommand(ran.testLevel);
      const args = [
        ...scope.args,
        ...command.args,
        '--test-level', ran.testLevel,
        ...ran.tests.flatMap((name) => ['--tests', name])
      ];
      try {
        return await deploy(args, {
          verb: command.verb,
          orgAlias,
          waitMinutes: config.waitMinutes,
          intervalSeconds: config.pollInterval,
          // Recorded as soon as the CLI prints it, so the cleanup step can
          // cancel a validation this process never gets to see the end of —
          // and so the structured report can be asked for even when the run
          // failed.
          onJobId: (id) => {
            onJobId(id);
            registerActiveDeployment(id, orgAlias);
          }
        });
      } finally {
        await clearActiveDeployment();
      }
    },

    fetchReport: (jobId) => fetchDeployReport(jobId, orgAlias),
    // A run the CLI refused before the org was asked has no job, no report and
    // nothing but its transcript to say why.
    failureReason: (thrown) => cliFailureMessage(thrown.output ?? thrown.message),
    teardown: () => teardown({orgAlias, keyPath})
  };
}

/**
 * A run whose every request to the org is signed by Malyavi.
 *
 * There is no session to end: the token is the org's own connection to
 * Malyavi, shared with everything else that uses it, so nothing here logs out
 * or revokes. It is held in memory, masked, and gone with the process.
 *
 * @param {object} config Resolved configuration
 * @param {{ client?: object, api?: object }} [seams] Malyavi and the Metadata API, for a test
 * @return {Connection} The connection
 */
export function malyaviConnection(config, seams = {}) {
  // Before any command runs: the CLI reads the pull request's project file,
  // which can name an environment variable to copy into the package.
  withholdFromCommands(JOB_SECRETS);

  const client = seams.client ?? malyaviClient(config.malyavi);
  const api = seams.api ?? metadataApi(client);
  const results = new Map();

  /** The start request while it is on its way, for a cancellation that arrives before its answer. */
  let starting = null;

  /**
   * Cancels a deployment, and forgets it once the org has taken the request.
   * One that could not be cancelled stays on record, for the cleanup step to
   * try again.
   *
   * @param {string} jobId The deployment
   * @return {Promise<void>}
   */
  async function cancel(jobId) {
    console.log(`Cancelling Salesforce deployment ${jobId}…`);
    try {
      await api.cancel(jobId);
      await clearActiveDeployment();
      console.log(`Requested cancellation of ${jobId}.`);
    } catch (thrown) {
      console.warn(`Could not cancel deployment ${jobId}: ${thrown.message}`);
    }
  }

  /**
   * A finished deployment with its failures and test results.
   *
   * @param {string} jobId The deployment
   * @return {Promise<object|null>} The result, or null when it could not be read
   */
  async function detailed(jobId) {
    if (!results.has(jobId)) {
      try {
        results.set(jobId, normalized(await api.status(jobId, {withDetails: true})));
      } catch (thrown) {
        console.log(`Could not read the deployment report for ${jobId}: ${thrown.message}`);
        return null;
      }
    }
    return results.get(jobId);
  }

  /**
   * Builds the package, sends it check-only and follows it to its end.
   *
   * The package is built before the proof is asked for, so a long build costs
   * the upload none of the few minutes a proof lasts.
   *
   * @param {{ delta: object }} scope What to validate
   * @param {{ testLevel: string, tests: string[] }} ran The tests to run
   * @param {(id: string) => void} onJobId Told the deployment's id as soon as there is one
   * @return {Promise<{ output: string, deployId: string }>} The transcript and the id
   * @throws {Error} When it was refused, was not followed to its end or did not succeed
   */
  async function sendAndFollow(scope, ran, onJobId) {
    const zip = await zipPackage(await assemblePackage(scope.delta, config));
    console.log(`Sending the package to the org (${Math.ceil(zip.length / 1024)} KB), check-only.`);

    starting = api.start(zip, ran).then(async (id) => {
      onJobId(id);
      await registerActiveDeployment(id, config.orgAlias);
      return id;
    });
    const jobId = await starting;
    console.log(`Deployment ${jobId} started.`);

    let status;
    try {
      status = await followDeployment(jobId, {
        orgAlias: config.orgAlias,
        waitMinutes: config.waitMinutes,
        intervalSeconds: config.pollInterval,
        read: (id) => api.status(id)
      });
    } catch (thrown) {
      // Nobody is watching it any more, and a deployment left running holds
      // the org's deployment lock against every run behind this one.
      await cancel(jobId);
      throw thrown;
    }
    await clearActiveDeployment();

    const output = renderDeployResult(await detailed(jobId) ?? normalized(status));
    printVerbatim(output);
    if (status.status !== 'Succeeded') {
      throw Object.assign(new Error(`Deployment ${jobId} ended ${status.status}.`), {output});
    }
    return {output, deployId: jobId};
  }

  return {
    async connect() {
      client.requireIdentity();
      console.log(`Reaching org ${config.malyavi.orgId} through Malyavi (${config.malyavi.stage}).`);
    },

    async listMembers(typeName) {
      if (FOLDER_SCOPED_TYPES.has(typeName)) {
        console.log(`${typeName} is folder-scoped and cannot be listed without one; keeping its deletions.`);
        return null;
      }
      const answer = await lookup(
        () => client.ask(OPERATION.COMPONENTS, {type: typeName}),
        `Could not list ${typeName} in the org; keeping its deletions.`
      );
      return Array.isArray(answer?.components) ? new Set(answer.components) : null;
    },

    async flowVersions(names) {
      const found = new Map();
      for (let from = 0; from < names.length; from += FLOWS_PER_LOOKUP) {
        const answer = await lookup(
          () => client.ask(OPERATION.FLOW_VERSIONS, {flows: names.slice(from, from + FLOWS_PER_LOOKUP)}),
          'Could not look up the deleted flows in the org; keeping their deletions.'
        );
        if (!answer?.flows) {
          return null;
        }
        for (const [name, {versions, active}] of Object.entries(answer.flows)) {
          found.set(name, {versions, active});
        }
      }
      return found;
    },

    // Assembled when it is sent, not here: the CLI refuses a file it cannot
    // read as metadata, and that is a failed validation with a reason to report.
    resolveScope: async (delta) => ({label: scopeLabel(delta, config), delta}),

    async deploy(scope, ran, onJobId) {
      try {
        return await sendAndFollow(scope, ran, onJobId);
      } catch (thrown) {
        // A failure of the run, not of this code: its message is enough.
        thrown.exitCode ??= 1;
        throw thrown;
      }
    },

    async fetchReport(jobId) {
      const result = jobId ? await detailed(jobId) : null;
      return result && {status: 0, result};
    },

    // With the org's result in hand its own message is the reason, if it gave
    // one; the failures are listed beside it. Without, whatever stopped the run
    // is: the CLI refusing the source, the org refusing the package.
    failureReason: (thrown) => (results.size > 0
      ? [...results.values()].at(-1).errorMessage ?? null
      : cliFailureMessage(thrown.output ?? thrown.message)),

    async teardown() {
      await starting?.catch(() => {
      });
      const jobId = getState('activeJobId');
      if (jobId) {
        await cancel(jobId);
      }
    }
  };
}

/**
 * A question about the org that a run can go on without an answer to.
 *
 * It fails open, as the CLI's do, for a question the org or Malyavi could not
 * answer. One Malyavi *declined* — the repository is not registered, the
 * workflow is not its own — is thrown: the validation would be declined too,
 * and this says why before anything is built.
 *
 * @param {() => Promise<object>} ask The question
 * @param {string} consequence What not knowing means, for the log
 * @return {Promise<object|null>} The answer, or null
 * @throws {MalyaviRefusal} When Malyavi declined
 */
async function lookup(ask, consequence) {
  try {
    return await ask();
  } catch (thrown) {
    if (thrown instanceof MalyaviRefusal && thrown.isFinal && thrown.code !== 'invalid_request') {
      throw thrown;
    }
    console.log(`${consequence} ${thrown.message}`);
    return null;
  }
}
