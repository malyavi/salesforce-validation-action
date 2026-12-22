import {tmpdir}         from 'node:os';
import {join}           from 'node:path';
import {resolveMalyavi} from '../lib/config.mjs';
import {connectionFor}  from '../lib/connection.mjs';
import {input}          from '../lib/inputs.mjs';

/**
 * Belt-and-braces cleanup, run from a step with `if: always()`.
 *
 * The validation script tears down in its own `finally`, which covers every
 * way it can end on its own. This covers the ways it cannot: a cancelled job,
 * a step timeout, a runner that went away. In those cases the private key is
 * still on disk, the org session is still live, and — worst of the three — a
 * validation may still be running in the org, holding the deployment lock
 * against every run behind it.
 *
 * A run connected through Malyavi has only the last of the three to clean up,
 * and asks for a new proof to do it with.
 *
 * Never fails: it runs after the verdict has already been decided.
 */
const orgAlias = input('org-alias', 'validation-target');

try {
  await connectionFor({
    malyavi: resolveMalyavi(),
    orgAlias,
    keyPath: join(process.env.RUNNER_TEMP || tmpdir(), `sf-auth-${orgAlias}.key`)
  }).teardown();
} catch (thrown) {
  console.log(`Nothing to clean up: ${thrown.message}`);
}
