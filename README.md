# salesforce-validation-action

Validates the metadata a pull request changes against a real org — a check-only
deployment, which runs the Apex tests and saves nothing — and reports both the
outcome and the scope.

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0          # the delta needs the history behind the merge base

- uses: malyavi/salesforce-validation-action@v1
  with:
    jwt-key: ${{ secrets.SF_JWT_KEY }}
    username: ${{ vars.SF_USERNAME }}
    client-id: ${{ vars.SF_CLIENT_ID }}
    instance-url: ${{ vars.SF_INSTANCE_URL }}
```

## What a run does

1. **Stands down if it is already out of date** — a newer commit on the pull
   request, or a pull request that was closed while this run queued.
2. **Installs the Salesforce CLI and sfdx-git-delta.**
3. **Builds the delta** between the merge base and what is checked out.
4. **Finishes green without logging in** when no metadata changed. A pull
   request that only touches tests, documentation or tooling costs seconds.
5. **Authenticates**, then **prunes the deletions** the org has already applied,
   and **rewrites flow deletions** into ones the org accepts — see below.
6. **Runs one check-only deployment** and reports it: the scope in the pull
   request comment, the Metadata API's own errors in the job summary, and the
   quick-deploy id as an output. A delta made only of markup — Lightning web
   components, Aura bundles, Visualforce pages and components, email
   templates — runs **without the Apex tests**, whatever `test-level` says;
   nothing in it is reachable from one.
7. **Records a passing run**, when asked to, so that the deploy action can
   promote it once the change lands instead of running the tests again.

## The decisions worth knowing about

**Pruning deletions is not optional housekeeping.** sfdx-git-delta derives
`destructiveChanges.xml` from the git diff alone, so it lists everything the
branch removed whether or not the component is still in the org. Deleting a
component that is not there is a hard error — `No <Type> named: X found` — and
that happens whenever something left the org by another route: removing a custom
object takes its layouts with it, so a later commit tidying up the orphaned
layout files describes a deletion the org performed months ago. The check is one
`listMetadata` call per type and it only ever *removes* members, so a pruned run
is a subset of what was going to be attempted anyway.

It **fails open**: a type that cannot be listed keeps all of its members. A
spurious failure then behaves like no pruning, where guessing the other way
would silently skip a deletion that was genuinely required and leave the org
ahead of the source with nothing in the log to say so.

**A deleted flow is deleted version by version, and deactivated first.** The org refuses the deletion of a flow by its bare name, which is how
sfdx-git-delta lists it — "insufficient access rights on cross-reference id" —
for two reasons. A flow is deleted **version by version**: since API 44 each
version is its own component, and the bare name deletes none of them. And an
**active** flow cannot be deleted at all; deploying a version as `Obsolete` or
`Draft` does not change that, since it adds an inactive version and leaves the
active one running.

So each deleted flow is looked up in the org, and its deletion is rewritten to
name every version the org holds (`My_Flow-1`, `My_Flow-2`, …). An active one also
gets a `FlowDefinition` with `activeVersionNumber` 0 in the package, which a
change can also carry itself. The deactivation takes effect inside the
deployment, check-only or not, so the tests of whatever replaces the flow run
without it, and the deletions are post-destructive, so they run after it, in the
same transaction. A failure anywhere rolls all of it back.

A flow whose versions cannot be read keeps its deletion as it was.
`retire-flows: false` turns this off. Paused or failed flow interviews that
reference a version still block its deletion; they have to be cleared in the org.

**`extra-dirs` is one request, not two.** Point it at a directory outside the
package — a samples tree, a connected-app definition deployed by hand — and when
one of them changes, every directory is converted into a single metadata-format
package with the deletions written in as `destructiveChangesPost.xml`. That
shape exists because the CLI offers no other way to put a manifest, an
out-of-scope directory and a destructive manifest in front of the org together:
`--manifest` cannot reach outside the delta, `--source-dir` refuses
`--post-destructive-changes`, and two validations cannot substitute for one
because a check-only run saves nothing for the second pass to compile against.
Validating a directory is **not** a promise to deploy it; the comment says so.

**A cancelled job cancels the deployment.** A cancelled runner just disappears,
while the org keeps validating for its full wait, holding the deployment lock
against every run behind it. The job id is read out of the CLI's output as it
appears and saved to the job's environment, so the cleanup step can cancel it
even when the process that started it is gone. Releases up to 2.3.0 sent the
cancel with a `--no-prompt` that `sf project deploy cancel` does not take; the CLI
refused it before the org was asked, so every cancelled run, and every run that
gave up waiting, left its validation running in the org.

**The org is asked how the validation is going twice a minute, not every
second.** The CLI's own `--wait` reads the status once a second for as long as
the org works, and every reading is a request against the org's daily API
allowance: a validation that ran the Apex tests for fifteen minutes spent about
nine hundred of them on asking, so a Developer Edition org's 15,000 a day lasted
a handful of pull requests. The validation is started with `--async` instead,
its status read with `sf project deploy report` five, ten and twenty seconds in
and then every `poll-interval` seconds (30 by default), each reading a line in
the job log, and once it ends the CLI prints the full report — components,
failures and tests — as it did when it waited itself. The same fifteen minutes
cost about thirty-five requests. A reading that fails is tried again; after five
in a row, or once `wait-minutes` has passed, the run cancels the validation and
fails.

## Without an org login: validating through Malyavi

An org connected to Malyavi can be validated against with nothing stored in the
repository: no key, no connected app, no secret. Call the published workflow
from one of your own, on the pull requests into the branch registered with
Malyavi:

```yaml
name: Validate
on:
  pull_request:
    branches: [main]

jobs:
  malyavi:
    permissions:
      contents: write        # a passing validation is recorded as a tag
      pull-requests: write   # the result is a comment
      id-token: write        # the job proves to Malyavi which workflow it is
    uses: malyavi/salesforce-validation-action/.github/workflows/validate.yml@v2.7.0
    with:
      org-id: 00Dxx0000001gERAAY
      malyavi-url: https://malyavi.example   # as Malyavi gives it for the org
```

| Input | Default | What it does |
| --- | --- | --- |
| `org-id` | — | The org's 18-character id. This repository must be registered with Malyavi for it. |
| `malyavi-url` | — | Malyavi's address, `https` and with no trailing slash. The workflow file Malyavi writes when deployments are turned on holds the right one. |
| `source-dirs` | `force-app` | The package directories. |
| `api-version` | `68.0` | Used only to write a project file for a repository that has none. |

It runs the repository's Lightning Web Component tests, when it has a Jest
runner, validates the delta at `RunLocalTests`, records a passing run for a
quick deploy, and leaves one comment. The check is named after both jobs, as in
`malyavi / Validate against the org`; that is the name for a branch protection
rule to require.

- **Name the release in full.** Malyavi signs for the releases it accepts, by
  their exact tag: `@v2`, a branch or a commit is refused.
- **A copy of the workflow is refused**, edited or not. So is a pull request
  from a fork, which GitHub gives no identity token.
- **A newer commit cancels the run in progress**, and that cancels its
  validation in the org.

### How it reaches the org

With `malyavi-org-id` in place of a credential, which is what the workflow
passes, the action builds the package with the CLI and makes every call to the
org itself. For each one it shows Malyavi the identity token GitHub signs for
the job, and is answered an access token and a proof
([DPoP](https://www.rfc-editor.org/rfc/rfc9449)) good for one request within a
few minutes. The package goes from the runner to Salesforce; Malyavi never sees
it. What is decided around those calls — the delta, the pruning, the flows, the
test level, the report, the record — is the same code in both modes.

A refusal by Malyavi is the run's failure, in Malyavi's own words, and is marked
as one: the comment says that Malyavi did not run the validation, and the
structured result carries the refusal's code as `refusal`, so that nothing sets
out to correct changes that were never judged. A proof that
expired, a cap on requests and a lost connection are tried again, each time with
a new proof. The one request that is not repeated is an upload whose connection
was lost, since the org may have received it.

The input also works in a workflow of your own, but Malyavi does not sign for
one: it is there for the published workflow.

### What keeps the token safe

A proof is good for a real deployment as much as for a check, so the workflow is
built on the assumption that the pull request is hostile:

- **The pull request's code never runs where a proof can be asked for.** Package
  scripts and Jest tests run in a job with `contents: read` and nothing else. Its
  result reaches the comment as data, cut to size and escaped.
- **The deployment is always check-only.** The option is written in the code, and
  no input reaches it.
- **The identity token is good only where it is sent.** Malyavi's address is an
  input, so a pull request can change it in its copy of the calling workflow.
  The token is made out to that same address, and Malyavi refuses one made out
  to any other. A redirect is not followed.
- **Nothing is sent to an address that is not Salesforce's.** The org's address
  comes with each proof, and has to be `https` on a `my.salesforce.com` host.
- **Commands the action runs do not see the job's tokens**, and the CLI is
  installed from an empty directory, where the repository's `.npmrc` does not
  apply.
- **The package holds only the repository's files.** A symbolic link, a source
  directory or a `replaceWithFile` that leads outside the checkout stops the run,
  and so does an `sfdx-project.json` that cannot be read.
- **The access token is masked, held in memory and left alone.** The run never
  logs out or revokes it: it is the org's own connection to Malyavi, which other
  work uses too.

## Validating what the next deployment will carry

A deployment builds its delta from the tag it moves to each commit it reaches
the org at (`ci/deployed/<environment>`), so when one deployment fails or stands
down for a newer commit, its changes ride along with the next. A validation that
diffs from the merge base never sees them together with the change in front of
it: a field renamed in one pull request and still referenced in another passes
each check, then fails the deployment that carries both.

With `diff-from-anchor` on, which is the default, the base is that tag, so the delta is what the next
deployment would send. It is used only when `environment` is set, the tag points at a commit, the
checkout holds it (`fetch-depth: 0`) and the head contains it; otherwise the run
says why in the log and diffs from the merge base as before. A `base-sha` you
pass still wins. `environment` names the tag, so use the deploy action's value
for the same org.

```yaml
- uses: malyavi/salesforce-validation-action@v2
  with:
    environment: ${{ github.base_ref }}
    diff-from-anchor: 'true'
```

## Recording a validation for a quick deploy

The org keeps a succeeded validation for ten days, and in that window the same
package can be deployed by its job id alone — `sf project deploy quick` — with
no tests. With `record-validation: true`, a passing run writes an annotated tag,
`ci/validated/<environment>/<tree>`, whose message carries what would have to
match for that to be safe: the job id, the two commits and their trees, the
package directories, the handling of deletions and whitespace, and the test
level. [salesforce-deploy-action](https://github.com/malyavi/salesforce-deploy-action)
with `quick-deploy: true` looks the tag up by the tree it is about to deploy
and promotes the validation when everything else matches too.

```yaml
permissions:
  contents: write        # the record is a tag
  pull-requests: write

- uses: malyavi/salesforce-validation-action@v1
  with:
    jwt-key: ${{ secrets.SF_JWT_KEY }}
    username: ${{ vars.SF_USERNAME }}
    client-id: ${{ vars.SF_CLIENT_ID }}
    environment: ${{ github.base_ref }}   # the deploy action's name for the same org
    record-validation: 'true'
```

Named by the **tree** on purpose. A pull request is validated as its merge
commit, which is never the commit that lands on the branch — a squash, a
rebase and a merge each make a new one — but all of them produce the same tree
as long as the base did not move. So the deploy action's "nothing changed since
the validation" is one lookup, and a base that moved underneath the pull
request produces a tree nothing recorded, which is the right answer.

**A UI-only change skips the Apex tests.** When every component in the delta —
added, modified or deleted — is a `LightningComponentBundle`,
`AuraDefinitionBundle`, `ApexPage`, `ApexComponent` or `EmailTemplate`, the
validation runs at `NoTestRun` whatever `test-level` asked for, and the job
summary says so. These types are HTML, CSS and JavaScript; no Apex test can
observe a change to any of them, so running the suite could only ever report
something the change did not cause. One Apex class, field or flow anywhere in
the delta, a run that folded an `extra-dirs` tree into the package, or a run
with `delta` off, and the configured level stands. The record carries the
level that actually ran, so a deployment asking for `RunLocalTests` will not
promote it; it deploys afresh, with its tests, and says why. Such a run is
`sf project deploy start --dry-run` rather than `sf project deploy validate`:
the CLI reserves `validate` for the levels that run tests and refuses
`NoTestRun` on it outright, where a dry run is the same check-only request to
the org, with the same job id to record and the same report to read back.

**Two kinds of run are not recorded, on purpose.** A run that folded an
`extra-dirs` tree into one package validated something a deployment does not
carry, and promoting it would deploy that tree along with the delta — which,
for a tree that is deployed by hand, is exactly the thing validating it was
not a promise to do. A run with `delta` off validated the whole source
directory, which is not a delta either. Both say so in the log.

Writing the tag needs `contents: write`; without it the run warns and passes,
and the deployment runs its tests. Records older than ten days are swept each
time a new one is written.

## Merging through a merge queue

Off by default, and with it off nothing here applies. With `merge-queue: true`
a change is validated twice, and the two runs do different jobs:

| | Pull request | Merge group |
| --- | --- | --- |
| Tests | `pull-request-test-level`, by default `RunRelevantTests`: the tests the org finds relevant to the package | `test-level`, as configured |
| Recorded for a quick deploy | never, whatever `record-validation` says | when `record-validation` is on |

The pull request's run only has to say whether the change is worth queueing.
The merge group's run validates the commit that lands, on top of everything
queued ahead of it, so it is the one a deployment promotes. A deployment that
finds no usable record runs in full, as it always has. Any event other than
`merge_group` counts as the pull request's side, and a `test-level` of
`NoTestRun` stays `NoTestRun`.

```yaml
on:
  pull_request:
  merge_group:

permissions:
  contents: write        # the merge group's record is a tag
  pull-requests: write

- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- uses: malyavi/salesforce-validation-action@v2.5.0   # the first release with `merge-queue`
  with:
    jwt-key: ${{ secrets.SF_JWT_KEY }}
    username: ${{ vars.SF_USERNAME }}
    client-id: ${{ vars.SF_CLIENT_ID }}
    environment: main      # not github.base_ref, which a merge group leaves empty
    merge-queue: 'true'
    record-validation: 'true'
```

Worth knowing:

- **Pin a release that has the input.** An older one only warns about an input
  it does not know, and then fails every merge group for want of a base.
- **The job needs the same name on both events**, since the queue waits for the
  check the branch requires.
- **Name the environment outright.** It names the deployment anchor the merge
  group diffs from, and the record. A group behind another in the queue is then
  validated together with the ones ahead of it, which is what the org will
  receive; without an anchor the run diffs from the merge base with the
  queue's branch.
- **The org voids its validations when a deployment lands.** When two groups
  merge and deploy one after the other, the first is promoted and the second
  runs its tests. A deploy workflow that lets the newest push replace a waiting
  one deploys both as one delta, which the newest group's record covers.
- **A later validation may void an earlier one too.** The platform's own
  pages do not say so, but other tools' documentation does. If it holds, a
  push to one pull request can void the queue's validation of another before
  it deploys, and that deployment runs its tests again.
- **`RunRelevantTests` is a beta of the platform's**, and it keeps the rule
  that every class and trigger in the package is covered to 75%. A class
  covered partly by a test the org does not pick as relevant fails that rule
  on the pull request though the full run would pass. Mark the test it missed,
  with `@IsTest(testFor='ApexClass:<name>')` or `@IsTest(critical=true)`, or
  set `pull-request-test-level` to another level.
- **A merge group has no pull request**, so its result is in the job summary
  and not in the shared comment.

## Inputs

### The credential

The JWT bearer flow, an sfdx auth URL, or an org connected to Malyavi. An
incomplete credential is refused by name, before anything is installed, and so is
a credential passed together with `malyavi-org-id`.

| Input | Default | What it does |
| --- | --- | --- |
| `jwt-key` | — | Private key, as PEM or base64-encoded PEM. |
| `username` | — | Username to authenticate as. |
| `client-id` | — | Consumer key of the connected app. |
| `instance-url` | `https://login.salesforce.com` | `https://test.salesforce.com` for a sandbox. |
| `auth-url` | — | An sfdx auth URL instead of the three above. |
| `malyavi-org-id` | — | The 18-character id of an org connected to Malyavi, instead of a credential. For the published workflow; see above. |
| `malyavi-url` | — | Malyavi's address. Required with `malyavi-org-id`, and not used by a run with a credential. |
| `org-alias` | `validation-target` | Alias for the duration of the run; also names the key file, so two orgs in one job do not collide. |

### The scope

| Input | Default | What it does |
| --- | --- | --- |
| `source-dirs` | `force-app` | The package directories the delta is built from. Several get one flag each, so a repository with more than one produces a single delta whose manifest resolves a component in either. |
| `extra-dirs` | — | Directories outside the delta, validated whole when one of them changes. |
| `delta` | `true` | Off validates the whole source directory — how a repository checks an org it has never deployed to. |
| `base-sha` | merge base | Commit to diff against. Pass it to save an API call, or to give a push event a base. Wins over `diff-from-anchor`. |
| `diff-from-anchor` | `true` | Diff from the commit the deployment last reached the org at, so the validation carries what the next deployment will; see below. Used when `environment` is set; `false` diffs from the merge base. |
| `anchor-tag-prefix` | `ci/deployed` | The deploy action's tag prefix, for a caller that changed it. |
| `head-sha` | `HEAD` | Commit to diff up to. |
| `ignore-whitespace` | `true` | Whether a whitespace-only change counts. |
| `destructive-changes` | `post` | `post`, `pre` or `ignore`. |
| `prune-destructive` | `true` | Whether to drop deletions the org has already applied. |
| `retire-flows` | `true` | Whether to rewrite flow deletions into ones the org accepts: every version, deactivated first. |
| `test-level` | `RunLocalTests` | `NoTestRun`, `RunSpecifiedTests`, `RunRelevantTests`, `RunLocalTests` or `RunAllTestsInOrg`. A UI-only delta runs at `NoTestRun` regardless; see above. |
| `tests` | — | Classes for `RunSpecifiedTests`. |
| `wait-minutes` | `30` | How long to wait for the org. |
| `poll-interval` | `30` | The longest pause, in seconds, between two readings of the validation's status; at least 5. Each reading is one API request; see above. |
| `api-version` | from `sfdx-project.json` | Only used when rewriting a pruned manifest. |
| `json-report` | — | A path to write the org's own structured result to; see below. |

### The run

| Input | Default | What it does |
| --- | --- | --- |
| `install-toolchain` | `true` | Installs the CLI and sfdx-git-delta. Off for a repository that pins them. |
| `sf-cli-version`, `sgd-version` | `latest` | Versions to install. |
| `skip-if-superseded` | `true` | Stand down when a newer commit has landed, or the pull request closed. |
| `logout` | `true` | Revoke the session and delete the key when the run ends. Nothing to do with `malyavi-org-id`, where there is no session of the run's own. |
| `label` | `PR Validation` | How the check names itself. |
| `environment` | — | What the org is called, for the messages — and for the validation record's name, so use the deploy action's value for the same org. |
| `record-validation` | `false` | Record a passing run as `ci/validated/<environment>/<tree>` for the deploy action to promote. Needs `contents: write`. |
| `validation-tag-prefix` | `ci/validated` | Where the records are written; the environment and the tree follow it. |
| `merge-queue` | `false` | Split the work for a merge queue: relevant tests and no record on a pull request, `test-level` and the record on a merge group; see above. |
| `pull-request-test-level` | `RunRelevantTests` | The level a pull request is validated at under `merge-queue`. |
| `working-directory` | `.` | Directory holding the project. |
| `comment`, `comment-section`, `comment-tag`, `comment-section-order`, `pr-number`, `github-token` | | The shared comment; see below. |

## Outputs

| Output | What it holds |
| --- | --- |
| `outcome` | `passed`, `failed` or `skipped`. |
| `deploy-id` | The validation's job id. A passing validation is promoted with `sf project deploy quick --job-id <this>`, without re-running its tests. |
| `validation-tag` | The tag the run was recorded as, when `record-validation` is on and the run was one a deployment can promote. |
| `components`, `deletions` | The size of the delta. |
| `base-sha` | The commit it was taken against. |
| `manifest-path`, `destructive-path` | The generated manifests. |
| `json-report-path`, `component-failures`, `test-failures` | The structured result, when `json-report` asked for one. |

`components`, `deletions`, `base-sha` and the two manifest paths are published
**before** the org is touched, so a later step can upload the manifests or
report the scope even when the validation itself failed.

## A result a machine can act on

`json-report` writes the org's own answer — the component failures, the test
failures and the coverage warnings, capped and clipped — to a file:

```yaml
- uses: malyavi/salesforce-validation-action@v1
  id: validate
  continue-on-error: true
  with:
    jwt-key: ${{ secrets.SF_JWT_KEY }}
    username: ${{ vars.SF_USERNAME }}
    client-id: ${{ vars.SF_CLIENT_ID }}
    json-report: validation.json

- name: Do something with the failures
  if: always()
  run: cat validation.json
```

```json
{
  "status": "failed",
  "message": null,
  "errors": [{"component": "AccountService", "type": "ApexClass", "problem": "Variable does not exist: x", "line": 42}],
  "tests": [{"name": "AccountServiceTest", "method": "insertsTheRecord", "message": "Assertion Failed", "stackTrace": "…"}],
  "coverage": ["AccountService: Test coverage of 60% is below 75%"]
}
```

It is read with a second CLI call (`project deploy report`) rather than with
`--json` on the deployment itself, deliberately: `--json` prints nothing until
the run ends, so a two-hour validation would have an empty job log and a
cancelled job could not cancel the deployment it started. The extra call costs
one API round trip and keeps both.

**A run the CLI refused before the org was asked anything has no report**, and
its transcript is the only account of what went wrong — a file whose metadata
type the CLI could not infer, a project file it could not parse. `message` then
carries the CLI's own error, from its `Error (…):` line to the end with the
colour codes removed, so a consumer still has something to act on:

```json
{
  "status": "failed",
  "message": "Error (TypeInferenceError): force-app/main/default/emailAlerts/New_Contact_Alert.emailAlert-meta.xml: Could not infer a metadata type\nA metadata type lookup for …",
  "errors": [],
  "tests": [],
  "coverage": []
}
```

Before this the file said only that the deployment did not succeed, with no
component named, and the pipeline that hands failures to whatever will fix them
had nothing to hand over.

**A run Malyavi refused** also has a `refusal`, the code of the reason, such as
`repository_not_registered`. So has a run whose workflow file gives an org id or
an address that is missing or malformed: `malyavi_org_id_invalid` or
`malyavi_url_invalid`. No other result has the key.

## The shared comment

Give every check reporting into one comment the same `comment-tag`:

```yaml
- uses: malyavi/salesforce-validation-action@v1
  with:
    comment-tag: '<!-- ci-status -->'
    comment-section-order: validation,jest,pmd
```

## Requirements

- **`fetch-depth: 0`** on the checkout; the delta reads history.
- **`pull-requests: write`** for the comment, and `contents: read` — or
  `contents: write` with `record-validation`.
- **Node 20 or newer**, which every GitHub-hosted runner has.
- A connected app with the JWT flow enabled, an sfdx auth URL, or an org
  connected to Malyavi.

## Concurrency

A validation holds the org's deployment lock for as long as it runs, so serialize
the job per org and let runs queue rather than cancelling them mid-deployment:

```yaml
concurrency:
  group: validate-${{ github.base_ref }}
  cancel-in-progress: false
```

`cancel-in-progress: false` is deliberate — killing the runner would leave
Salesforce still validating with nobody watching. `skip-if-superseded` is what
handles the run that goes stale while it waits.

## Development

```bash
npm test                           # unit suite, no dependencies
python3 test/check-action-yaml.py  # action.yml and the published workflow parse
test/fixtures/setup.sh /tmp/fix    # a three-branch repository to run against
```

No org is involved in the tests, and that is where the line falls rather than a
gap: everything up to the login is exercised for real in the smoke job,
including the empty-delta short circuit that has to finish green *without*
authenticating. What happens inside a check-only deployment is Salesforce's own
behaviour.

`test/modes.test.mjs` runs the whole script with a credential and through Malyavi
over the same change, against a stand-in for the CLI and for the network that
answer from one description of an org (`test/fixtures/org.mjs`), and holds the
comment, the outputs, the report and the record to be the same.

## Releasing

The published workflow names this action by its own release tag, so the two
always move together:

1. Set the new version in `package.json` and in the `uses:` line of
   `.github/workflows/validate.yml`; a test fails while they differ. The tag does
   not exist yet, so the workflow cannot be run from the branch.
2. Merge, then publish a release with that tag from `main`. **Keep immutable
   releases on** in the repository's settings: Malyavi trusts a tag to mean the
   code it was given for.
3. Add the tag to the releases Malyavi accepts. Until then every run of it is
   refused.
4. Move the `v2` tag, which callers with a credential follow.

### Withdrawing a release

A release with a fault in it is withdrawn at Malyavi, not here. Take its tag off
the list of accepted releases and deploy that: from then on every request from a
run of it is refused, the ones in progress included, and callers see the refusal
as the reason their check failed. Do it before publishing the fix if the fault
could expose a token. Then release the fix under a new version and have callers
change the tag they name. An immutable release cannot be edited, and a deleted
one's tag cannot be used again, so do not try to repair it in place; mark it as
withdrawn in its notes.
