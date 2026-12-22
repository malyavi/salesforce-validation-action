import {afterEach, describe, it}                                                  from 'node:test';
import {fileURLToPath}                                                            from 'node:url';
import assert                                                                     from 'node:assert/strict';
import {ConfigError}                                                              from '../lib/inputs.mjs';
import {resolveConfig, resolveCredentials, resolveMalyavi, TEST_LEVELS, treeList} from '../lib/config.mjs';
import {cliFailureMessage, deployFailureDetail, deployIdFrom, toPem}              from '../lib/salesforce.mjs';
import {versioned}                                                                from '../lib/toolchain.mjs';
import {isEmpty, resolveRange, resolveScope}                                      from '../lib/delta.mjs';

/**
 * Everything the action decides before it touches an org — which is where a
 * caller's mistake should be caught, since the alternative is a Salesforce
 * error message that names none of these inputs.
 */

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('INPUT_')) {
      delete process.env[key];
    }
  }
  delete process.env.GITHUB_BASE_REF;
  delete process.env.GITHUB_EVENT_NAME;
  delete process.env.GITHUB_EVENT_PATH;
});

const withJwt = () => {
  process.env.INPUT_JWT_KEY = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
  process.env.INPUT_USERNAME = 'ci@example.com';
  process.env.INPUT_CLIENT_ID = '3MVG9abc';
};

describe('resolveConfig and the deployment anchor', () => {
  it('refuses diff-from-anchor without an environment to name the tag', async () => {
    withJwt();
    process.env.INPUT_DIFF_FROM_ANCHOR = 'true';
    await assert.rejects(() => resolveConfig(), /`diff-from-anchor`.*`environment`/s);
  });

  it('is on by default when an environment names the tag', async () => {
    withJwt();
    process.env.INPUT_ENVIRONMENT = 'main';
    const config = await resolveConfig();
    assert.equal(config.diffFromAnchor, true);
    assert.equal(config.anchorTagPrefix, 'ci/deployed');
  });

  it('stays off without an environment unless asked for outright', async () => {
    withJwt();
    const config = await resolveConfig();
    assert.equal(config.diffFromAnchor, false);
  });

  it('can be turned off', async () => {
    withJwt();
    process.env.INPUT_ENVIRONMENT = 'main';
    process.env.INPUT_DIFF_FROM_ANCHOR = 'false';
    const config = await resolveConfig();
    assert.equal(config.diffFromAnchor, false);
  });
});

describe('resolveCredentials', () => {
  it('reads the JWT bearer flow', () => {
    withJwt();
    const credentials = resolveCredentials('target');
    assert.equal(credentials.username, 'ci@example.com');
    assert.equal(credentials.instanceUrl, 'https://login.salesforce.com');
    assert.match(credentials.keyPath, /sf-auth-target\.key$/);
  });

  it('takes an sfdx auth URL instead, and asks for nothing else', () => {
    process.env.INPUT_AUTH_URL = 'force://PlatformCLI::token@example.my.salesforce.com';
    const credentials = resolveCredentials('target');
    assert.match(credentials.authUrl, /^force:\/\//);
    assert.equal(credentials.jwtKey, '');
  });

  it('names every missing input rather than failing at the login', () => {
    process.env.INPUT_USERNAME = 'ci@example.com';
    assert.throws(() => resolveCredentials('target'), (thrown) => {
      assert.ok(thrown instanceof ConfigError);
      assert.match(thrown.message, /`jwt-key`/);
      assert.match(thrown.message, /`client-id`/);
      assert.equal(thrown.message.includes('`username`'), false);
      assert.match(thrown.message, /auth-url/, 'The other way in is offered.');
      return true;
    });
  });

  it('keeps a key file per alias, so two orgs in one job do not share one', () => {
    withJwt();
    assert.notEqual(resolveCredentials('a').keyPath, resolveCredentials('b').keyPath);
  });
});

describe('resolveConfig', () => {
  it('defaults to a delta of force-app with the org\'s local tests', async () => {
    withJwt();
    const config = await resolveConfig();
    assert.deepEqual(config.sourceDirs, ['force-app']);
    assert.deepEqual(config.extraDirs, []);
    assert.equal(config.delta, true);
    assert.equal(config.testLevel, 'RunLocalTests');
    assert.equal(config.waitMinutes, 30);
    assert.equal(config.destructive, 'post');
    assert.equal(config.pruneDestructive, true);
    assert.equal(config.section, 'validation');
  });

  it('refuses a test level the Metadata API does not have', async () => {
    withJwt();
    process.env.INPUT_TEST_LEVEL = 'RunSomeTests';
    await assert.rejects(() => resolveConfig(), (thrown) => {
      assert.match(thrown.message, /Unknown `test-level` "RunSomeTests"/);
      for (const level of TEST_LEVELS) {
        assert.match(thrown.message, new RegExp(level));
      }
      return true;
    });
  });

  it('refuses RunSpecifiedTests with no tests named', async () => {
    withJwt();
    process.env.INPUT_TEST_LEVEL = 'RunSpecifiedTests';
    await assert.rejects(() => resolveConfig(), /needs the `tests` input/);
  });

  it('refuses an unknown destructive-changes value', async () => {
    withJwt();
    process.env.INPUT_DESTRUCTIVE_CHANGES = 'after';
    await assert.rejects(() => resolveConfig(), /expected post, pre or ignore/);
  });

  it('reads the status every thirty seconds unless told otherwise', async () => {
    withJwt();
    assert.equal((await resolveConfig()).pollInterval, 30);
    process.env.INPUT_POLL_INTERVAL = '60';
    assert.equal((await resolveConfig()).pollInterval, 60);
  });

  it('refuses a poll interval short enough to spend the org\'s API allowance', async () => {
    withJwt();
    process.env.INPUT_POLL_INTERVAL = '1';
    await assert.rejects(() => resolveConfig(), /`poll-interval` input must be at least 5 seconds, not 1/);
  });

  it('reads the API version out of sfdx-project.json when the caller names none', async () => {
    withJwt();
    process.env.INPUT_WORKING_DIRECTORY = 'test/fixtures/project';
    assert.equal((await resolveConfig()).apiVersion, '67.0');
  });

  it('prefers an explicit api-version over the project file', async () => {
    withJwt();
    process.env.INPUT_WORKING_DIRECTORY = 'test/fixtures/project';
    process.env.INPUT_API_VERSION = '62.0';
    assert.equal((await resolveConfig()).apiVersion, '62.0');
  });

  it('is empty rather than wrong when there is no project file', async () => {
    withJwt();
    assert.equal((await resolveConfig()).apiVersion, '');
  });
});

describe('treeList', () => {
  it('reads as a sentence for one directory and for several', () => {
    assert.equal(treeList({sourceDirs: ['force-app'], extraDirs: []}, 'or'), '`force-app/`');
    assert.equal(
      treeList({sourceDirs: ['force-app'], extraDirs: ['unpackaged-setup', 'unpackaged-samples']}, 'or'),
      '`force-app/`, `unpackaged-setup/` or `unpackaged-samples/`'
    );
  });

  it('covers a repository with several package directories', () => {
    assert.equal(treeList({
      sourceDirs: ['force-app', 'malyavi-app'],
      extraDirs: []
    }, 'and'), '`force-app/` and `malyavi-app/`');
  });
});

describe('toPem', () => {
  it('passes a PEM through, adding the trailing newline the CLI wants', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
    assert.equal(toPem(pem), `${pem}\n`);
  });

  it('decodes a base64-encoded PEM, which is how a key is often pasted into a secret', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n';
    assert.equal(toPem(Buffer.from(pem).toString('base64')), pem);
  });

  it('refuses anything that is not a key, naming the input', () => {
    assert.throws(() => toPem('not a key at all'), (thrown) => {
      assert.ok(thrown instanceof ConfigError);
      assert.match(thrown.message, /`jwt-key`/);
      return true;
    });
  });
});

describe('deployIdFrom', () => {
  it('reads the deploy id out of the CLI output', () => {
    assert.equal(deployIdFrom('Deploy ID: 0AfXX00000ABCDEFGH\n'), '0AfXX00000ABCDEFGH');
  });

  it('takes the last one, since the CLI prints it as it starts and again as it ends', () => {
    assert.equal(
      deployIdFrom('Deploy ID: 0AfXX00000AAAAAAAA\n…\nDeploy ID: 0AfXX00000BBBBBBBB\n'),
      '0AfXX00000BBBBBBBB'
    );
  });

  it('is undefined when the output has none, rather than an empty string', () => {
    assert.equal(deployIdFrom('nothing here'), undefined);
    assert.equal(deployIdFrom(undefined), undefined);
  });
});

describe('versioned', () => {
  it('pins a version and treats latest as no pin', () => {
    assert.equal(versioned('@salesforce/cli', '2.75.6'), '@salesforce/cli@2.75.6');
    assert.equal(versioned('@salesforce/cli', 'latest'), '@salesforce/cli@latest');
    assert.equal(versioned('@salesforce/cli', ''), '@salesforce/cli@latest');
  });
});

describe('resolveConfig under merge-queue', () => {
  const mergeGroupEvent = fileURLToPath(new URL('./fixtures/merge-group-event.json', import.meta.url));

  it('changes nothing when it is off, whatever the event', async () => {
    withJwt();
    process.env.INPUT_RECORD_VALIDATION = 'true';
    for (const event of ['pull_request', 'merge_group']) {
      process.env.GITHUB_EVENT_NAME = event;
      const config = await resolveConfig();
      assert.equal(config.stage, '');
      assert.equal(config.testLevel, 'RunLocalTests');
      assert.equal(config.recordValidation, true);
      assert.equal(config.queueBaseRef, '');
    }
  });

  it('validates a pull request with the relevant tests and never records it', async () => {
    withJwt();
    process.env.INPUT_MERGE_QUEUE = 'true';
    process.env.INPUT_RECORD_VALIDATION = 'true';
    process.env.INPUT_TEST_LEVEL = 'RunSpecifiedTests';
    process.env.INPUT_TESTS = 'AccountTest';
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    const config = await resolveConfig();
    assert.equal(config.stage, 'pull-request');
    assert.equal(config.testLevel, 'RunRelevantTests');
    assert.deepEqual(config.tests, []);
    assert.equal(config.recordValidation, false);
  });

  it('leaves a pull request that asked for no tests without any', async () => {
    withJwt();
    process.env.INPUT_MERGE_QUEUE = 'true';
    process.env.INPUT_TEST_LEVEL = 'NoTestRun';
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    assert.equal((await resolveConfig()).testLevel, 'NoTestRun');
  });

  it('validates a pull request at the level the caller names instead', async () => {
    withJwt();
    process.env.INPUT_MERGE_QUEUE = 'true';
    process.env.INPUT_PULL_REQUEST_TEST_LEVEL = 'RunSpecifiedTests';
    process.env.INPUT_TESTS = 'AccountTest';
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    const config = await resolveConfig();
    assert.equal(config.testLevel, 'RunSpecifiedTests');
    assert.deepEqual(config.tests, ['AccountTest']);
    assert.equal(config.recordValidation, false);
  });

  it('refuses a pull request level that is not one, or that names no tests', async () => {
    withJwt();
    process.env.INPUT_MERGE_QUEUE = 'true';
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    process.env.INPUT_PULL_REQUEST_TEST_LEVEL = 'RunSomeTests';
    await assert.rejects(() => resolveConfig(), /Unknown `pull-request-test-level` "RunSomeTests"/);
    process.env.INPUT_PULL_REQUEST_TEST_LEVEL = 'RunSpecifiedTests';
    await assert.rejects(() => resolveConfig(), /`pull-request-test-level: RunSpecifiedTests` needs the `tests` input/);
  });

  it('does not read the pull request level on a merge group, or with the queue off', async () => {
    withJwt();
    process.env.INPUT_PULL_REQUEST_TEST_LEVEL = 'RunSomeTests';
    assert.equal((await resolveConfig()).testLevel, 'RunLocalTests');
    process.env.INPUT_MERGE_QUEUE = 'true';
    process.env.GITHUB_EVENT_NAME = 'merge_group';
    assert.equal((await resolveConfig()).testLevel, 'RunLocalTests');
  });

  it('gives a merge group the configured level, the record and its base branch', async () => {
    withJwt();
    process.env.INPUT_MERGE_QUEUE = 'true';
    process.env.INPUT_RECORD_VALIDATION = 'true';
    process.env.GITHUB_EVENT_NAME = 'merge_group';
    process.env.GITHUB_EVENT_PATH = mergeGroupEvent;
    const config = await resolveConfig();
    assert.equal(config.stage, 'queue');
    assert.equal(config.testLevel, 'RunLocalTests');
    assert.equal(config.recordValidation, true);
    assert.equal(config.queueBaseRef, 'main');
  });

  it('still resolves a merge group whose payload cannot be read', async () => {
    withJwt();
    process.env.INPUT_MERGE_QUEUE = 'true';
    process.env.GITHUB_EVENT_NAME = 'merge_group';
    const config = await resolveConfig();
    assert.equal(config.stage, 'queue');
    assert.equal(config.queueBaseRef, '');
  });
});

describe('resolveRange', () => {
  it('takes an explicit base and says so', async () => {
    const range = await resolveRange({baseSha: 'abc123', headSha: ''});
    assert.equal(range.baseSha, 'abc123');
    assert.equal(range.headSha, 'HEAD');
    assert.match(range.baseSource, /`base-sha`/);
  });

  it('diffs up to HEAD rather than to GITHUB_SHA', async () => {
    // On a pull request GITHUB_SHA is the merge commit, and a caller who set
    // `ref:` on the checkout has something else again; HEAD is what is there.
    process.env.GITHUB_SHA = 'f'.repeat(40);
    const range = await resolveRange({baseSha: 'abc123', headSha: ''});
    assert.equal(range.headSha, 'HEAD');
    delete process.env.GITHUB_SHA;
  });

  it('refuses with advice when there is no base and no event to read one from', async () => {
    await assert.rejects(() => resolveRange({baseSha: '', headSha: ''}), (thrown) => {
      assert.ok(thrown instanceof ConfigError);
      assert.match(thrown.message, /pass `base-sha`/);
      assert.match(thrown.message, /github\.event\.before/);
      return true;
    });
  });
});

describe('resolveRange from the merge base', () => {
  const answering = (asked) => async (base, head) => {
    asked.push([base, head]);
    return {merge_base_commit: {sha: 'm1'}};
  };

  it('asks the API about the commit checked out, not about HEAD', async () => {
    // To the API `HEAD` is the default branch, whatever is checked out here.
    process.env.GITHUB_BASE_REF = 'release';
    const asked = [];
    const range = await resolveRange(
      {baseSha: '', headSha: ''},
      {commit: async () => 'c0ffee', compare: answering(asked)}
    );
    assert.deepEqual(asked, [['release', 'c0ffee']]);
    assert.equal(range.baseSha, 'm1');
    assert.equal(range.headSha, 'HEAD');
  });

  it('falls back to the ref as given when git cannot resolve it', async () => {
    process.env.GITHUB_BASE_REF = 'main';
    const asked = [];
    await resolveRange({baseSha: '', headSha: 'abc123'}, {commit: async () => null, compare: answering(asked)});
    assert.deepEqual(asked, [['main', 'abc123']]);
  });

  it('diffs a merge group from the branch its payload names', async () => {
    const asked = [];
    const range = await resolveRange(
      {baseSha: '', headSha: '', queueBaseRef: 'release'},
      {commit: async () => 'c0ffee', compare: answering(asked)}
    );
    assert.deepEqual(asked, [['release', 'c0ffee']]);
    assert.match(range.baseSource, /merge base with release/);
  });
});

describe('resolveRange from the deployment anchor', () => {
  const base = {baseSha: '', headSha: '', diffFromAnchor: true, environment: 'main'};
  const at = (sha, type = 'commit') => async () => ({sha, type});
  const holds = (answer) => async () => answer;

  it('diffs from the anchor when the head contains it', async () => {
    const range = await resolveRange(base, {readAnchor: at('a1'), contains: holds(true)});
    assert.equal(range.baseSha, 'a1');
    assert.match(range.baseSource, /ci\/deployed\/main/);
  });

  it('reads the tag the deploy action moves, named by the prefix and the environment', async () => {
    let asked = '';
    await resolveRange(
      {...base, environment: 'staging', anchorTagPrefix: 'ci/live'},
      {
        readAnchor: async (tag) => {
          asked = tag;
          return {sha: 'a1', type: 'commit'};
        }, contains: holds(true)
      }
    );
    assert.equal(asked, 'ci/live/staging');
  });

  it('lets an explicit base win over the anchor', async () => {
    const range = await resolveRange({...base, baseSha: 'abc123'}, {readAnchor: at('a1'), contains: holds(true)});
    assert.equal(range.baseSha, 'abc123');
  });

  it('does not look at the anchor unless asked', async () => {
    const range = await resolveRange(
      {...base, diffFromAnchor: false, baseSha: 'abc123'},
      {readAnchor: async () => assert.fail('The tag was read.'), contains: holds(true)}
    );
    assert.equal(range.baseSha, 'abc123');
  });

  it('falls back to the merge base when there is no tag, the tag is not a commit, or the head lacks it', async () => {
    for (const seams of [
      {readAnchor: async () => null, contains: holds(true)},
      {readAnchor: at('t1', 'tag'), contains: holds(true)},
      {readAnchor: at('a1'), contains: holds(false)}
    ]) {
      // With no event to read a merge base from, the fallback is the refusal that asks for `base-sha`:
      // reaching it shows the anchor was passed over.
      await assert.rejects(() => resolveRange(base, seams), /pass `base-sha`/);
    }
  });
});

describe('isEmpty', () => {
  const empty = {isEmpty: true};
  const full = {isEmpty: false};

  it('is true only when nothing at all changed', () => {
    assert.equal(isEmpty({package: empty, destructive: empty, extraChanged: false}), true);
    assert.equal(isEmpty({package: full, destructive: empty, extraChanged: false}), false);
    assert.equal(isEmpty({package: empty, destructive: full, extraChanged: false}), false);
    assert.equal(isEmpty({package: empty, destructive: empty, extraChanged: true}), false);
  });
});

describe('resolveScope', () => {
  const config = {delta: true, destructive: 'post', sourceDirs: ['force-app'], extraDirs: []};
  const delta = {
    package: {path: '.delta/package/package.xml', isEmpty: false},
    destructive: {path: '.delta/destructiveChanges/destructiveChanges.xml', isEmpty: false},
    extraChanged: false
  };

  it('hands over the manifest with the deletions attached after it', async () => {
    const scope = await resolveScope(delta, config);
    assert.deepEqual(scope.args, [
      '--manifest', '.delta/package/package.xml',
      '--post-destructive-changes', '.delta/destructiveChanges/destructiveChanges.xml'
    ]);
    assert.equal(scope.label, 'the delta');
  });

  it('applies the deletions first when asked to', async () => {
    const scope = await resolveScope(delta, {...config, destructive: 'pre'});
    assert.ok(scope.args.includes('--pre-destructive-changes'));
  });

  it('leaves the deletions out entirely when asked to', async () => {
    const scope = await resolveScope(delta, {...config, destructive: 'ignore'});
    assert.deepEqual(scope.args, ['--manifest', '.delta/package/package.xml']);
  });

  it('passes the manifest alone when there is nothing to delete', async () => {
    const scope = await resolveScope({...delta, destructive: {path: 'x', isEmpty: true}}, config);
    assert.deepEqual(scope.args, ['--manifest', '.delta/package/package.xml']);
  });

  it('validates every directory in full when the delta is off', async () => {
    const scope = await resolveScope(delta, {...config, delta: false, extraDirs: ['unpackaged-setup']});
    assert.deepEqual(scope.args, ['--source-dir', 'force-app', '--source-dir', 'unpackaged-setup']);
    assert.match(scope.label, /in full/);
  });

  it('names every package directory in the full scope, not just the first', async () => {
    const scope = await resolveScope(delta, {...config, delta: false, sourceDirs: ['force-app', 'malyavi-app']});
    assert.deepEqual(scope.args, ['--source-dir', 'force-app', '--source-dir', 'malyavi-app']);
  });
});

describe('deployFailureDetail', () => {
  const failedReport = {
    status: 1,
    message: 'Deploy failed.',
    result: {
      success: false,
      details: {
        componentFailures: [
          {
            fullName: 'AccountService',
            componentType: 'ApexClass',
            problem: 'Variable does not exist: x',
            lineNumber: 42
          },
          {fullName: 'Account.Region__c', componentType: 'CustomField', problem: 'duplicate value found'}
        ],
        runTestResult: {
          failures: [
            {
              name: 'AccountServiceTest',
              methodName: 'insertsTheRecord',
              message: 'Assertion Failed',
              stackTrace: 'Class.AccountServiceTest'
            }
          ],
          codeCoverageWarnings: [{name: 'AccountService', message: 'Test coverage of 60% is below 75%'}]
        }
      }
    }
  };

  it('reads the component failures, the test failures and the coverage warnings', () => {
    const detail = deployFailureDetail(failedReport);
    assert.equal(detail.status, 'failed');
    assert.equal(detail.message, 'Deploy failed.');
    assert.deepEqual(detail.errors[0], {
      component: 'AccountService',
      type: 'ApexClass',
      problem: 'Variable does not exist: x',
      line: 42
    });
    assert.equal(detail.errors[1].line, null, 'A failure with no line number reports null rather than undefined.');
    assert.equal(detail.tests[0].method, 'insertsTheRecord');
    assert.deepEqual(detail.coverage, ['AccountService: Test coverage of 60% is below 75%']);
  });

  it('calls a run passed only when the CLI and the org both said so', () => {
    assert.equal(deployFailureDetail({status: 0, result: {success: true}}).status, 'passed');
    assert.equal(deployFailureDetail({status: 0, result: {success: false}}).status, 'failed');
    assert.equal(deployFailureDetail({status: 1, result: {success: true}}).status, 'failed');
  });

  it('says something rather than nothing when a failure carried no detail at all', () => {
    // A consumer of this file has to be able to report *something*, and "it
    // failed and here is nothing" is not actionable.
    assert.match(deployFailureDetail({status: 1, result: {success: false}}).message, /did not succeed/);
  });

  it('reads a missing report as a failure rather than throwing', () => {
    const detail = deployFailureDetail(null);
    assert.equal(detail.status, 'failed');
    assert.deepEqual(detail.errors, []);
  });

  it('says what the CLI said when there is no report to read', () => {
    // A run refused before the org was asked has no job: the CLI's own error is
    // the only account of it, and "did not succeed" hid it from the pipeline that
    // hands failures to whatever will fix them.
    const detail = deployFailureDetail(null, {fallbackMessage: 'Error (TypeInferenceError): Could not infer'});
    assert.equal(detail.message, 'Error (TypeInferenceError): Could not infer');
    assert.equal(
      deployFailureDetail(failedReport, {fallbackMessage: 'ignored'}).message,
      'Deploy failed.',
      'The report\'s own message wins when there is one.'
    );
    assert.equal(deployFailureDetail({status: 0, result: {success: true}}, {fallbackMessage: 'x'}).message, null);
  });

  it('caps the entries and clips a long message, since another system reads this file', () => {
    const many = Array.from({length: 40}, (unused, index) => ({
      fullName: `C${index}`,
      componentType: 'ApexClass',
      problem: 'x'.repeat(5000)
    }));
    const detail = deployFailureDetail({status: 1, result: {success: false, details: {componentFailures: many}}}, {
      maxEntries: 3,
      maxMessage: 100
    });
    assert.equal(detail.errors.length, 3);
    assert.equal(detail.errors[0].problem.length, 101, 'Clipped to the cap plus the ellipsis.');
  });

  it('leaves a coverage warning with no name readable', () => {
    const detail = deployFailureDetail({
      status: 1,
      result: {success: false, details: {runTestResult: {codeCoverageWarnings: [{message: 'Org coverage is 70%'}]}}}
    });
    assert.deepEqual(detail.coverage, ['Org coverage is 70%']);
  });
});

describe('cliFailureMessage', () => {
  const transcript = '$ sf project deploy validate --target-org validation-target --manifest package.xml\n' +
    '\tdeploy-retrieve \u001b[2m4.1.2\u001b[22m \u001b[2m(core)\u001b[22m\n' +
    '\u001b[1m\u001b[31mError (TypeInferenceError):\u001b[39m\u001b[22m force-app/main/default/emailAlerts/' +
    'New_Contact_Alert.emailAlert-meta.xml: Could not infer a metadata type\n' +
    '\u001b[2mA metadata type lookup for "New_Contact_Alert.emailAlert-meta.xml" found the following close ' +
    'matches:\u001b[22m\n' +
    '\u001b[2m- Add the type via PR.\u001b[22m\n';

  it('keeps everything from the CLI\'s error line on, without the colour codes', () => {
    // The hints follow the message on their own lines; the noise before it — the
    // command, the plugin banner — is not the failure.
    const message = cliFailureMessage(transcript);
    assert.match(message, /^Error \(TypeInferenceError\): force-app/);
    assert.match(message, /Could not infer a metadata type\nA metadata type lookup/);
    assert.match(message, /Add the type via PR\.$/);
    assert.doesNotMatch(message, /\u001b/);
  });

  it('keeps the tail of a transcript with no error line, and clips a long one', () => {
    const lines = Array.from({length: 30}, (unused, index) => `line ${index}`).join('\n');
    const message = cliFailureMessage(lines);
    assert.match(message, /^line 10\n/);
    assert.match(message, /line 29$/);
    assert.equal(cliFailureMessage(lines, 50).length, 51, 'Clipped to the cap plus the ellipsis.');
  });

  it('answers null for no transcript at all, so the report keeps its own wording', () => {
    assert.equal(cliFailureMessage(undefined), null);
    assert.equal(cliFailureMessage('   \n'), null);
  });
});

describe('resolveMalyavi', () => {
  const ORG_ID = '00Dxx0000001gERAAY';
  const ADDRESS = 'https://malyavi.example';

  it('is not in use until an org is named, whatever the address', async () => {
    withJwt();
    process.env.INPUT_MALYAVI_URL = 'http://malyavi.example';
    assert.equal((await resolveConfig()).malyavi, null);
  });

  it('needs no credential, and holds none', async () => {
    process.env.INPUT_MALYAVI_ORG_ID = ORG_ID;
    process.env.INPUT_MALYAVI_URL = ADDRESS;
    const config = await resolveConfig();
    assert.deepEqual(config.malyavi, {orgId: ORG_ID, url: ADDRESS});
    assert.equal(config.jwtKey, undefined);
  });

  it('refuses a credential beside it, rather than choosing one', () => {
    withJwt();
    process.env.INPUT_MALYAVI_ORG_ID = ORG_ID;
    assert.throws(resolveMalyavi, /not both/);
  });

  it('refuses an id that is not an org\'s', () => {
    for (const id of ['00Dxx0000001gER', '001xx0000001gERAAY', `${ORG_ID}/..`]) {
      process.env.INPUT_MALYAVI_ORG_ID = id;
      assert.throws(resolveMalyavi, /18-character/, id);
    }
  });

  it('takes an empty id beside the address as a missing one, unless there is any of a credential', () => {
    process.env.INPUT_MALYAVI_URL = ADDRESS;
    process.env.INPUT_MALYAVI_ORG_ID = ' ';
    assert.throws(resolveMalyavi, {message: /`malyavi-org-id` input is required/, refusal: 'malyavi_org_id_invalid'});
    for (const name of ['JWT_KEY', 'USERNAME', 'CLIENT_ID', 'AUTH_URL']) {
      process.env[`INPUT_${name}`] = 'given';
      assert.equal(resolveMalyavi(), null, name);
      delete process.env[`INPUT_${name}`];
    }
    delete process.env.INPUT_MALYAVI_URL;
    assert.equal(resolveMalyavi(), null, 'Neither given: a run that is missing its credential.');
  });

  it('refuses a run without an address by the input\'s name, and one a token must not go to', () => {
    process.env.INPUT_MALYAVI_ORG_ID = ORG_ID;
    assert.throws(resolveMalyavi, {name: 'ConfigError', message: /`malyavi-url` input is required/});
    const refused = [
      'http://malyavi.example', `${ADDRESS}/`, `${ADDRESS}?a=b`, `${ADDRESS}#a`, 'https://user@malyavi.example'
    ];
    for (const url of refused) {
      process.env.INPUT_MALYAVI_URL = url;
      assert.throws(resolveMalyavi, {name: 'ConfigError', message: /`malyavi-url` input must be an https address/}, url);
    }
  });

  it('is offered when no credential was given', () => {
    assert.throws(() => resolveCredentials('org'), /malyavi-org-id/);
  });
});
