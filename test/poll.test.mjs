import {describe, it}                                                               from 'node:test';
import assert                                                                       from 'node:assert/strict';
import {delayBefore, followDeployment, isFinished, MAX_READ_FAILURES, progressLine} from '../lib/poll.mjs';

/**
 * Following a deployment with as few requests to the org as will do. The org is
 * stood in for by a list of answers and the clock by a counter, so nothing here
 * waits or calls out.
 */

/**
 * A clock that moves only when the run sleeps, and a reader that answers from a list.
 *
 * @param {Array<object|Error>} answers What each reading answers, an Error for one that fails
 * @return {{ options: object, sleeps: number[], reads: () => number }} Options for `followDeployment`, and what it did
 */
function stubbed(answers) {
  let clock = 0;
  let reads = 0;
  const sleeps = [];
  return {
    sleeps,
    reads: () => reads,
    options: {
      orgAlias: 'target',
      waitMinutes: 30,
      intervalSeconds: 30,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms / 1000);
        clock += ms;
      },
      read: async () => {
        const answer = answers[Math.min(reads, answers.length - 1)];
        reads += 1;
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      }
    }
  };
}

const running = {status: 'InProgress', done: false};

describe('delayBefore', () => {
  it('reads a short run soon, then settles at the interval', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5].map((attempt) => delayBefore(attempt, 30)), [5, 10, 20, 30, 30, 30]);
  });

  it('never waits longer than the interval, however short it is', () => {
    assert.deepEqual([0, 1, 2].map((attempt) => delayBefore(attempt, 8)), [5, 8, 8]);
  });
});

describe('isFinished', () => {
  it('knows a deployment the org has finished with, whatever the outcome', () => {
    for (const status of ['Succeeded', 'SucceededPartial', 'Failed', 'Canceled']) {
      assert.equal(isFinished({status}), true);
    }
    assert.equal(isFinished({status: 'Canceling', done: true}), true);
  });

  it('waits on one still queued, running or being cancelled', () => {
    for (const status of ['Pending', 'InProgress', 'Canceling']) {
      assert.equal(isFinished({status, done: false}), false);
    }
    assert.equal(isFinished(undefined), false);
  });
});

describe('progressLine', () => {
  it('says how far the components and the tests have got', () => {
    const line = progressLine({
      status: 'InProgress',
      numberComponentsDeployed: 24,
      numberComponentsTotal: 24,
      numberTestsCompleted: 312,
      numberTestsTotal: 1430,
      numberTestErrors: 2
    }, 754);
    assert.equal(line, '[12m 34s] InProgress, components 24/24, tests 312/1430, 2 test failure(s)');
  });

  it('says only the status before the org has counted anything', () => {
    assert.equal(progressLine({status: 'Pending'}, 5), '[0m 05s] Pending');
  });
});

describe('followDeployment', () => {
  it('reads a fifteen-minute run about thirty times, where the CLI read it nine hundred', async () => {
    const answers = Array.from({length: 31}, () => running);
    answers.push({status: 'Succeeded', done: true});
    const {options, reads, sleeps} = stubbed(answers);
    const status = await followDeployment('0AfXX0000000001AAA', options);
    assert.equal(status.status, 'Succeeded');
    assert.equal(reads(), 32);
    assert.deepEqual(sleeps.slice(0, 4), [5, 10, 20, 30]);
    assert.ok(sleeps.reduce((sum, seconds) => sum + seconds, 0) >= 15 * 60);
  });

  it('returns a failed deployment rather than throwing, so its report can be printed', async () => {
    const {options} = stubbed([running, {status: 'Failed', done: true, numberComponentErrors: 1}]);
    assert.equal((await followDeployment('0AfXX0000000001AAA', options)).status, 'Failed');
  });

  it('rides out a reading that fails, and gives up after several in a row', async () => {
    const flaky = stubbed([new Error('socket hang up'), {status: 'Succeeded', done: true}]);
    assert.equal((await followDeployment('0AfXX0000000001AAA', flaky.options)).status, 'Succeeded');

    const gone = stubbed([new Error('socket hang up')]);
    await assert.rejects(
      () => followDeployment('0AfXX0000000001AAA', gone.options),
      new RegExp(`could not be read ${MAX_READ_FAILURES} times in a row`)
    );
    assert.equal(gone.reads(), MAX_READ_FAILURES);
  });

  it('stops at once at a reading that was refused, which the next would be as well', async () => {
    const refused = Object.assign(new Error('Malyavi has stopped deployments to this org.'), {isFinal: true});
    const {options, reads} = stubbed([refused]);
    await assert.rejects(() => followDeployment('0AfXX0000000001AAA', options), refused);
    assert.equal(reads(), 1);
  });

  it('stops at the wait, reading once at the deadline and not sleeping past it', async () => {
    const {options, sleeps} = stubbed([running]);
    await assert.rejects(
      () => followDeployment('0AfXX0000000001AAA', {...options, waitMinutes: 1}),
      /did not finish within 1 minute\./
    );
    assert.equal(sleeps.reduce((sum, seconds) => sum + seconds, 0), 60);
  });
});
