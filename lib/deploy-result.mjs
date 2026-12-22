/**
 * A deployment's result as the Metadata REST API answers it, in the two shapes
 * the rest of the action reads: the CLI's structured answer, and a transcript.
 */

/** Characters of one message in the transcript; the structured report carries more. */
const MAX_LINE = 2000;

/**
 * A result with every list a list. The API answers one failure as an object
 * where it answers two as an array.
 *
 * @param {object} result The deployment's result
 * @return {object} The same, its lists arrays
 */
export function normalized(result) {
  const details = result.details ?? {};
  const tests = details.runTestResult ?? {};
  return {
    ...result,
    details: {
      ...details,
      componentFailures: listOf(details.componentFailures),
      runTestResult: {
        ...tests,
        failures: listOf(tests.failures),
        codeCoverageWarnings: listOf(tests.codeCoverageWarnings)
      }
    }
  };
}

/**
 * The org's account of a finished deployment, as lines for the job log and
 * the summary.
 *
 * @param {object} result The result, from `normalized`
 * @return {string} The transcript
 */
export function renderDeployResult(result) {
  const {componentFailures, runTestResult} = result.details;
  const lines = [
    `Deployment ${result.id ?? ''} ${result.status}`.replace(/\s+/g, ' '),
    `Components: ${result.numberComponentsDeployed ?? 0}/${result.numberComponentsTotal ?? 0}, ` +
    `${result.numberComponentErrors ?? 0} error(s)`,
    `Tests: ${result.numberTestsCompleted ?? 0}/${result.numberTestsTotal ?? 0}, ` +
    `${result.numberTestErrors ?? 0} failure(s)`
  ];
  if (result.errorMessage) {
    lines.push('', `Error: ${clip(result.errorMessage)}`);
  }
  if (componentFailures.length > 0) {
    lines.push('', `Component failures [${componentFailures.length}]`, ...componentFailures.map((failure) => {
      const at = failure.lineNumber ? ` (${failure.lineNumber}:${failure.columnNumber ?? 1})` : '';
      return `  ${failure.componentType || 'Package'} ${failure.fullName}${at}: ${clip(failure.problem)}`;
    }));
  }
  if (runTestResult.failures.length > 0) {
    lines.push('', `Test failures [${runTestResult.failures.length}]`, ...runTestResult.failures.flatMap((failure) => [
      `  ${failure.name}.${failure.methodName}: ${clip(failure.message)}`,
      ...(failure.stackTrace ? [`    ${clip(failure.stackTrace).replace(/\n/g, '\n    ')}`] : [])
    ]));
  }
  if (runTestResult.codeCoverageWarnings.length > 0) {
    lines.push(
      '',
      `Coverage warnings [${runTestResult.codeCoverageWarnings.length}]`,
      ...runTestResult.codeCoverageWarnings.map(({name, message}) => `  ${name ? `${name}: ` : ''}${clip(message)}`)
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * A list, from a value that is one, or is the one entry, or is absent.
 *
 * @param {any} value The value
 * @return {any[]} The list
 */
function listOf(value) {
  return [value ?? []].flat();
}

/**
 * A message, clipped.
 *
 * @param {any} text The message
 * @return {string} At most `MAX_LINE` characters of it
 */
function clip(text) {
  const message = String(text ?? '');
  return message.length > MAX_LINE ? `${message.slice(0, MAX_LINE)}…` : message;
}
