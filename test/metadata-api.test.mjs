import {after, before, describe, it}                          from 'node:test';
import {execFileSync}                                         from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync}        from 'node:fs';
import {tmpdir}                                               from 'node:os';
import {join}                                                 from 'node:path';
import assert                                                 from 'node:assert/strict';
import {checkOnlyOptions, metadataApi, multipart, zipPackage} from '../lib/metadata-api.mjs';
import {normalized, renderDeployResult}                       from '../lib/deploy-result.mjs';

/** The three calls to the org: what each sends, and what a refused proof or a lost connection does. */

const TESTING = {testLevel: 'RunLocalTests', tests: []};
const URL_OF = 'https://example.my.salesforce.com/services/data/v68.0/metadata/deployRequest';

const real = console.log;
before(() => {
  console.log = () => {
  };
});
after(() => {
  console.log = real;
});

/** The calls over answers given in order: `[status, body, headers]`, or an error code to fail with. */
function api(answers) {
  const asks = [];
  const sent = [];
  const calls = metadataApi({
    ask: async (operation, details) => {
      asks.push({operation, ...details});
      return {url: URL_OF, method: 'POST', access_token: 'secret-token', proof: `proof-${asks.length}`};
    }
  }, {
    sleep: async () => {
    },
    fetchImpl: async (url, init) => {
      sent.push({url, ...init});
      const answer = answers.shift();
      if (typeof answer === 'string') {
        throw Object.assign(new TypeError('fetch failed'), {cause: {code: answer}});
      }
      const [status, body, headers] = answer;
      return new Response(JSON.stringify(body), {status, headers});
    }
  });
  return {...calls, asks, sent};
}

describe('what a validation is started with', () => {
  it('is check-only, whatever it is handed', () => {
    const options = checkOnlyOptions({...TESTING, checkOnly: false, deployOptions: {checkOnly: false}});
    assert.equal(options.checkOnly, true);
    assert.equal(Object.keys(options).at(-1), 'checkOnly');
    assert.equal('runTests' in options, false);
  });

  it('names the tests only when it is asked for named tests', () => {
    const options = checkOnlyOptions({testLevel: 'RunSpecifiedTests', tests: ['ATest'], checkOnly: false});
    assert.deepEqual(options.runTests, ['ATest']);
    assert.equal(options.checkOnly, true);
  });

  it('is a multipart body the platform\'s own reader takes apart again', async () => {
    const zip = Buffer.from([0x50, 0x4b, 0, 13, 10, 255]);
    const {body, type} = multipart(checkOnlyOptions(TESTING), zip);
    const form = await new Response(body, {headers: {'Content-Type': type}}).formData();
    assert.equal(JSON.parse(await textOf(form.get('json'))).deployOptions.checkOnly, true);
    assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), zip);
  });

  it('is a zip with package.xml at its root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zip-'));
    try {
      mkdirSync(join(dir, 'package/classes'), {recursive: true});
      writeFileSync(join(dir, 'package/package.xml'), '<Package/>');
      writeFileSync(join(dir, 'package/classes/A.cls'), 'class A {}');
      writeFileSync(join(dir, 'out.zip'), await zipPackage(join(dir, 'package')));
      const names = execFileSync('unzip', ['-Z1', join(dir, 'out.zip')], {encoding: 'utf8'}).trim().split('\n');
      assert.deepEqual(names.sort(), ['classes/A.cls', 'package.xml']);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });
});

const textOf = (part) => (typeof part === 'string' ? part : part.text());

describe('a request to the org', () => {
  it('carries the token and the proof, and follows no redirect with them', async () => {
    const {start, sent} = api([[201, {id: '0Af1'}]]);
    assert.equal(await start(Buffer.from('zip'), TESTING), '0Af1');
    assert.equal(sent[0].headers.Authorization, 'DPoP secret-token');
    assert.equal(sent[0].headers.DPoP, 'proof-1');
    assert.equal(sent[0].redirect, 'manual');
  });

  it('puts the nonce Salesforce asks for in the next proof, and in the ones after it', async () => {
    const {status, asks, sent} = api([
      [401, [], {'DPoP-Nonce': 'n1'}],
      [200, {deployResult: {status: 'InProgress'}}],
      [200, {deployResult: {status: 'Succeeded'}}]
    ]);
    await status('0Af1');
    await status('0Af1');
    assert.deepEqual(asks.map(({nonce}) => nonce), [undefined, 'n1', 'n1']);
    assert.ok(asks.every((ask) => !ask.token_refused));
    assert.equal(new Set(sent.map(({headers}) => headers.DPoP)).size, 3);
  });

  it('asks for a new token and a new proof when one has expired', async () => {
    const {start, asks, sent} = api([[401, [{
      errorCode: 'INVALID_SESSION_ID',
      message: 'expired'
    }]], [201, {id: '0Af1'}]]);
    assert.equal(await start(Buffer.from('zip'), TESTING), '0Af1');
    assert.deepEqual(asks.map((ask) => ask.token_refused), [undefined, true]);
    assert.deepEqual(sent.map(({headers}) => headers.DPoP), ['proof-1', 'proof-2']);
  });

  it('stops asking when every proof is refused', async () => {
    const refused = [401, [{errorCode: 'INVALID_SESSION_ID', message: 'no'}]];
    const {status, sent} = api([refused, refused, refused]);
    await assert.rejects(() => status('0Af1'), /401 INVALID_SESSION_ID: no/);
    assert.equal(sent.length, 3);
  });

  it('reads again over a connection that was lost, with a new proof', async () => {
    const {status, sent} = api(['ECONNRESET', [200, {deployResult: {status: 'Succeeded'}}]]);
    assert.equal((await status('0Af1', {withDetails: true})).status, 'Succeeded');
    assert.deepEqual(sent.map(({headers}) => headers.DPoP), ['proof-1', 'proof-2']);
    assert.ok(sent.every(({url}) => url.endsWith('?includeDetails=true')));
  });

  it('sends a package again only when the first never left', async () => {
    const unsent = api(['ECONNREFUSED', [201, {id: '0Af1'}]]);
    assert.equal(await unsent.start(Buffer.from('zip'), TESTING), '0Af1');
    const lost = api(['ECONNRESET', [201, {id: '0Af2'}]]);
    await assert.rejects(() => lost.start(Buffer.from('zip'), TESTING), /may still run there/);
    assert.equal(lost.sent.length, 1);
  });

  it('never quotes the token back from an answer', async () => {
    const {start} = api([[400, [{errorCode: 'BAD', message: 'token secret-token is bad'}]]]);
    await assert.rejects(() => start(Buffer.from('zip'), TESTING), {
      message: 'Salesforce did not start the validation: 400 BAD: token *** is bad'
    });
  });

  it('cancels by asking for the status Canceling', async () => {
    const {cancel, sent} = api([[202, {}]]);
    await cancel('0Af1');
    assert.deepEqual(JSON.parse(sent[0].body), {deployResult: {status: 'Canceling'}});
  });
});

describe('a deployment\'s result', () => {
  it('reads one failure the API answers as an object like a list of them', () => {
    const {details} = normalized({
      details: {
        componentFailures: {fullName: 'A'},
        runTestResult: {failures: {name: 'T'}}
      }
    });
    assert.deepEqual(details.componentFailures, [{fullName: 'A'}]);
    assert.deepEqual(details.runTestResult.failures, [{name: 'T'}]);
    assert.deepEqual(details.runTestResult.codeCoverageWarnings, []);
    assert.deepEqual(normalized({}).details.componentFailures, []);
  });

  it('is written out with the org\'s own error', () => {
    const text = renderDeployResult(normalized({id: '0Af1', status: 'Failed', errorMessage: 'UNKNOWN_EXCEPTION'}));
    assert.match(text, /^Deployment 0Af1 Failed$/m);
    assert.match(text, /^Error: UNKNOWN_EXCEPTION$/m);
  });
});
