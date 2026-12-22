import {readFile}                                                        from 'node:fs/promises';
import {tmpdir}                                                          from 'node:os';
import {join}                                                            from 'node:path';
import {booleanInput, ConfigError, input, intInput, listInput, rawInput} from './inputs.mjs';
import {isMalyaviAddress}                                                from './malyavi.mjs';
import {DEFAULT_VALIDATION_TAG_PREFIX}                                   from './validation-record.mjs';

/**
 * The action's inputs, resolved into one object.
 *
 * Two shapes of credential are accepted because a repository has usually
 * already chosen one, and refusing the other would mean rebuilding a connected
 * app to adopt this action. A third way in holds no credential at all: the org
 * is reached with requests Malyavi signs; see `lib/malyavi.mjs`.
 */

/**
 * Test levels the Metadata API accepts. A production org refuses `NoTestRun`
 * for a package that carries Apex, and takes it for one that does not — which
 * is what lets a UI-only delta skip the tests; see `lib/test-level.mjs`.
 */
export const TEST_LEVELS = ['NoTestRun', 'RunSpecifiedTests', 'RunRelevantTests', 'RunLocalTests', 'RunAllTestsInOrg'];

/**
 * The level a pull request is validated at under `merge-queue` unless
 * `pull-request-test-level` names another: the org picks the tests that can
 * reach what the package changes, instead of running all of them. The full run
 * is the queue's.
 */
export const PULL_REQUEST_TEST_LEVEL = 'RunRelevantTests';

/** Where the delta manifests are written, under the working directory. */
export const DELTA_DIR = '.delta';

/**
 * Where the combined metadata-format package is assembled.
 *
 * **Not dot-prefixed, and that is load-bearing.** With a dot-prefixed output
 * directory `sf project convert source` reports success, writes `package.xml`,
 * and silently omits every component file — so a deploy of it fails on things
 * it never carried, or worse appears to succeed having sent nothing.
 */
export const MDAPI_DIR = 'mdapi-deploy';

/** The shortest `poll-interval` taken, in seconds. */
export const MIN_POLL_INTERVAL = 5;

/**
 * Resolves every input.
 *
 * @return {Promise<object>} Resolved configuration
 * @throws {ConfigError} When a credential is incomplete or an input is malformed
 */
export async function resolveConfig() {
  const cwd = input('working-directory', '.');
  const orgAlias = input('org-alias', 'validation-target');
  const testLevel = input('test-level', 'RunLocalTests');

  if (!TEST_LEVELS.includes(testLevel)) {
    throw new ConfigError(`Unknown \`test-level\` "${testLevel}"; expected one of ${TEST_LEVELS.join(', ')}.`);
  }
  const tests = listInput('tests');
  if (testLevel === 'RunSpecifiedTests' && tests.length === 0) {
    throw new ConfigError('`test-level: RunSpecifiedTests` needs the `tests` input to name the classes to run.');
  }

  const malyavi = resolveMalyavi();
  const config = {
    ...(malyavi ? {} : resolveCredentials(orgAlias)),
    malyavi,
    cwd,
    orgAlias,
    sourceDirs: listInput('source-dirs', ['force-app']),
    extraDirs: listInput('extra-dirs'),
    delta: booleanInput('delta', true),
    ignoreWhitespace: booleanInput('ignore-whitespace', true),
    baseSha: input('base-sha'),
    diffFromAnchor: booleanInput('diff-from-anchor', true),
    anchorTagPrefix: input('anchor-tag-prefix', 'ci/deployed'),
    headSha: input('head-sha'),
    destructive: input('destructive-changes', 'post').toLowerCase(),
    pruneDestructive: booleanInput('prune-destructive', true),
    retireFlows: booleanInput('retire-flows', true),
    testLevel,
    tests,
    waitMinutes: intInput('wait-minutes', 30),
    pollInterval: intInput('poll-interval', 30),
    jsonReport: input('json-report'),
    apiVersion: input('api-version'),
    installToolchain: booleanInput('install-toolchain', true),
    cliVersion: input('sf-cli-version', 'latest'),
    sgdVersion: input('sgd-version', 'latest'),
    skipIfSuperseded: booleanInput('skip-if-superseded', true),
    logout: booleanInput('logout', true),
    label: input('label', 'PR Validation'),
    environment: input('environment'),
    recordValidation: booleanInput('record-validation', false),
    validationTagPrefix: input('validation-tag-prefix', DEFAULT_VALIDATION_TAG_PREFIX),
    mergeQueue: booleanInput('merge-queue', false),
    pullRequestTestLevel: input('pull-request-test-level', PULL_REQUEST_TEST_LEVEL),
    // Which half of a merge queue this run is; empty when the queue is not in
    // use, and then nothing below reads it.
    stage: '',
    queueBaseRef: '',
    section: input('comment-section', 'validation'),
    // Relative, and they stay relative: the script changes into the working
    // directory once, so the CLI, git and every file read agree about where
    // they are without any of them being handed a directory.
    deltaDir: DELTA_DIR,
    mdapiDir: MDAPI_DIR
  };

  if (!['post', 'pre', 'ignore'].includes(config.destructive)) {
    throw new ConfigError(
      `Unknown \`destructive-changes\` "${config.destructive}"; expected post, pre or ignore.`
    );
  }
  if (config.mergeQueue) {
    await applyMergeQueue(config);
  }
  // On by default, so a caller that never named an environment is not refused:
  // it diffs from the merge base. Asking for the anchor outright still needs one.
  if (config.diffFromAnchor && !config.environment) {
    if (input('diff-from-anchor') === '') {
      config.diffFromAnchor = false;
    } else {
      throw new ConfigError(
        'The `diff-from-anchor` input needs `environment`, which names the deployment anchor tag: ' +
        'use the deploy action\'s value for the same org.'
      );
    }
  }
  // Every reading is a request against the org's daily allowance, so a run that
  // read faster than this would spend it as the CLI's own wait did.
  if (config.pollInterval < MIN_POLL_INTERVAL) {
    throw new ConfigError(
      `The \`poll-interval\` input must be at least ${MIN_POLL_INTERVAL} seconds, not ${config.pollInterval}.`
    );
  }
  config.apiVersion ||= await projectApiVersion(cwd);
  return config;
}

/**
 * Splits the work between the two runs a merge queue gives a change.
 *
 * A change in a queue is validated twice: once as a pull request, as often as
 * it is pushed to, and once as a merge group, on top of everything queued
 * ahead of it. The second is the one that lands, commit for commit, so it is
 * the one worth the full test run and the only one a deployment may promote.
 * The first only has to say whether the change is worth queueing:
 *
 *  - **`queue`** — a `merge_group` event. The configured `test-level`, and a
 *    record when `record-validation` asks for one. The event carries no
 *    `GITHUB_BASE_REF`, so the branch the queue merges into is read from its
 *    payload, for the merge base a run falls back to without an anchor.
 *  - **`pull-request`** — every other event. `pull-request-test-level`, the
 *    relevant tests unless the caller says otherwise, and never a record,
 *    whatever `record-validation` says: what it validated is not what the
 *    queue will merge. `NoTestRun` is left as it is; asking for no tests is
 *    not asking for more of them.
 *
 * The pull request's level is the caller's to change because the relevant
 * tests can fall short where the full run does not: a class covered partly by
 * a test the org does not pick fails the 75% rule here and nowhere else, and a
 * required check that cannot pass keeps the change out of the queue.
 *
 * @param {object} config The configuration being resolved, changed in place
 * @return {Promise<void>}
 * @throws {ConfigError} When `pull-request-test-level` is not a level, or names tests that were not given
 */
async function applyMergeQueue(config) {
  if (process.env.GITHUB_EVENT_NAME === 'merge_group') {
    config.stage = 'queue';
    config.queueBaseRef = await mergeGroupBaseRef();
    return;
  }

  const level = config.pullRequestTestLevel;
  if (!TEST_LEVELS.includes(level)) {
    throw new ConfigError(
      `Unknown \`pull-request-test-level\` "${level}"; expected one of ${TEST_LEVELS.join(', ')}.`
    );
  }
  if (level === 'RunSpecifiedTests' && config.tests.length === 0) {
    throw new ConfigError(
      '`pull-request-test-level: RunSpecifiedTests` needs the `tests` input to name the classes to run.'
    );
  }

  config.stage = 'pull-request';
  config.recordValidation = false;
  if (config.testLevel !== 'NoTestRun') {
    config.testLevel = level;
    // `--tests` is only valid with RunSpecifiedTests.
    config.tests = level === 'RunSpecifiedTests' ? config.tests : [];
  }
}

/**
 * The branch a merge group is queued for, from the event's payload.
 *
 * @return {Promise<string>} The branch name without `refs/heads/`, or an empty string when the payload does not say
 */
async function mergeGroupBaseRef() {
  try {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
    return String(event.merge_group?.base_ref ?? '').replace(/^refs\/heads\//, '');
  } catch {
    return '';
  }
}

/** An org's id, in the eighteen characters Salesforce's APIs give it. */
const ORG_ID = /^00D[A-Za-z0-9]{15}$/;

/** What a credential is passed in. Any of them means a run that is to log in for itself. */
const CREDENTIAL_INPUTS = ['jwt-key', 'username', 'client-id', 'auth-url'];

/**
 * Resolves the connection through Malyavi, when `malyavi-org-id` asks for it.
 *
 * Refused beside a credential rather than ranked against one: a run that
 * quietly used the other would validate against an org nobody meant.
 *
 * A missing or malformed id or address carries a refusal's code: it is the
 * workflow file that is wrong, so nothing may set out to correct the changes
 * for it. An id is missing, rather than not in use, when Malyavi's address is
 * given and nothing of a credential is: an unset variable arrives as empty.
 *
 * @return {{ orgId: string, url: string }|null} The org and Malyavi's address, or null for a run with a credential of its own
 * @throws {ConfigError} When the id or the address is missing or malformed, or a credential was passed as well
 */
export function resolveMalyavi() {
  const orgId = input('malyavi-org-id');
  if (!orgId) {
    if (input('malyavi-url') && !CREDENTIAL_INPUTS.some((name) => input(name))) {
      throw new ConfigError(
        'The `malyavi-org-id` input is required with `malyavi-url`: the org\'s 18-character id. If the workflow ' +
        'file takes it from a variable, check that the variable is set.',
        {refusal: 'malyavi_org_id_invalid'}
      );
    }
    return null;
  }
  if (rawInput('jwt-key') || rawInput('auth-url')) {
    throw new ConfigError(
      'Pass either `malyavi-org-id` or a credential (`jwt-key`, `auth-url`), not both: they are different ways ' +
      'to reach the org.'
    );
  }
  if (!ORG_ID.test(orgId)) {
    throw new ConfigError(
      'The `malyavi-org-id` input must be the org\'s 18-character id, which starts with 00D.',
      {refusal: 'malyavi_org_id_invalid'}
    );
  }
  const url = input('malyavi-url');
  if (!url) {
    throw new ConfigError(
      'The `malyavi-url` input is required with `malyavi-org-id`: the address of Malyavi, as the workflow file ' +
      'it wrote for the org gives it.',
      {refusal: 'malyavi_url_invalid'}
    );
  }
  if (!isMalyaviAddress(url)) {
    throw new ConfigError(
      'The `malyavi-url` input must be an https address with no user name, query, fragment or trailing slash.',
      {refusal: 'malyavi_url_invalid'}
    );
  }
  return {orgId, url};
}

/**
 * Resolves the credential, and refuses an incomplete one by name.
 *
 * A missing credential is the commonest way this action is first run wrong, and
 * the platform's own answer to it — an authentication failure from the CLI —
 * names neither the input that is empty nor the place to set it.
 *
 * @param {string} orgAlias Alias the org is authenticated under, which names the key file
 * @return {{ authUrl: string, jwtKey: string, username: string, instanceUrl: string, clientId: string, keyPath: string }} Resolved credential
 * @throws {ConfigError} When neither credential shape is complete
 */
export function resolveCredentials(orgAlias) {
  const authUrl = rawInput('auth-url');
  const jwtKey = rawInput('jwt-key');
  const username = input('username');
  const clientId = input('client-id');
  const keyPath = join(process.env.RUNNER_TEMP || tmpdir(), `sf-auth-${orgAlias}.key`);

  if (authUrl) {
    return {authUrl, jwtKey: '', username, instanceUrl: '', clientId: '', keyPath};
  }

  const missing = [];
  if (!jwtKey) {
    missing.push('jwt-key');
  }
  if (!username) {
    missing.push('username');
  }
  if (!clientId) {
    missing.push('client-id');
  }
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing credential: ${missing.map((name) => `\`${name}\``).join(', ')}. ` +
      'Either pass those three for the JWT bearer flow, or pass `auth-url` alone for an sfdx auth URL, ' +
      'or `malyavi-org-id` for an org connected to Malyavi.'
    );
  }

  return {
    authUrl: '',
    jwtKey,
    username,
    instanceUrl: input('instance-url', 'https://login.salesforce.com'),
    clientId,
    keyPath
  };
}

/**
 * The API version the project declares, for rewriting a manifest that carries
 * none of its own.
 *
 * @param {string} cwd Directory holding sfdx-project.json
 * @return {Promise<string>} The version, or an empty string when there is no project file or no version in it
 */
export async function projectApiVersion(cwd) {
  try {
    const project = JSON.parse(await readFile(join(cwd, 'sfdx-project.json'), 'utf8'));
    return String(project.sourceApiVersion ?? '');
  } catch {
    return '';
  }
}

/**
 * The directories a run covers, for the messages that say what was looked at.
 *
 * @param {{ sourceDirs: string[], extraDirs: string[] }} config Resolved configuration
 * @param {string} conjunction Word before the last one — `or` or `and`
 * @return {string} For example `` `force-app/`, `unpackaged-setup/` or `unpackaged-samples/` ``
 */
export function treeList(config, conjunction) {
  const trees = [...config.sourceDirs, ...config.extraDirs].map((dir) => `\`${dir}/\``);
  if (trees.length === 1) {
    return trees[0];
  }
  return `${trees.slice(0, -1).join(', ')} ${conjunction} ${trees.at(-1)}`;
}
