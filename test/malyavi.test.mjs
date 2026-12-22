import {after, before, beforeEach, describe, it}                               from 'node:test';
import assert                                                                  from 'node:assert/strict';
import {JOB_SECRETS, MALYAVI_STAGES, malyaviClient, MalyaviRefusal, OPERATION} from '../lib/malyavi.mjs';

/** Asking Malyavi: what is sent, what is masked, and which refusals are asked again. */

const ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://identity.test/token?v=2',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request'
};
const ORG = {orgId: '00Dxx0000001gERAAY', stage: 'production'};
const SIGNED = {operation: 'status', access_token: 'the-access-token', proof: 'p'};
const REFUSED = {error: 'repository_not_registered', message: 'This repository is not\nregistered.'};

const real = {log: console.log, error: console.error};
let printed;
before(() => {
  console.log = () => {
  };
  console.error = (line) => printed.push(String(line));
});
after(() => {
  Object.assign(console, real);
});
beforeEach(() => {
  printed = [];
});

/** A client whose asks are answered in order, with what was asked and slept. */
function client(answers, {env = ENV, target = ORG} = {}) {
  const asks = [];
  const identities = [];
  const slept = [];
  const made = malyaviClient(target, {
    env,
    sleep: async (ms) => {
      slept.push(ms / 1000);
    },
    fetchImpl: async (address, init) => {
      if (String(address).startsWith('https://identity.test')) {
        identities.push(new URL(address));
        return new Response(JSON.stringify({value: `identity-${identities.length}`}));
      }
      asks.push({address, init, body: JSON.parse(init.body)});
      const [status, body, headers] = answers.shift();
      if (status === 'lost') {
        throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNRESET'}});
      }
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {status, headers});
    }
  });
  return {...made, asks, identities, slept};
}

describe('asking Malyavi', () => {
  it('shows an identity token for this stage alone, at an address nobody passes in', async () => {
    for (const [stage, {url, audience}] of Object.entries(MALYAVI_STAGES)) {
      const {ask, asks, identities} = client([[200, SIGNED]], {target: {...ORG, stage}});
      await ask(OPERATION.STATUS, {deployment_id: '0Af'});
      assert.equal(identities[0].searchParams.get('audience'), audience);
      assert.equal(identities[0].searchParams.get('v'), '2');
      assert.equal(asks[0].address, `${url}/v1/deployments/requests`);
      assert.equal(asks[0].init.headers.Authorization, 'Bearer identity-1');
      assert.deepEqual(asks[0].body, {org_id: ORG.orgId, operation: 'status', deployment_id: '0Af'});
    }
  });

  it('masks the identity token and the access token', async () => {
    await client([[200, SIGNED]]).ask(OPERATION.STATUS);
    assert.deepEqual(printed, ['::add-mask::identity-1', '::add-mask::the-access-token']);
  });

  it('reports a refusal as Malyavi\'s own sentence, on one line, and does not ask again', async () => {
    const {ask, asks} = client([[403, REFUSED]]);
    await assert.rejects(() => ask(OPERATION.START), (thrown) => {
      assert.ok(thrown instanceof MalyaviRefusal);
      assert.equal(thrown.message, 'This repository is not registered.');
      assert.equal(thrown.code, REFUSED.error);
      assert.equal(thrown.isFinal, true);
      assert.equal(thrown.exitCode, 1);
      return true;
    });
    assert.equal(asks.length, 1);
  });

  it('asks again after a failure that may pass, each time with a new identity token', async () => {
    const {ask, asks, identities} = client([
      ['lost'], [503, {error: 'org_unavailable', message: 'Later.'}], [502, '<html>'], [200, SIGNED]
    ]);
    assert.equal((await ask(OPERATION.STATUS)).proof, 'p');
    assert.equal(asks.length, 4);
    assert.equal(identities.length, 4);
  });

  it('gives up on one that does not pass, with its sentence', async () => {
    const later = [503, {error: 'org_unavailable', message: 'The org did not answer.'}];
    const {ask, asks} = client([later, later, later, later]);
    await assert.rejects(() => ask(OPERATION.STATUS), {message: 'The org did not answer.', isFinal: false});
    assert.equal(asks.length, 4);
  });

  it('waits as long as Malyavi says when it caps the requests, up to a minute', async () => {
    const capped = (seconds) => [429, {error: 'too_many_requests', message: 'Slow down.'}, {'Retry-After': seconds}];
    const {ask, slept} = client([capped('17'), capped('900'), [200, SIGNED]]);
    await ask(OPERATION.STATUS);
    assert.deepEqual(slept, [17, 60]);
  });

  it('names the permission a job without an identity token is missing', async () => {
    const {ask, asks, requireIdentity} = client([], {env: {}});
    assert.throws(requireIdentity, /`id-token: write`/);
    await assert.rejects(() => ask(OPERATION.START), {code: 'identity_token_missing', isFinal: true});
    assert.equal(asks.length, 0);
  });

  it('lists the variables that would let a command ask in the job\'s place', () => {
    assert.ok(Object.keys(ENV).every((name) => JOB_SECRETS.includes(name)));
  });
});
