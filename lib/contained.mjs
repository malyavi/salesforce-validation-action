import {readFile, realpath}    from 'node:fs/promises';
import {isAbsolute, join, sep} from 'node:path';
import {run}                   from './exec.mjs';
import {ConfigError}           from './inputs.mjs';

/**
 * Making sure that what goes into the package comes out of the repository.
 *
 * Building a package runs none of the repository's code, but it does read the
 * files the repository points at: a symbolic link in the source is followed,
 * and `replaceWithFile` in sfdx-project.json copies any path into a component.
 * On a runner that can ask Malyavi for a signed request, one of those paths is
 * the environment of the process that holds the means to ask. So before
 * anything is built, everything that points somewhere has to point inside the
 * checkout.
 */

/** The mode git gives a symbolic link. */
const LINK_MODE = '120000';

/**
 * Refuses a checkout whose package could carry a file from outside it.
 *
 * Read from the working directory, which the script has already changed into.
 *
 * @param {{ sourceDirs: string[], extraDirs: string[] }} config Resolved configuration
 * @return {Promise<void>}
 * @throws {ConfigError} Naming the first path that leads outside
 */
export async function requireContained({sourceDirs, extraDirs}) {
  const root = await realpath((await git(['rev-parse', '--show-toplevel'])).trim());
  const cwd = await realpath('.');

  for (const dir of [...sourceDirs, ...extraDirs]) {
    await requireInside(root, isAbsolute(dir) ? dir : join(cwd, dir), `The source directory \`${dir}\``, true);
  }
  for (const link of await links(root)) {
    await requireInside(root, join(root, link), `The symbolic link \`${link}\``);
  }
  await requireInside(root, join(cwd, 'sfdx-project.json'), 'The project file `sfdx-project.json`', true);
  for (const path of await replacementFiles(cwd)) {
    await requireInside(
      root,
      isAbsolute(path) ? path : join(cwd, path),
      `\`replaceWithFile\` in sfdx-project.json, \`${path}\`,`
    );
  }
}

/**
 * Refuses a path that resolves outside the checkout, or into git's own
 * directory.
 *
 * @param {string} root The checkout, resolved
 * @param {string} path The path
 * @param {string} what What it is, for the message
 * @param {boolean} [mayBeAbsent] Whether a path that does not exist is left for the CLI to report; one that a
 *        link or a replacement names may exist by the time it is read, so it is refused
 * @return {Promise<void>}
 * @throws {ConfigError} When it leads outside
 */
async function requireInside(root, path, what, mayBeAbsent = false) {
  let target;
  try {
    target = await realpath(path);
  } catch (thrown) {
    if (mayBeAbsent && thrown.code === 'ENOENT' && join(path).startsWith(root + sep)) {
      return;
    }
    target = '';
  }
  const isInside = target === root || target.startsWith(root + sep);
  if (!isInside || target.startsWith(join(root, '.git') + sep)) {
    throw new ConfigError(
      `${what} does not lead to a file of this repository, and a validation through Malyavi takes nothing from ` +
      'outside it.'
    );
  }
}

/**
 * Every symbolic link the commit holds.
 *
 * @param {string} root The checkout
 * @return {Promise<string[]>} Paths from the root
 */
async function links(root) {
  const listing = await git(['ls-files', '--stage', '-z'], root);
  return listing.split('\0').filter((entry) => entry.startsWith(LINK_MODE)).map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

/**
 * The files the project's `replacements` copy into components.
 *
 * **Read the way the CLI reads it**, trimmed first: `trim` takes a byte-order
 * mark off, which `JSON.parse` alone refuses. A file only the CLI could read
 * would be one whose replacements nobody checked, so one that cannot be read
 * here stops the run. The setting counts wherever in the file it is.
 *
 * @param {string} cwd The project
 * @return {Promise<string[]>} The paths as written
 * @throws {ConfigError} When the project file is missing or is not JSON
 */
async function replacementFiles(cwd) {
  const files = [];
  try {
    JSON.parse((await readFile(join(cwd, 'sfdx-project.json'), 'utf8')).trim(), (key, value) => {
      if (key === 'replaceWithFile' && typeof value === 'string') {
        files.push(value);
      }
      return value;
    });
  } catch (thrown) {
    throw new ConfigError(
      `The project file \`sfdx-project.json\` could not be read: ${thrown.message}. A validation through Malyavi ` +
      'needs it, to know which files go into the package.'
    );
  }
  return files;
}

/**
 * One git command's output, quietly.
 *
 * @param {string[]} args Arguments
 * @param {string} [cwd] Where to run it
 * @return {Promise<string>} Its stdout
 */
function git(args, cwd) {
  return run('git', args, {echo: false, capture: true, cwd});
}
