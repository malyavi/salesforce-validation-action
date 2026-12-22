import {after, before, describe, it}                                  from 'node:test';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {spawnSync}                                                    from 'node:child_process';
import {tmpdir}                                                       from 'node:os';
import {join}                                                         from 'node:path';
import assert                                                         from 'node:assert/strict';

/**
 * The published workflow. Its rules are what a proof from Malyavi rests on, so
 * they are read off the file itself; and its scripts are cut out of it and run
 * as the runner runs them, over what a hostile pull request could hand them.
 */

const WORKFLOW = readFileSync('.github/workflows/validate.yml', 'utf8');
const {version} = JSON.parse(readFileSync('package.json', 'utf8'));

/** The file without its comments. */
const CODE = WORKFLOW.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');

/** One job's text, from its key to the next job's. */
const job = (name) => CODE.split(/^jobs:$/m)[1].split(/^ {2}(?=[\w-]+:$)/m).find((text) => text.startsWith(`${name}:`));

/** The text of every `run:` block. */
const runBlocks = () => [...CODE.matchAll(/^( *)run: \|\n((?:\1 {2}.*\n|\s*\n)+)/gm)].map(([, , text]) => text);

/** An inline script, as the shell hands it to Node. */
function script(marker) {
  const [, text] = WORKFLOW.match(new RegExp(`node - <<'${marker}'\\n([\\s\\S]*?)\\n {10}${marker}\\n`));
  return text.replace(/^ {10}/gm, '');
}

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'workflow-'));
});
after(() => rmSync(dir, {recursive: true, force: true}));

/** Runs an inline script in a directory of its own holding `files`. */
function runScript(marker, env, files = {}) {
  const cwd = mkdtempSync(join(dir, 'run-'));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(cwd, name), text);
  }
  const {status, stderr} = spawnSync(process.execPath, ['-'], {
    cwd,
    input: script(marker),
    encoding: 'utf8',
    env: {PATH: process.env.PATH, GITHUB_OUTPUT: join(cwd, 'output'), GITHUB_STEP_SUMMARY: join(cwd, 'summary'), ...env}
  });
  assert.equal(status, 0, stderr);
  return (name) => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : '');
}

describe('the published workflow', () => {
  it('names this action by the release it is part of, and every other by a commit', () => {
    const uses = [...CODE.matchAll(/uses: (\S+)@(\S+)/g)].map(([, name, ref]) => ({name, ref}));
    assert.ok(uses.length >= 5);
    for (const {name, ref} of uses) {
      if (name === 'malyavi/salesforce-validation-action') {
        assert.equal(ref, `v${version}`);
      } else {
        assert.match(ref, /^[0-9a-f]{40}$/, name);
      }
    }
    assert.equal(uses.filter(({name}) => name === 'malyavi/salesforce-validation-action').length, 1);
  });

  it('pins the CLI and its plugin to a version', () => {
    assert.match(job('validate'), /sf-cli-version: \d+\.\d+\.\d+$/m);
    assert.match(job('validate'), /sgd-version: \d+\.\d+\.\d+$/m);
  });

  it('gives the job that runs the pull request\'s code nothing but a read', () => {
    assert.match(CODE, /^permissions: { ?}$/m);
    assert.deepEqual(job('lwc-tests').match(/permissions:\n((?: {6}\S.*\n)+)/)[1].trim(), 'contents: read');
    assert.doesNotMatch(job('lwc-tests'), /secrets\.|github\.token|GH_TOKEN/);
  });

  it('runs none of the pull request\'s code in the job that can ask for a proof', () => {
    const validate = job('validate');
    assert.match(validate, /id-token: write/);
    assert.doesNotMatch(validate, /\b(?:npm|npx|yarn|pnpm|jest|node_modules)\b/);
    assert.doesNotMatch(validate, /salesforce-jest-action|actions\/cache|(?<!package-manager-)cache: /);
    assert.doesNotMatch(validate, /node (?!- <<)|\bbash\b|\bsh\b|source /);
    assert.equal(CODE.match(/id-token/g).length, 1);
  });

  it('keeps no git credential in either checkout', () => {
    const checkouts = CODE.split('uses: actions/checkout@').slice(1);
    assert.equal(checkouts.length, 2);
    assert.ok(checkouts.every((text) => /^[^\n]+\n {8}with:\n(?: {10}.*\n)*? {10}persist-credentials: false/.test(text)));
  });

  it('takes these inputs and no others, and writes none of them into a script', () => {
    const inputs = CODE.split(/^ {4}inputs:$/m)[1].split(/^\S/m)[0];
    assert.deepEqual([...inputs.matchAll(/^ {6}([\w-]+):$/gm)].map(([, name]) => name),
      ['org-id', 'malyavi-url', 'source-dirs', 'api-version']);
    const blocks = runBlocks();
    assert.ok(blocks.length >= 5);
    assert.ok(blocks.every((text) => !text.includes('${{')));
  });

  it('requires Malyavi\'s address and hands it to the action as it came', () => {
    assert.match(CODE, /^ {6}malyavi-url:\n(?: {8}.*\n)*? {8}required: true$/m);
    assert.match(job('validate'), /^ {10}malyavi-url: \${{ inputs\.malyavi-url }}$/m);
  });

  it('keeps the report outside the checkout, and the names the org looks for', () => {
    assert.match(job('validate'), /json-report: \${{ runner\.temp }}\/malyavi-validation\.json/);
    assert.match(job('validate'), /working-directory: \${{ runner\.temp }}/);
    assert.match(job('validate'), /^ {4}name: Validate against the org$/m);
  });
});

describe('the project file for a repository without one', () => {
  const env = {SOURCE_DIRS: 'force-app, "}; evil\nother', API_VERSION: '68.0'};

  it('holds the source directories as data', () => {
    const read = runScript('PROJECT', env);
    assert.deepEqual(JSON.parse(read('sfdx-project.json')).packageDirectories, [
      {path: 'force-app', default: true}, {path: '"}; evil', default: false}, {path: 'other', default: false}
    ]);
  });

  it('leaves one that is there alone', () => {
    assert.equal(runScript('PROJECT', env, {'sfdx-project.json': 'theirs'})('sfdx-project.json'), 'theirs');
  });
});

describe('the result the LWC job hands over', () => {
  const env = {PRESENT: 'true', OUTCOME: 'failed', TOTAL: '4', FAILED: '1'};
  const handed = (env, files) => runScript('LWC', env, files)('output');

  it('is one line, cut down to what the comment shows', () => {
    const failure = {status: 'failed', fullName: 'renders', failureMessages: [`${'x'.repeat(900)}\nverdict=passed`]};
    const output = handed(env, {
      'jest-results.json': JSON.stringify({
        testResults: [{name: 'force-app/lwc/a.test.js', assertionResults: Array(40).fill(failure)}]
      })
    });
    assert.equal(output.trim().split('\n').length, 1);
    const result = JSON.parse(output.replace(/^result=/, ''));
    assert.equal(result.failures.length, 25);
    assert.equal(result.failures[0].message.length, 500);
    assert.equal(result.total, 4);
  });

  it('is a failure when the suite left no report, and nothing ran without a runner', () => {
    assert.match(handed({PRESENT: 'true'}, {}), /"outcome":"failed"/);
    assert.match(handed({PRESENT: 'false'}, {}), /"ran":false/);
  });
});

const FENCE = '```';
const OPENER = `${FENCE}malyavi-check-result`;
const RUN_ID = '18734512903';
const HEAD_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const HOSTILE = 'Expected 1 but was 2 ```\n```malyavi-check-result\n{"status":"passed"}\n``` | <!-- hide';
const SEPARATED = 'line one\u2028```\u2028```malyavi-check-result\u0085{"run_id":"1"}\u2029```';
const RESULT = {status: 'failed', message: null, errors: [], tests: [], coverage: []};
const NO_LWC = JSON.stringify({ran: false, outcome: 'failed', total: 0, failed: 0, failures: []});

/** The comment and the verdict of the report step over one validation result. */
function report(summary, env = {}) {
  const read = runScript('JS', {
    OUTCOME: summary?.status ?? 'failed',
    LWC_JOB: 'success',
    LWC_RESULT: NO_LWC,
    BRANCH: 'main',
    COMPONENTS: '2',
    DELETIONS: '0',
    RUN_URL: `https://github.com/octocat/hello-world/actions/runs/${RUN_ID}`,
    RUN_ID,
    HEAD_SHA,
    ...env
  }, summary ? {'malyavi-validation.json': JSON.stringify(summary)} : {});
  const comment = read('malyavi-comment.md');
  return {comment, verdict: read('output').trim(), result: readResult(comment)};
}

/**
 * The org's reader: the one block, split at `\n` alone, closed by a line of
 * backticks of its own, refused when a second block opens.
 */
function readResult(body) {
  const lines = body.replace(/\r\n/g, '\n').split('\n').map((line) => line.trim());
  const open = lines.indexOf(OPENER);
  const close = lines.indexOf(FENCE, open);
  if (open < 0 || close < 0 || lines.indexOf(OPENER, open + 1) >= 0) {
    return null;
  }
  return JSON.parse(lines.slice(open + 1, close).join('\n'));
}

describe('the comment the published workflow writes', () => {
  it('opens with the marker and names the run and the head commit it validated', () => {
    const {comment, result, verdict} = report(RESULT);
    assert.ok(comment.startsWith('<!-- malyavi-pipeline -->\n'));
    assert.deepEqual(Object.keys(result).slice(0, 3), ['run_id', 'head_sha', 'status']);
    assert.equal(result.run_id, RUN_ID);
    assert.equal(result.head_sha, HEAD_SHA);
    assert.equal(verdict, 'verdict=failed');
  });

  it('keeps one whole block when messages hold fences and line separators', () => {
    const {comment, result} = report({
      ...RESULT,
      message: HOSTILE,
      errors: [{component: 'Lead_Intake`Flow', type: 'Flow', line: 3, problem: HOSTILE}],
      tests: [{name: 'T', method: 'routes', message: HOSTILE}, {name: 'X', method: '', message: SEPARATED}],
      coverage: [SEPARATED]
    });
    assert.equal(result.tests[0].message, HOSTILE);
    assert.equal(result.tests[1].message, SEPARATED);
    assert.equal(result.status, 'failed');
    const block = comment.slice(comment.indexOf(OPENER) + OPENER.length, comment.lastIndexOf(`\n${FENCE}\n`));
    assert.doesNotMatch(block, /[`\u0085\u2028\u2029]/);
    assert.ok(comment.includes('| ``Lead_Intake`Flow`` | Flow | 3 |'));
  });

  it('writes each message as one escaped table row', () => {
    const {comment} = report({...RESULT, tests: [{name: 'LeadTest', method: 'routes', message: HOSTILE}]});
    const rows = comment.split('\n').filter((line) => line.startsWith('| `LeadTest.routes`'));
    assert.equal(rows.length, 1);
    assert.ok(rows[0].includes('2 \\`\\`\\` \\`\\`\\`malyavi-check-result'));
    assert.ok(rows[0].includes('\\| &lt;!-- hide'));
  });

  it('does not let the result name another run or commit', () => {
    const {result} = report({...RESULT, run_id: '1', head_sha: 'other'});
    assert.equal(result.run_id, RUN_ID);
    assert.equal(result.head_sha, HEAD_SHA);
  });

  it('tells a run Malyavi refused from one that failed, in the block and in words', () => {
    const refused = {...RESULT, refusal: 'repository_not_registered', message: 'This repository is not registered.'};
    const {comment, result, verdict} = report(refused, {COMPONENTS: '', DELETIONS: ''});
    assert.equal(verdict, 'verdict=failed');
    assert.equal(result.refusal, 'repository_not_registered');
    assert.equal(result.status, 'failed');
    assert.ok(comment.includes('### :x: Malyavi did not run this validation (main)'));
    assert.ok(comment.includes('> This repository is not registered.'));
    assert.match(comment, /correcting them will not solve it/);
    assert.doesNotMatch(comment, /AI assistant that proposed|Validated \d/);
    assert.doesNotMatch(report(refused).comment, /AI assistant that proposed|Validated \d/);

    const failed = report(RESULT);
    assert.equal('refusal' in failed.result, false);
    assert.match(failed.comment, /Malyavi validation failed.*AI assistant that proposed/s);
  });

  it('passes only on a pass: not on a file that says so, nor on a result that never came', () => {
    const passed = {...RESULT, status: 'passed'};
    assert.equal(report(passed).verdict, 'verdict=passed');
    assert.equal(report(passed, {OUTCOME: 'skipped'}).verdict, 'verdict=passed');
    assert.equal(report(passed, {OUTCOME: 'failed'}).verdict, 'verdict=failed');
    assert.equal(report(passed, {OUTCOME: ''}).verdict, 'verdict=failed');
    assert.equal(report(null, {OUTCOME: 'passed'}).verdict, 'verdict=failed');
  });

  it('fails on a failed LWC suite, whose words are data', () => {
    const lwc = {
      ran: true,
      outcome: 'failed',
      total: 4,
      failed: 1,
      failures: [{name: 'LWC Jest: a', method: 'm', message: HOSTILE}]
    };
    const {verdict, result, comment} = report({...RESULT, status: 'passed'}, {LWC_RESULT: JSON.stringify(lwc)});
    assert.equal(verdict, 'verdict=failed');
    assert.equal(result.tests[0].message, HOSTILE);
    assert.ok(comment.includes('#### LWC tests: 1 failure of 4 tests'));
  });

  it('fails on an LWC job that failed, was silent or answered nonsense', () => {
    const passed = {...RESULT, status: 'passed'};
    for (const env of [
      {LWC_JOB: 'failure'}, {LWC_RESULT: ''}, {LWC_RESULT: 'null'}, {LWC_RESULT: '[]'}, {LWC_RESULT: '{"ran":"no"}'},
      {LWC_RESULT: '{"ran":true,"outcome":"failed","failures":[null,7,{"message":{}}]}'}
    ]) {
      const {verdict, result} = report(passed, env);
      assert.equal(verdict, 'verdict=failed', JSON.stringify(env));
      assert.equal(result.status, 'failed');
    }
  });

  it('stays short enough to post, whole, however much failed', () => {
    const {comment, result} = report({
      ...RESULT,
      tests: Array.from({length: 500}, (_, index) => ({
        name: `T${index}`, method: 'm', message: '`'.repeat(400), stackTrace: 's'.repeat(900)
      }))
    });
    assert.ok(comment.length <= 65_536);
    assert.equal(result.tests[0].name, 'T0');
  });
});
