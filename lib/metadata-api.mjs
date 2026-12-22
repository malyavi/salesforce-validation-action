import {randomUUID}            from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir}                from 'node:os';
import {join, resolve}         from 'node:path';
import {run}                   from './exec.mjs';
import {OPERATION}             from './malyavi.mjs';

/**
 * The Metadata REST API, called directly: starting a check-only deployment,
 * reading it and cancelling it, each request with a token and a proof Malyavi
 * answered for it alone.
 *
 * The Salesforce CLI is not known to send proofs, so a run connected through
 * Malyavi makes these calls itself and leaves the CLI the work that needs no
 * org.
 */

/** Tries at one request before its failure is the answer. */
const MAX_TRIES = 3;

/** How long a read or a cancel may take. */
const READ_TIMEOUT_MS = 60_000;

/** How long an upload may take: past the life of its proof, so Salesforce's refusal is what ends a slow one. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

/** Failures from before a connection existed, when nothing can have been received. */
const NEVER_SENT = new Set(['EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT']);

/** What a nonce may hold for Malyavi to take it back. */
const NONCE = /^[\x21\x23-\x5b\x5d-\x7e]{1,512}$/;

/** Characters of an answer quoted in a failure. */
const MAX_EXCERPT = 600;

/**
 * The options a validation is started with.
 *
 * **`checkOnly` is written here and read from nowhere.** The proof a
 * validation is given would be good for a real deployment too, so what keeps
 * one a check is this line. It comes last, where nothing can replace it.
 *
 * The rest are what the CLI sends for `sf project deploy validate`.
 *
 * @param {{ testLevel: string, tests: string[] }} testing The tests to run
 * @return {object} The deployment's options
 */
export function checkOnlyOptions({testLevel, tests}) {
  return {
    rollbackOnError: true,
    ignoreWarnings: false,
    singlePackage: true,
    testLevel,
    ...(testLevel === 'RunSpecifiedTests' ? {runTests: tests} : {}),
    checkOnly: true
  };
}

/**
 * The body that starts a deployment: its options as JSON, then the package.
 *
 * @param {object} deployOptions The deployment's options
 * @param {Buffer} zip The package
 * @return {{ body: Buffer, type: string }} The body and its content type
 */
export function multipart(deployOptions, zip) {
  const boundary = `malyavi-${randomUUID()}`;
  const head = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="json"',
    'Content-Type: application/json',
    '',
    JSON.stringify({deployOptions}),
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="package.zip"',
    'Content-Type: application/zip',
    '',
    ''
  ].join('\r\n');
  return {
    body: Buffer.concat([Buffer.from(head), zip, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    type: `multipart/form-data; boundary=${boundary}`
  };
}

/**
 * Zips a metadata-format directory, with `package.xml` at the root.
 *
 * @param {string} dir The directory
 * @return {Promise<Buffer>} The zip
 */
export async function zipPackage(dir) {
  const scratch = await mkdtemp(join(resolve(process.env.RUNNER_TEMP || tmpdir()), 'malyavi-package-'));
  try {
    const path = join(scratch, 'package.zip');
    await run('zip', ['-q', '-r', '-X', '-D', path, '.'], {cwd: dir, echo: false});
    return await readFile(path);
  } finally {
    await rm(scratch, {recursive: true, force: true});
  }
}

/**
 * The three calls, over a client that has each one signed.
 *
 * @param {{ ask: (operation: string, details?: object) => Promise<object> }} client Malyavi, from `malyaviClient`
 * @param {{ fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} [seams] The network and the clock, for a test
 * @return {{ start: Function, status: Function, cancel: Function }} The calls
 */
export function metadataApi(client, seams = {}) {
  const {fetchImpl = fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms))} = seams;

  // The last nonce Salesforce answered with. It goes into the next proof, and
  // only the side that sends the request ever sees it.
  let nonce = null;

  /**
   * Sends one request, asking for a new proof before every try: a proof is
   * good for one request, and for less than five minutes.
   *
   * @param {string} operation The operation, which decides the method and the address
   * @param {{ deploymentId?: string, query?: string, body?: Buffer|string, type?: string, timeoutMs?: number, isRepeatable?: boolean }} request
   *        The rest of the request; `isRepeatable` is false for one that must not be made twice
   * @return {Promise<{ status: number, json: any, text: string }>} Salesforce's answer
   * @throws {Error} When Malyavi refused, or no answer came
   */
  async function send(operation, request) {
    const {deploymentId, query = '', body, type, timeoutMs = READ_TIMEOUT_MS, isRepeatable = true} = request;
    let isTokenRefused = false;

    for (let attempt = 1; ; attempt += 1) {
      const signed = await client.ask(operation, {
        ...(deploymentId ? {deployment_id: deploymentId} : {}),
        ...(nonce ? {nonce} : {}),
        ...(isTokenRefused ? {token_refused: true} : {})
      });

      let answer;
      try {
        const response = await fetchImpl(`${signed.url}${query}`, {
          method: signed.method,
          headers: {
            Accept: 'application/json',
            Authorization: `DPoP ${signed.access_token}`,
            DPoP: signed.proof,
            ...(type ? {'Content-Type': type} : {})
          },
          body,
          // A redirect would carry the token to an address nobody signed for.
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs)
        });
        answer = {
          status: response.status,
          offered: response.headers.get('dpop-nonce'),
          text: (await response.text()).split(signed.access_token).join('***')
        };
      } catch (thrown) {
        const reason = thrown.cause?.code ?? thrown.message;
        if (attempt < MAX_TRIES && (isRepeatable || NEVER_SENT.has(thrown.cause?.code))) {
          console.log(`The connection to Salesforce failed (${reason}); trying again with a new proof.`);
          await sleep(2000 * attempt);
          continue;
        }
        throw new Error(isRepeatable
          ? `The connection to Salesforce failed: ${reason}.`
          : `The connection to Salesforce was lost while the package was being sent (${reason}). If the org ` +
          'received all of it, the validation may still run there; Deployment Status in Setup shows it.');
      }

      const isNewNonce = Boolean(answer.offered) && answer.offered !== nonce && NONCE.test(answer.offered);
      if (isNewNonce) {
        nonce = answer.offered;
      }
      if (answer.status !== 401 || attempt >= MAX_TRIES) {
        return {status: answer.status, text: answer.text, json: parsed(answer.text)};
      }
      // A refusal with a new nonce asks for a proof that carries it. One
      // without is about the token or a proof that ran out, so the token is
      // renewed and the nonce, which may be what was stale, is let go.
      isTokenRefused = !isNewNonce;
      nonce = isNewNonce ? nonce : null;
      console.log('Salesforce refused the proof; asking for a new one.');
    }
  }

  return {
    /**
     * Starts a check-only deployment.
     *
     * @param {Buffer} zip The package, already built, so the proof's life is the upload's alone
     * @param {{ testLevel: string, tests: string[] }} testing The tests to run
     * @return {Promise<string>} The deployment's id
     * @throws {Error} When it was not started
     */
    async start(zip, testing) {
      const {body, type} = multipart(checkOnlyOptions(testing), zip);
      const answer = await send(OPERATION.START, {body, type, timeoutMs: UPLOAD_TIMEOUT_MS, isRepeatable: false});
      const id = answer.json?.id ?? answer.json?.deployResult?.id;
      if (answer.status >= 300 || !id) {
        throw new Error(`Salesforce did not start the validation: ${reasonIn(answer)}`);
      }
      return id;
    },

    /**
     * Reads a deployment, once.
     *
     * @param {string} deploymentId The deployment
     * @param {{ withDetails?: boolean }} [options] Whether to read the failures and the test results as well
     * @return {Promise<object>} The deployment's result
     * @throws {Error} When it could not be read
     */
    async status(deploymentId, {withDetails = false} = {}) {
      const answer = await send(OPERATION.STATUS, {deploymentId, query: withDetails ? '?includeDetails=true' : ''});
      const result = answer.json?.deployResult;
      if (answer.status >= 300 || !result) {
        throw new Error(`Salesforce did not answer the status: ${reasonIn(answer)}`);
      }
      return result;
    },

    /**
     * Asks the org to stop a deployment.
     *
     * @param {string} deploymentId The deployment
     * @return {Promise<void>}
     * @throws {Error} When the org did not take the request
     */
    async cancel(deploymentId) {
      const answer = await send(OPERATION.CANCEL, {
        deploymentId,
        body: JSON.stringify({deployResult: {status: 'Canceling'}}),
        type: 'application/json'
      });
      if (answer.status >= 300) {
        throw new Error(`Salesforce did not take the cancellation: ${reasonIn(answer)}`);
      }
    }
  };
}

/**
 * Salesforce's own reason in an answer that is not the one hoped for.
 *
 * @param {{ status: number, json: any, text: string }} answer The answer
 * @return {string} One line
 */
function reasonIn({status, json, text}) {
  const [first] = [json].flat();
  const reason = first?.message ? `${first.errorCode ?? 'ERROR'}: ${first.message}` : text;
  return `${status} ${String(reason).replace(/\s+/g, ' ').trim().slice(0, MAX_EXCERPT)}`.trim();
}

/**
 * Text as JSON, or null.
 *
 * @param {string} text The text
 * @return {any} The value
 */
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
