import {after, afterEach, before, describe, it}                                   from 'node:test';
import {execFileSync}                                                             from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir}                                                                   from 'node:os';
import {join}                                                                     from 'node:path';
import assert                                                                     from 'node:assert/strict';
import {ConfigError}                                                              from '../lib/inputs.mjs';
import {requireContained}                                                         from '../lib/contained.mjs';
import {run, withholdFromCommands}                                                from '../lib/exec.mjs';

/** What keeps the runner's own files and the job's tokens out of a package. */

const home = process.cwd();
const CONFIG = {sourceDirs: ['force-app'], extraDirs: []};
let root;

const git = (...args) => execFileSync('git', args, {cwd: root, stdio: 'pipe'});
const project = (extra = {}) => writeFileSync(join(root, 'sfdx-project.json'), JSON.stringify({
  packageDirectories: [{path: 'force-app'}], ...extra
}));

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'contained-')));
  git('init', '--quiet');
  mkdirSync(join(root, 'force-app'));
  writeFileSync(join(root, 'force-app/a.txt'), 'a');
  project();
  git('add', '-A');
  process.chdir(root);
});
afterEach(() => {
  project();
  for (const name of ['link', 'force-app/link']) {
    rmSync(join(root, name), {force: true});
  }
  git('add', '-A');
});
after(() => {
  process.chdir(home);
  rmSync(root, {recursive: true, force: true});
});

const refuses = (config, pattern) => assert.rejects(() => requireContained(config), (thrown) => {
  assert.ok(thrown instanceof ConfigError);
  assert.match(thrown.message, pattern);
  return true;
});

describe('requireContained', () => {
  it('takes a repository that points only into itself', async () => {
    symlinkSync('a.txt', join(root, 'force-app/link'));
    git('add', '-A');
    project({replacements: [{filename: 'force-app/a.txt', stringToReplace: 'a', replaceWithFile: 'force-app/a.txt'}]});
    await requireContained(CONFIG);
  });

  it('refuses a link to a file of the runner, wherever it is and even when nothing is there yet', async () => {
    for (const target of ['/proc/self/environ', '/etc/passwd', '../../outside', '.git/config']) {
      symlinkSync(target.startsWith('.git') ? join(root, target) : target, join(root, 'force-app/link'));
      git('add', '-A');
      await refuses(CONFIG, /symbolic link `force-app\/link`/);
      rmSync(join(root, 'force-app/link'));
    }
  });

  it('refuses a replacement that copies a file from outside', async () => {
    for (const path of ['/proc/self/environ', '../outside.txt', '.git/config']) {
      project({replacements: [{filename: 'force-app/a.txt', stringToReplace: 'a', replaceWithFile: path}]});
      await refuses(CONFIG, /`replaceWithFile`/);
    }
  });

  it('reads the project file as the CLI does, a byte-order mark and all', async () => {
    const outside = {replacements: [{filename: 'force-app/a.txt', stringToReplace: 'a', replaceWithFile: '/etc/passwd'}]};
    writeFileSync(join(root, 'sfdx-project.json'), `\uFEFF\n${JSON.stringify(outside)}\n`);
    await refuses(CONFIG, /`replaceWithFile`.*`\/etc\/passwd`/);
    writeFileSync(join(root, 'sfdx-project.json'), '\uFEFF{"packageDirectories": []}');
    await requireContained(CONFIG);
    writeFileSync(join(root, 'sfdx-project.json'), `{"__proto__": ${JSON.stringify(outside)}}`);
    await refuses(CONFIG, /`replaceWithFile`/);
  });

  it('refuses a project file it cannot read, rather than taking it for one without replacements', async () => {
    writeFileSync(join(root, 'sfdx-project.json'), '{"replacements": [');
    await refuses(CONFIG, /`sfdx-project\.json` could not be read/);
    rmSync(join(root, 'sfdx-project.json'));
    await refuses(CONFIG, /`sfdx-project\.json` could not be read/);
  });

  it('refuses a source directory outside, and leaves a missing one inside to the CLI', async () => {
    await refuses({sourceDirs: ['..'], extraDirs: []}, /source directory `\.\.`/);
    await refuses({sourceDirs: ['force-app'], extraDirs: ['/etc']}, /source directory `\/etc`/);
    await requireContained({sourceDirs: ['not-here'], extraDirs: []});
  });
});

describe('withholdFromCommands', () => {
  it('keeps a variable from every command, and leaves it to this process', async () => {
    process.env.CONTAINED_SECRET = 'hidden';
    try {
      const read = () => run(process.execPath, ['-p', 'process.env.CONTAINED_SECRET'], {echo: false, capture: true});
      assert.equal((await read()).trim(), 'hidden');
      withholdFromCommands(['CONTAINED_SECRET']);
      assert.equal((await read()).trim(), 'undefined');
      assert.equal(process.env.CONTAINED_SECRET, 'hidden');
    } finally {
      delete process.env.CONTAINED_SECRET;
    }
  });
});
