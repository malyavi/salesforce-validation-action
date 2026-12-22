import {after, before, describe, it}                                             from 'node:test';
import {execFileSync, spawn}                                                     from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir}                                                                  from 'node:os';
import {delimiter, dirname, join, resolve}                                       from 'node:path';
import {pathToFileURL}                                                           from 'node:url';
import assert                                                                    from 'node:assert/strict';
import {ACCESS_TOKEN, DEPLOY_ID, ORG_ID}                                         from './fixtures/org.mjs';

/**
 * The whole script, run once with a credential and once through Malyavi over
 * the same change and the same org: what a reader of either is told has to be
 * the same, and what is sent to the org through Malyavi has to be a check.
 */

const FIXTURES = resolve('test/fixtures');
const SCRIPT = resolve('scripts/validate.mjs');
const CLEANUP = resolve('scripts/cleanup.mjs');

const WITH_KEY = {
  INPUT_JWT_KEY: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
  INPUT_USERNAME: 'ci@example.com',
  INPUT_CLIENT_ID: '3MVG9abc'
};
const MALYAVI_URL = 'https://malyavi.example';
const THROUGH_MALYAVI = {
  INPUT_MALYAVI_ORG_ID: ORG_ID,
  INPUT_MALYAVI_URL: MALYAVI_URL,
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://identity.test/token?api-version=2',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token'
};

let root;
let repo;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'modes-'));
  repo = join(root, 'repo');
  const git = (...args) => execFileSync('git', args, {cwd: repo, stdio: 'pipe'});
  const write = (path, text) => {
    mkdirSync(dirname(join(repo, path)), {recursive: true});
    writeFileSync(join(repo, path), text);
  };
  mkdirSync(repo);
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write('sfdx-project.json', JSON.stringify({packageDirectories: [{path: 'force-app'}], sourceApiVersion: '67.0'}));
  write('force-app/main/default/classes/Smoke.cls', 'public class Smoke {}');
  write('force-app/main/default/flows/Active_Flow.flow-meta.xml', '<Flow/>');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'base');
  git('tag', 'base');
  git('rm', '--quiet', 'force-app/main/default/flows/Active_Flow.flow-meta.xml');
  git('commit', '--quiet', '-m', 'head');
});

after(() => rmSync(root, {recursive: true, force: true}));

/**
 * Starts a script the way the action's step does.
 *
 * @param {object} inputs Environment of this run's own
 * @param {object} [scenario] How the org and Malyavi behave; see fixtures/network.mjs
 * @param {string} [script] Which script
 * @return {{ child: object, done: Promise<object>, log: () => object[] }} The process, what it left behind, and the requests so far
 */
function start(inputs, scenario = {}, script = SCRIPT) {
  const dir = mkdtempSync(join(root, 'run-'));
  const file = (name) => join(dir, name);
  const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '');
  const log = () => read('log').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  writeFileSync(file('event.json'), JSON.stringify({pull_request: {number: 7, head: {sha: 'a'.repeat(40)}}}));

  const child = spawn(process.execPath, ['--import', pathToFileURL(join(FIXTURES, 'network.mjs')).href, script], {
    cwd: repo,
    env: {
      PATH: [join(FIXTURES, 'bin'), process.env.PATH].join(delimiter),
      HOME: dir,
      RUNNER_TEMP: dir,
      GITHUB_REPOSITORY: 'octocat/hello-world',
      GITHUB_TOKEN: 'github-token',
      GITHUB_EVENT_PATH: file('event.json'),
      GITHUB_OUTPUT: file('output'),
      GITHUB_ENV: file('env'),
      GITHUB_STEP_SUMMARY: file('summary'),
      FAKE_LOG: file('log'),
      FAKE_SCENARIO: JSON.stringify(scenario),
      INPUT_BASE_SHA: 'base',
      INPUT_INSTALL_TOOLCHAIN: 'false',
      INPUT_SKIP_IF_SUPERSEDED: 'false',
      INPUT_ENVIRONMENT: 'main',
      INPUT_RECORD_VALIDATION: 'true',
      INPUT_JSON_REPORT: file('report.json'),
      ...inputs
    }
  });
  let printed = '';
  child.stdout.on('data', (chunk) => {
    printed += chunk;
  });
  child.stderr.on('data', (chunk) => {
    printed += chunk;
  });
  const done = new Promise((settle) => child.on('close', (code) => settle({
    code,
    printed,
    log: log(),
    outputs: Object.fromEntries([...read('output').matchAll(/^(.+?)<<(ghadelimiter_.+)\n([\s\S]*?)\n\2$/gm)]
      .map(([, name, , value]) => [name, value])),
    summary: read('summary'),
    env: read('env'),
    report: read('report.json') && JSON.parse(read('report.json'))
  })));
  return {child, done, log};
}

const run = (...args) => start(...args).done;
const comments = ({log}) => log.filter((entry) => entry.github?.endsWith('/comments')).map((entry) => entry.body.body);
const toOrg = ({log}, method) => log.filter((entry) => entry.salesforce?.startsWith(method));
const cli = ({log}) => log.filter((entry) => entry.sf).map((entry) => entry.sf.slice(0, 3).join(' '));

/** The record a run wrote, less the moment it was written. */
const record = ({log}) => {
  const tag = log.find((entry) => entry.github === 'POST /git/tags')?.body;
  return tag && {...tag, message: {...JSON.parse(tag.message), validatedAt: null}};
};

/** The outputs, less the one path that names this run's own directory. */
const outputs = ({outputs: all}) => ({...all, 'json-report-path': null});

describe('a validation, with a credential and through Malyavi', () => {
  it('passes with the same comment, outputs, summary, report and record', async () => {
    const [key, malyavi] = await Promise.all([run(WITH_KEY), run(THROUGH_MALYAVI)]);
    assert.equal(key.code, 0, key.printed);
    assert.equal(malyavi.code, 0, malyavi.printed);
    assert.equal(key.outputs.outcome, 'passed');
    assert.equal(key.outputs.deletions, '3', 'One class and two flow versions; the class already gone is dropped.');
    assert.equal(key.outputs['deploy-id'], DEPLOY_ID);
    assert.equal(comments(key).length, 1);
    assert.ok(record(key));

    assert.deepEqual(comments(malyavi), comments(key));
    assert.deepEqual(outputs(malyavi), outputs(key));
    assert.deepEqual(record(malyavi), record(key));
    assert.deepEqual(malyavi.report, key.report);
    assert.equal(malyavi.summary, key.summary);
  });

  it('fails with the same comment, outputs and structured failures', async () => {
    const [key, malyavi] = await Promise.all([
      run(WITH_KEY, {result: 'failed'}),
      run(THROUGH_MALYAVI, {result: 'failed'})
    ]);
    assert.equal(key.code, 1);
    assert.equal(malyavi.code, 1);
    assert.equal(key.outputs.outcome, 'failed');
    assert.equal(key.outputs['component-failures'], '1');

    assert.deepEqual(comments(malyavi), comments(key));
    assert.deepEqual(outputs(malyavi), outputs(key));
    assert.equal(record(malyavi), undefined);
    // `message` aside: with a credential it is the end of the CLI's transcript.
    assert.deepEqual({...malyavi.report, message: null}, {...key.report, message: null});
    assert.equal(malyavi.report.message, null);
    assert.match(malyavi.summary, /ApexClass Smoke \(3:9\): Variable does not exist: x/);
  });

  it('reports source the CLI refuses with the CLI\'s own error, though nothing was sent', async () => {
    const result = await run(THROUGH_MALYAVI, {convertFails: true});
    assert.equal(result.code, 1);
    assert.match(result.report.message, /^Error \(TypeInferenceError\)/);
    assert.equal('refusal' in result.report, false, 'A failure of the changes is not a refusal.');
    assert.deepEqual(toOrg(result, 'POST'), []);
  });
});

describe('what a run through Malyavi sends', () => {
  it('sends the package check-only, with the deletions the org still has', async () => {
    const result = await run(THROUGH_MALYAVI);
    const [sent, ...more] = toOrg(result, 'POST');
    assert.deepEqual(more, []);
    assert.deepEqual(sent.options, {
      rollbackOnError: true, ignoreWarnings: false, singlePackage: true, testLevel: 'RunLocalTests', checkOnly: true
    });
    assert.ok(sent.files.includes('package.xml'));
    assert.ok(sent.files.includes('classes/Smoke.cls'));
    assert.ok(sent.files.includes('destructiveChangesPost.xml'));
    assert.equal(result.outputs.deletions, '3', 'One class and two flow versions; the class already gone is dropped.');
  });

  it('leaves the CLI only the work that needs no org, with none of the job\'s secrets', async () => {
    const result = await run(THROUGH_MALYAVI);
    assert.deepEqual(cli(result), ['sgd source delta', 'project convert source']);
    const calls = result.log.filter((entry) => entry.sf);
    assert.deepEqual(calls.flatMap((entry) => entry.holds), []);
    assert.equal(calls.at(-1).replaces, 'true', 'The project\'s replacements apply, as in a deployment of source.');

    const withKey = await run(WITH_KEY);
    assert.ok(withKey.log.find((entry) => entry.sf).holds.includes('GITHUB_TOKEN'), 'A run with a credential is as it was.');
  });

  it('uses each proof once, a new one for every reading, each asked for with an identity token of its own', async () => {
    const result = await run(THROUGH_MALYAVI, {runs: 4});
    const proofs = result.log.filter((entry) => entry.salesforce).map((entry) => entry.proof);
    assert.ok(proofs.length >= 6);
    assert.equal(new Set(proofs).size, proofs.length);
    const asks = result.log.filter((entry) => entry.malyavi);
    assert.equal(result.log.filter((entry) => entry.identity === MALYAVI_URL).length, asks.length);
    assert.ok(asks.every((entry) => entry.malyavi === 'malyavi.example'));
  });

  it('builds the package before it asks for the proof', async () => {
    const {log} = await run(THROUGH_MALYAVI);
    const built = log.findIndex((entry) => entry.sf?.[1] === 'convert');
    const asked = log.findIndex((entry) => entry.ask?.operation === 'start');
    assert.ok(built >= 0 && built < asked);
  });

  it('prints the access token nowhere but to have it masked, and never logs out', async () => {
    const result = await run(THROUGH_MALYAVI, {salesforce: {status: [500]}});
    const lines = result.printed.split('\n').filter((line) => line.includes(ACCESS_TOKEN));
    assert.ok(lines.length > 0);
    assert.ok(lines.every((line) => line === `::add-mask::${ACCESS_TOKEN}`), lines.join('\n'));
    assert.equal(cli(result).some((command) => /logout|login/.test(command)), false);
    assert.equal(`${result.summary}${result.env}`.includes(ACCESS_TOKEN), false);
  });

  it('keeps an org\'s message from being read as a workflow command', async () => {
    const {printed} = await run(THROUGH_MALYAVI, {result: 'failed'});
    const token = printed.match(/^::stop-commands::(.+)$/m)[1];
    const quoted = printed.slice(printed.indexOf('::stop-commands::'), printed.indexOf(`\n::${token}::`));
    assert.match(quoted, /::error::Assertion Failed/);
  });

  it('sends a manifest that names nothing beside a change that only deletes', async () => {
    const result = await run(THROUGH_MALYAVI, {onlyDeletions: true});
    assert.equal(result.code, 0, result.printed);
    const [sent] = toOrg(result, 'POST');
    assert.ok(sent.files.includes('destructiveChangesPost.xml'));
    assert.ok(sent.files.includes('package.xml'));
  });
});

describe('a run Malyavi or Salesforce turns down', () => {
  const NOT_REGISTERED = {
    status: 403,
    error: 'repository_not_registered',
    message: 'This repository is not registered to deploy to this Salesforce org.'
  };

  it('fails with Malyavi\'s sentence, asked once, on the pull request and in the report', async () => {
    const result = await run(THROUGH_MALYAVI, {refuse: {components: NOT_REGISTERED}});
    assert.equal(result.code, 1);
    assert.equal(result.outputs.outcome, 'failed');
    assert.ok(result.printed.includes(`::error::${NOT_REGISTERED.message}\n`));
    assert.ok(comments(result)[0].includes(NOT_REGISTERED.message));
    assert.equal(result.report.message, NOT_REGISTERED.message);
    assert.equal(result.report.refusal, NOT_REGISTERED.error);
    assert.equal(result.log.filter((entry) => entry.malyavi).length, 1);
    assert.equal(cli(result).includes('project convert source'), false, 'Nothing is built for a run that is turned down.');
  });

  it('stops at once when the permission is taken back while it is being followed', async () => {
    const stopped = {
      status: 403,
      error: 'deployments_stopped',
      message: 'Malyavi has stopped deployments to this org.'
    };
    const result = await run(THROUGH_MALYAVI, {refuse: {status: stopped}});
    assert.equal(result.log.filter((entry) => entry.ask?.operation === 'status').length, 1);
    assert.equal(toOrg(result, 'PATCH').length, 1, 'The validation nobody can follow is cancelled.');
    assert.equal(result.report.message, stopped.message);
    assert.equal(result.report.refusal, stopped.error);
  });

  it('keeps the deletions when the org could not be asked about them', async () => {
    const unknown = {status: 502, error: 'lookup_refused', message: 'Salesforce did not answer what this org holds.'};
    const result = await run(THROUGH_MALYAVI, {refuse: {components: unknown, flow_versions: unknown}});
    assert.equal(result.code, 0, result.printed);
    assert.equal(result.outputs.deletions, '3', 'As the delta listed them: two classes and a flow.');
  });

  it('asks for a new proof when one has expired', async () => {
    const result = await run(THROUGH_MALYAVI, {salesforce: {start: [401]}});
    assert.equal(result.code, 0, result.printed);
    const asks = result.log.filter((entry) => entry.ask?.operation === 'start').map((entry) => entry.ask);
    assert.deepEqual(asks.map((ask) => ask.token_refused), [undefined, true]);
    const [first, second] = toOrg(result, 'POST');
    assert.notEqual(first.proof, second.proof);
    assert.equal(second.options.checkOnly, true);
  });

  it('rides out a connection lost while it is being followed, with a new proof for each try', async () => {
    const result = await run(THROUGH_MALYAVI, {salesforce: {status: ['lost', 'lost']}});
    assert.equal(result.code, 0, result.printed);
    assert.equal(result.outputs.outcome, 'passed');
    const reads = toOrg(result, 'GET').map((entry) => entry.proof);
    assert.equal(new Set(reads).size, reads.length);
  });

  it('does not send the package twice when the connection was lost under it', async () => {
    const result = await run(THROUGH_MALYAVI, {salesforce: {start: ['lost']}});
    assert.equal(result.code, 1);
    assert.equal(toOrg(result, 'POST').length, 1);
    assert.match(result.report.message, /may still run there/);
  });

  it('refuses a job without the identity permission before it asks anybody', async () => {
    const {INPUT_MALYAVI_ORG_ID, INPUT_MALYAVI_URL} = THROUGH_MALYAVI;
    const result = await run({INPUT_MALYAVI_ORG_ID, INPUT_MALYAVI_URL});
    assert.equal(result.code, 1);
    assert.match(result.report.message, /id-token: write/);
    assert.equal(result.log.some((entry) => entry.malyavi || entry.salesforce), false);
  });

  it('refuses a wrong address or org id before it asks GitHub for a token, and reports it as a refusal', async () => {
    const wrong = [
      [{INPUT_MALYAVI_URL: ''}, 'malyavi_url_invalid', /^The `malyavi-url` input is required/],
      [{INPUT_MALYAVI_URL: 'http://malyavi.example'}, 'malyavi_url_invalid', /^The `malyavi-url` input must be/],
      [{INPUT_MALYAVI_URL: `${MALYAVI_URL}/`}, 'malyavi_url_invalid', /^The `malyavi-url` input must be/],
      [{INPUT_MALYAVI_ORG_ID: ''}, 'malyavi_org_id_invalid', /^The `malyavi-org-id` input is required/],
      [{INPUT_MALYAVI_ORG_ID: '00D'}, 'malyavi_org_id_invalid', /^The `malyavi-org-id` input must be/]
    ];
    for (const [inputs, refusal, message] of wrong) {
      const result = await run({...THROUGH_MALYAVI, ...inputs});
      assert.equal(result.code, 1);
      assert.equal(result.outputs.outcome, 'failed');
      assert.equal(result.report.refusal, refusal);
      assert.match(result.report.message, message);
      assert.ok(result.printed.includes(`::error::${result.report.message}\n`));
      assert.ok(result.summary.includes(result.report.message));
      assert.ok(comments(result)[0].includes(result.report.message));
      assert.equal(result.log.some((entry) => entry.identity || entry.malyavi || entry.salesforce), false);
    }
  });

  it('writes that report where any other run would, under the working directory', async () => {
    const result = await run({
      ...THROUGH_MALYAVI, INPUT_MALYAVI_URL: '', INPUT_WORKING_DIRECTORY: 'force-app', INPUT_JSON_REPORT: 'refused.json'
    });
    const path = join(repo, 'force-app/refused.json');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).refusal, 'malyavi_url_invalid');
    assert.equal(result.outputs['json-report-path'], 'refused.json');
    rmSync(path);
  });

  it('leaves a run with a credential of its own as it was: no report of a wrong input', async () => {
    const result = await run({...WITH_KEY, INPUT_TEST_LEVEL: 'Nonsense'});
    assert.equal(result.code, 1);
    assert.equal(result.report, '');
  });

  it('stops at a redirect, with nothing sent on or to the org', async () => {
    const result = await run(THROUGH_MALYAVI, {redirect: 'https://elsewhere.example/v1/deployments/requests'});
    assert.equal(result.code, 1);
    assert.equal(result.report.refusal, 'redirected');
    assert.deepEqual(result.log.filter((entry) => entry.malyavi).map((entry) => entry.malyavi), ['malyavi.example']);
    assert.equal(result.log.some((entry) => entry.salesforce), false);
  });

  it('sends no package and no token to an org address that is not Salesforce\'s', async () => {
    const result = await run(THROUGH_MALYAVI, {orgUrl: 'https://elsewhere.example'});
    assert.equal(result.code, 1);
    assert.equal(result.report.refusal, 'org_address_refused');
    assert.equal(result.log.filter((entry) => entry.ask?.operation === 'start').length, 1);
    assert.equal(result.log.some((entry) => entry.salesforce), false);
  });
});

describe('a cancelled run through Malyavi', () => {
  const CANCELLED = {deployResult: {status: 'Canceling'}};

  it('cancels the validation in the org when the script is stopped', async () => {
    const running = start(THROUGH_MALYAVI, {runs: -1});
    while (running.child.exitCode === null && !running.log().some((entry) => entry.salesforce?.startsWith('GET'))) {
      await new Promise((settle) => setTimeout(settle, 20));
    }
    running.child.kill('SIGTERM');
    const result = await running.done;
    assert.equal(result.code, 1);
    const [cancel] = toOrg(result, 'PATCH');
    assert.ok(cancel.salesforce.endsWith(`/${DEPLOY_ID}`));
    assert.deepEqual(cancel.body, CANCELLED);
  });

  it('cancels it from the cleanup step when the script never got to, whatever `logout` says', async () => {
    const result = await run(
      {...THROUGH_MALYAVI, INPUT_LOGOUT: 'false', STATE_activeJobId: DEPLOY_ID}, {}, CLEANUP
    );
    assert.equal(result.code, 0);
    assert.deepEqual(toOrg(result, 'PATCH')[0].body, CANCELLED);
  });

  it('has nothing to do in the cleanup step after a run that finished', async () => {
    const result = await run(THROUGH_MALYAVI, {}, CLEANUP);
    assert.equal(result.code, 0);
    assert.deepEqual(result.log, []);
  });

  it('leaves a cancellation that failed on record, for the cleanup step', async () => {
    const running = await run({...THROUGH_MALYAVI, INPUT_WAIT_MINUTES: '0'}, {
      salesforce: {cancel: [500, 500]},
      runs: -1
    });
    assert.equal(running.code, 1);
    const lines = running.env.split('\n');
    assert.equal(lines[lines.findLastIndex((line) => line.startsWith('STATE_activeJobId')) + 1], DEPLOY_ID);
  });
});
