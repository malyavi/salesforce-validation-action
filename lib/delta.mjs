import {copyFile, mkdir, rm, writeFile}                           from 'node:fs/promises';
import {join}                                                     from 'node:path';
import {compareCommits, fetchPullRequestFiles, fetchTagRef}       from './github.mjs';
import {changedPaths, commitOf, isAncestor, run}                  from './exec.mjs';
import {ConfigError}                                              from './inputs.mjs';
import {readManifest, renderPackageXml, splitManifest, versionOf} from './manifest.mjs';

/**
 * Turning a commit range into something the Metadata API will take.
 */

/**
 * Resolves the two ends of the range.
 *
 * An explicit `base-sha` wins. Otherwise, with `diff-from-anchor`, the base is
 * the commit the deployment last reached the org at (see `anchorBase`), and
 * failing that the *merge base* with the target branch rather than the branch
 * tip: the manifest describes what this change brings, and diffing against the
 * tip would add everything the branch has gained since. A caller that already
 * knows the base — a triage job that resolved it once for several jobs — passes
 * it in and saves the API call.
 *
 * @param {{ baseSha: string, headSha: string, diffFromAnchor?: boolean, environment?: string, anchorTagPrefix?: string, cwd?: string }} config Resolved configuration
 * @param {{ readAnchor?: Function, contains?: Function, commit?: Function, compare?: Function }} [seams] Replaces the tag read, the ancestry test, the local commit lookup and the API comparison, for a test
 * @return {Promise<{ baseSha: string, headSha: string, baseSource: string }>} The range and how the base was found
 * @throws {ConfigError} When there is nothing to diff against
 */
export async function resolveRange(config, seams = {}) {
  // HEAD rather than GITHUB_SHA: the delta has to describe what is checked
  // out, and on a pull request GITHUB_SHA is the merge commit while a caller
  // who set `ref:` on the checkout has something else again.
  const headSha = config.headSha || 'HEAD';

  if (config.baseSha) {
    return {baseSha: config.baseSha, headSha, baseSource: 'the `base-sha` input'};
  }

  const anchorSha = config.diffFromAnchor ? await anchorBase(config, headSha, seams) : null;
  if (anchorSha) {
    return {baseSha: anchorSha, headSha, baseSource: `the deployment anchor ${anchorTag(config)}`};
  }

  // A merge group's event names no base ref of its own; under `merge-queue`
  // the configuration read it from the payload.
  const baseRef = process.env.GITHUB_BASE_REF || config.queueBaseRef;
  if (!baseRef) {
    throw new ConfigError(
      'No base commit to diff against. On a pull request the target branch supplies one; ' +
      'anywhere else, pass `base-sha` — for a push, `${{ github.event.before }}` is usually right.'
    );
  }

  // The API is asked about the commit, never about `HEAD`: there `HEAD` is the
  // repository's default branch, not what is checked out here, so a change
  // headed for any other branch would be diffed from where that branch left
  // the default one, and carry everything it has gained since.
  const {commit = commitOf, compare = compareCommits} = seams;
  const comparison = await compare(baseRef, await commit(headSha, {cwd: config.cwd}) ?? headSha);
  const baseSha = comparison?.merge_base_commit?.sha;
  if (!baseSha) {
    throw new ConfigError(
      `Could not resolve the merge base between ${baseRef} and ${headSha} through the GitHub API. ` +
      'Pass `base-sha` instead, or check that the token can read the repository.'
    );
  }
  return {baseSha, headSha, baseSource: `merge base with ${baseRef}`};
}

/**
 * The name of the tag the deployment moves to each commit it reaches the org at.
 *
 * @param {{ environment: string, anchorTagPrefix?: string }} config Resolved configuration
 * @return {string} Tag name, without `refs/tags/`
 */
export function anchorTag(config) {
  return `${config.anchorTagPrefix || 'ci/deployed'}/${config.environment}`;
}

/**
 * Finds the commit the org was last deployed at, when the checkout can build a
 * delta from it.
 *
 * A deployment diffs from this tag, so everything merged since a deploy that
 * failed or stood down is in the next one. A validation that diffed from the
 * merge base instead would never check that backlog together with the change in
 * front of it, and two changes that conflict only when deployed together would
 * both pass. Diffing from the tag makes the validation carry what the
 * deployment will.
 *
 * Answers null — so the caller falls back to the merge base — when there is no
 * such tag, it does not point at a commit, the checkout does not hold that
 * commit (a shallow one), or the head does not contain it (a force-push or a
 * reset): none of those is a reason to fail a validation, and each is said in
 * the log.
 *
 * @param {{ environment: string, anchorTagPrefix?: string, cwd?: string }} config Resolved configuration
 * @param {string} headSha The end of the range
 * @param {{ readAnchor?: Function, contains?: Function }} [seams] Replaces the tag read and the ancestry test, for a test
 * @return {Promise<string|null>} The anchor commit, or null
 */
async function anchorBase(config, headSha, {readAnchor = fetchTagRef, contains = isAncestor} = {}) {
  const tag = anchorTag(config);
  const ref = await readAnchor(tag);
  if (!ref) {
    console.log(`No deployment anchor ${tag}; diffing from the merge base.`);
    return null;
  }
  if (ref.type !== 'commit') {
    console.log(`The deployment anchor ${tag} is a ${ref.type}, not a commit; diffing from the merge base.`);
    return null;
  }
  if (!(await contains(ref.sha, headSha, {cwd: config.cwd}))) {
    console.log(
      `The deployment anchor ${tag} (${ref.sha}) is not in this checkout's history up to ${headSha}, ` +
      'either because the checkout is shallow or because the branch no longer contains it; ' +
      'diffing from the merge base.'
    );
    return null;
  }
  return ref.sha;
}

/**
 * Builds the delta manifests with sfdx-git-delta and reads them back.
 *
 * @param {object} config Resolved configuration
 * @return {Promise<object>} The delta: the range, the manifests, and what changed outside the delta's scope
 */
export async function buildDelta(config) {
  const {baseSha, headSha, baseSource} = await resolveRange(config);
  console.log(`Diffing ${baseSha}..${headSha} (${baseSource})`);

  await mkdir(config.deltaDir, {recursive: true});
  await run('sf', [
    'sgd', 'source', 'delta',
    '--from', baseSha,
    '--to', headSha,
    // One flag per directory: a repository with several package directories
    // needs one delta covering all of them, or the manifest it writes cannot
    // resolve a component that lives in the other one.
    ...config.sourceDirs.flatMap((dir) => ['--source-dir', dir]),
    '--output-dir', config.deltaDir,
    ...(config.ignoreWhitespace ? ['--ignore-whitespace'] : [])
  ]);

  // Read from git rather than from a caller's input: a job re-run on its own
  // gets no outputs from the job that computed them, and this has to be right
  // on that path too.
  const extraFiles = config.extraDirs.length > 0
    ? await changedPaths(baseSha, headSha, config.extraDirs)
    : [];
  if (extraFiles.length > 0) {
    console.log(
      `${extraFiles.length} file(s) changed outside the delta's scope; ` +
      'validating every directory as one package.'
    );
  }

  const packageManifest = await readManifest(join(config.deltaDir, 'package/package.xml'));
  const destructiveManifest = await readManifest(
    join(config.deltaDir, 'destructiveChanges/destructiveChanges.xml')
  );

  const prNumber = process.env.INPUT_PR_NUMBER || process.env.PR_NUMBER;
  const changes = prNumber ? await fetchPullRequestFiles(prNumber) : null;
  const {added, modified} = splitManifest(packageManifest, changes || []);

  return {
    baseSha,
    headSha,
    package: packageManifest,
    added,
    modified,
    destructive: destructiveManifest,
    extraChanged: extraFiles.length > 0,
    extraFiles
  };
}

/**
 * Whether a delta has anything for the org to look at.
 *
 * @param {object} delta The delta description
 * @return {boolean} True when nothing changed that the org would see
 */
export function isEmpty(delta) {
  return delta.package.isEmpty && delta.destructive.isEmpty && !delta.extraChanged;
}

/**
 * Decides what to hand the single deployment.
 *
 * Two shapes, and which one is used turns entirely on whether a directory
 * outside the delta's scope changed:
 *
 *  - **Nothing outside it** — the delta manifest, with the deletions attached.
 *    The cheap path, and the one nearly every change takes.
 *  - **Something outside it** — every directory converted into one
 *    metadata-format package, with the delta's deletions written in as
 *    `destructiveChangesPost.xml`.
 *
 * Either way it is **one** request, and under a check-only validation that
 * matters: the CLI offers no shape that carries all three of a manifest, an
 * out-of-scope directory and a destructive manifest at once —
 *
 *  - `--manifest` reaches only what the manifest lists, and the delta is built
 *    with sfdx-git-delta's own `--source-dir`, so nothing outside it is ever in
 *    there. Widening the delta would deploy those directories too.
 *  - `--source-dir` takes every directory happily but refuses
 *    `--post-destructive-changes`: "All of the following must be provided when
 *    using --post-destructive-changes: --manifest".
 *  - Two validations cannot substitute for one, because a check-only run saves
 *    nothing for the second pass to compile against — so code in one directory
 *    that depends on a change in the other fails for a reason that will not
 *    exist after a merge.
 *
 * A metadata-format directory has none of those limits: the Metadata API reads
 * `destructiveChangesPost.xml` from the package root, so deletions travel with
 * the additions in one transaction.
 *
 * @param {object} delta The delta description
 * @param {object} config Resolved configuration
 * @return {Promise<{ args: string[], label: string }>} CLI arguments and a label for the summary
 */
export async function resolveScope(delta, config) {
  const label = scopeLabel(delta, config);
  if (!config.delta) {
    return {args: [...config.sourceDirs, ...config.extraDirs].flatMap((dir) => ['--source-dir', dir]), label};
  }

  if (delta.extraChanged) {
    return {args: await buildCombinedPackage(delta.destructive, config), label};
  }

  const args = ['--manifest', delta.package.path];
  if (!delta.destructive.isEmpty && config.destructive !== 'ignore') {
    args.push(
      config.destructive === 'pre' ? '--pre-destructive-changes' : '--post-destructive-changes',
      delta.destructive.path
    );
  }
  return {args, label};
}

/**
 * What a run validates, as the summary says it.
 *
 * @param {object} delta The delta description
 * @param {object} config Resolved configuration
 * @return {string} The label
 */
export function scopeLabel(delta, config) {
  if (!config.delta) {
    return [...config.sourceDirs, ...config.extraDirs].map((dir) => `\`${dir}/\``).join(', ') + ' in full';
  }
  return delta.extraChanged ? 'every directory as one metadata package' : 'the delta';
}

/**
 * The same scope as `resolveScope`, always as a metadata-format directory: what
 * a connection that sends the package itself, rather than through the CLI,
 * makes its zip from.
 *
 * @param {object} delta The delta description
 * @param {object} config Resolved configuration
 * @return {Promise<string>} The assembled directory
 */
export async function assemblePackage(delta, config) {
  if (!config.delta || delta.extraChanged) {
    await buildCombinedPackage(config.delta ? delta.destructive : null, config);
  } else if (delta.package.isEmpty) {
    await writeEmptyPackage(delta, config);
  } else {
    await convertPackage(['--manifest', delta.package.path], delta.destructive, config);
  }
  return config.mdapiDir;
}

/**
 * Assembles every source directory, plus any deletions, into one
 * metadata-format package.
 *
 * @param {{ path: string, isEmpty: boolean }} destructive Destructive manifest to include
 * @param {object} config Resolved configuration
 * @return {Promise<string[]>} CLI arguments selecting the assembled package
 */
export async function buildCombinedPackage(destructive, config) {
  const dirs = [...config.sourceDirs, ...config.extraDirs];
  await convertPackage(dirs.flatMap((dir) => ['--source-dir', dir]), destructive, config);

  // No --single-package: the CLI wraps the directory when zipping it, and that
  // flag asserts the opposite, failing with "No package.xml found".
  return ['--metadata-dir', config.mdapiDir];
}

/**
 * Converts source into the metadata-format directory, with any deletions
 * beside it.
 *
 * @param {string[]} selection CLI arguments selecting the source
 * @param {{ path: string, isEmpty: boolean }|null} destructive Destructive manifest to include
 * @param {object} config Resolved configuration
 * @return {Promise<void>}
 */
async function convertPackage(selection, destructive, config) {
  // convert merges into an existing directory, so a re-run would deploy the
  // union of this commit and the last one.
  await rm(config.mdapiDir, {recursive: true, force: true});

  await run('sf', ['project', 'convert', 'source', ...selection, '--output-dir', config.mdapiDir], {
    // The CLI applies the project's `replacements` when it deploys source, and
    // on a conversion only when told to. Here the conversion is what is sent.
    env: config.malyavi ? {SF_APPLY_REPLACEMENTS_ON_CONVERT: 'true'} : undefined
  });
  await includeDeletions(destructive, config);
}

/**
 * Writes the package of a change that only deletes: a manifest naming nothing,
 * which the Metadata API requires beside a destructive one. There is no source
 * to convert.
 *
 * @param {object} delta The delta description
 * @param {object} config Resolved configuration
 * @return {Promise<void>}
 */
async function writeEmptyPackage(delta, config) {
  const version = versionOf(delta.package.xml) || versionOf(delta.destructive.xml) || config.apiVersion;
  await rm(config.mdapiDir, {recursive: true, force: true});
  await mkdir(config.mdapiDir, {recursive: true});
  await writeFile(join(config.mdapiDir, 'package.xml'), renderPackageXml([], version), 'utf8');
  await includeDeletions(delta.destructive, config);
}

/**
 * Puts a destructive manifest at the root of the metadata-format directory,
 * under the name that says when it is applied.
 *
 * @param {{ path: string, isEmpty: boolean }|null} destructive Destructive manifest to include
 * @param {object} config Resolved configuration
 * @return {Promise<void>}
 */
async function includeDeletions(destructive, config) {
  if (!destructive || destructive.isEmpty || config.destructive === 'ignore') {
    return;
  }
  const name = config.destructive === 'pre' ? 'destructiveChangesPre.xml' : 'destructiveChangesPost.xml';
  await copyFile(destructive.path, join(config.mdapiDir, name));
  console.log(`Included ${destructive.path} as ${config.mdapiDir}/${name}`);
}
