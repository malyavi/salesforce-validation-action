import {mask} from './core.mjs';

/**
 * Asking Malyavi to sign a request to the org, for a run that holds no
 * credential of its own.
 *
 * The job proves which repository and which workflow it is with the identity
 * token GitHub signs for it, names an operation, and is answered the org's
 * address, its access token and a proof good for one request made in the next
 * few minutes. The package goes from the runner straight to Salesforce;
 * Malyavi never sees it. Two questions about the org — the components of a
 * type and the versions of a flow — Malyavi answers itself.
 *
 * **Where Malyavi is comes from the calling workflow, which on a pull request
 * is the pull request's own copy.** An identity token is worth a deployment to
 * whoever holds it, and that copy could name a server of somebody else's. So
 * the token is asked for with the address it is sent to as its audience,
 * always: one sent anywhere else is made out to that place, and Malyavi refuses
 * it. The answer is checked for the same reason: nothing goes to an org's
 * address that is not Salesforce's.
 */

/** What Malyavi may be asked for by a validation. */
export const OPERATION = Object.freeze({
  START: 'start',
  STATUS: 'status',
  CANCEL: 'cancel',
  COMPONENTS: 'components',
  FLOW_VERSIONS: 'flow_versions'
});

/** The operations Malyavi answers itself. Every other answer is a request to send to the org. */
const LOOKUPS = new Set([OPERATION.COMPONENTS, OPERATION.FLOW_VERSIONS]);

/** An org's own host, a sandbox's and a scratch org's included. */
const MY_DOMAIN_HOST = /^(?:[a-z0-9-]+\.)+my\.salesforce\.com$/;

/**
 * The variables that let whoever reads them ask GitHub for an identity token,
 * and the job's own GitHub token. No command this action runs needs either.
 */
export const JOB_SECRETS = ['ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'GITHUB_TOKEN'];

/** Asks made before a failure that may pass is reported as the failure. */
export const MAX_ASKS = 4;

/** The gateway in front of Malyavi gives up after twenty-nine seconds. */
const ASK_TIMEOUT_MS = 35_000;

/** The longest a run waits between two asks, whatever `Retry-After` says. */
const MAX_PAUSE_SECONDS = 60;

/** Characters of an answer's sentence that are printed. */
const MAX_SENTENCE = 600;

const NO_IDENTITY =
  'The job has no GitHub identity token to show Malyavi. Give the job that calls the Malyavi workflow the ' +
  'permission `id-token: write`. A pull request from a fork is never given one.';

/**
 * Malyavi declined, or could not be asked. The message is the sentence for
 * whoever reads the job; `isFinal` says that asking again would be answered
 * the same.
 */
export class MalyaviRefusal extends Error {
  /**
   * @param {string} message The sentence to print
   * @param {{ code?: string, isFinal?: boolean, retryAfterSeconds?: number|null }} [details] Malyavi's code, whether another ask is pointless, and how long it asked the job to wait
   */
  constructor(message, {code = 'malyavi_unreachable', isFinal = false, retryAfterSeconds = null} = {}) {
    super(message);
    this.name = 'MalyaviRefusal';
    this.code = code;
    this.isFinal = isFinal;
    this.retryAfterSeconds = retryAfterSeconds;
    // Reported as its message alone, like any other refusal the caller can act on.
    this.exitCode = 1;
  }
}

/**
 * A client for one org's requests.
 *
 * Every ask carries an identity token of its own: GitHub's last a few minutes,
 * and a validation is followed for up to hours.
 *
 * @param {{ orgId: string, url: string }} target The org, and Malyavi's address, which `isMalyaviAddress` has passed
 * @param {{ fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, env?: Record<string, string|undefined> }} [seams] The network, the clock and the environment, for a test
 * @return {{ requireIdentity: () => void, ask: (operation: string, details?: object) => Promise<object> }} The client
 */
export function malyaviClient({orgId, url}, seams = {}) {
  const {
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    env = process.env
  } = seams;

  /**
   * Refuses a job GitHub gives no identity token, before anything is built.
   *
   * @return {void}
   * @throws {MalyaviRefusal} When the job lacks the permission
   */
  function requireIdentity() {
    if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
      throw new MalyaviRefusal(NO_IDENTITY, {code: 'identity_token_missing', isFinal: true});
    }
  }

  /**
   * An identity token for this job, from GitHub.
   *
   * @return {Promise<string>} The token
   * @throws {MalyaviRefusal} When GitHub gave none
   */
  async function identityToken() {
    requireIdentity();
    const address = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    address.searchParams.set('audience', url);
    const {response, body} = await exchange(address, {
      headers: {Accept: 'application/json', Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`}
    }, 'GitHub');
    if (!response.ok || typeof body?.value !== 'string') {
      throw new MalyaviRefusal(`GitHub did not issue the job an identity token (${response.status}).`);
    }
    mask(body.value);
    return body.value;
  }

  /**
   * One request and its JSON answer.
   *
   * @param {string|URL} address Where to
   * @param {object} init The request
   * @param {string} who Who is being asked, for the message
   * @return {Promise<{ response: Response, body: object|null }>} The answer, its body null when it is not JSON
   * @throws {MalyaviRefusal} When there was no answer
   */
  async function exchange(address, init, who) {
    try {
      const response = await fetchImpl(address, {...init, signal: AbortSignal.timeout(ASK_TIMEOUT_MS)});
      return {response, body: parsed(await response.text())};
    } catch (thrown) {
      throw new MalyaviRefusal(`${who} could not be reached: ${thrown.cause?.code ?? thrown.message}.`);
    }
  }

  /**
   * Asks once.
   *
   * @param {string} operation What for
   * @param {object} details What the operation is about
   * @return {Promise<object>} The answer
   * @throws {MalyaviRefusal} When it was not granted
   */
  async function askOnce(operation, details) {
    const token = await identityToken();
    const {response, body} = await exchange(`${url}/v1/deployments/requests`, {
      method: 'POST',
      headers: {Accept: 'application/json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({org_id: orgId, operation, ...details}),
      // A redirect would carry the token to an address it is not made out to.
      redirect: 'manual'
    }, 'Malyavi');
    if (response.status >= 300 && response.status < 400) {
      throw new MalyaviRefusal(
        `The address in \`malyavi-url\` answered with a redirect (${response.status}), which is not followed.`,
        {code: 'redirected', isFinal: true}
      );
    }
    if (!response.ok || !body) {
      throw refusalFrom(response, body);
    }
    // Before anything else is done with it, so no later line can print it.
    mask(body.access_token);
    if (!LOOKUPS.has(operation) && !isOrgAddress(body.url)) {
      throw new MalyaviRefusal(
        'The answer to the request names an address for the org that is not Salesforce\'s, so nothing was sent ' +
        'there. Check the address in `malyavi-url`.',
        {code: 'org_address_refused', isFinal: true}
      );
    }
    return body;
  }

  return {
    requireIdentity,

    /**
     * Asks for a signed request or a lookup, and asks again when the failure
     * may pass.
     *
     * @param {string} operation One of `OPERATION`
     * @param {object} [details] What the operation is about, as the route names it
     * @return {Promise<object>} The answer
     * @throws {MalyaviRefusal} When it was refused, or could not be asked
     */
    async ask(operation, details = {}) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await askOnce(operation, details);
        } catch (thrown) {
          if (!(thrown instanceof MalyaviRefusal) || thrown.isFinal || attempt >= MAX_ASKS) {
            throw thrown;
          }
          const seconds = Math.min(thrown.retryAfterSeconds ?? 2 ** attempt, MAX_PAUSE_SECONDS);
          console.log(`${thrown.message} Asking again in ${seconds}s.`);
          await sleep(seconds * 1000);
        }
      }
    }
  };
}

/**
 * Whether an address can be Malyavi's: https, and written the one way the
 * token's audience is compared with. A user name, a query, a fragment, a
 * trailing slash and anything a URL parser would rewrite are refused, so what
 * the token is made out to is what it is sent to, letter for letter.
 *
 * @param {string} address The address, as the workflow gives it
 * @return {boolean} Whether a token may be asked for with it and sent to it
 */
export function isMalyaviAddress(address) {
  if (!address.startsWith('https://') || /[?#@]|\/$/.test(address) || !URL.canParse(address)) {
    return false;
  }
  return new URL(address).href.replace(/\/$/, '') === address;
}

/**
 * Whether an address is an org's: https, on a Salesforce My Domain host.
 *
 * @param {unknown} address The address Malyavi answered
 * @return {boolean} Whether the token and a package may be sent there
 */
function isOrgAddress(address) {
  if (typeof address !== 'string' || !URL.canParse(address)) {
    return false;
  }
  const {protocol, hostname, port, username, password} = new URL(address);
  return protocol === 'https:' && MY_DOMAIN_HOST.test(hostname) && !port && !username && !password;
}

/**
 * The refusal an answer stands for.
 *
 * A request Malyavi understood and declined is final. A failure of its own, a
 * cap on requests and a token that ran out on the way are not.
 *
 * @param {Response} response The answer
 * @param {object|null} body Its body, when it was JSON
 * @return {MalyaviRefusal} The refusal
 */
function refusalFrom(response, body) {
  const code = typeof body?.error === 'string' ? body.error : `http_${response.status}`;
  const sentence = typeof body?.message === 'string' ? body.message.replace(/\s+/g, ' ').trim() : '';
  const retryAfter = Number(response.headers.get('retry-after') || NaN);
  const mayPass = response.status >= 500 || response.status === 429 || response.ok || code === 'identity_token_expired';
  return new MalyaviRefusal(
    sentence.slice(0, MAX_SENTENCE) || `Malyavi did not answer the request (${response.status}).`,
    {code, isFinal: !mayPass, retryAfterSeconds: Number.isFinite(retryAfter) ? Math.max(1, retryAfter) : null}
  );
}

/**
 * Text as JSON.
 *
 * @param {string} text The text
 * @return {object|null} The value, or null when it is not a JSON object
 */
function parsed(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}
