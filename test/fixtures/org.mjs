/**
 * One org and one change, told to both ways of reaching the org: the fake CLI
 * (`bin/sf`) and the fake network (`network.mjs`) answer from here, so a
 * difference between two runs is a difference in the action.
 */

export const ORG_ID = '00Dxx0000001gERAAY';
export const DEPLOY_ID = '0Afxx00000abcdEAAQ';
export const INSTANCE_URL = 'https://example.my.salesforce.com';
export const ACCESS_TOKEN = '00Dxx!the.org.access.token';

/** What the org holds: `OldClass` is still there, `GoneClass` is not. */
export const COMPONENTS = {ApexClass: ['OldClass', 'Smoke'], Flow: ['Active_Flow']};
export const FLOWS = {Active_Flow: {versions: [1, 2], active: 2}};

const manifest = (types) => `<?xml version="1.0" encoding="UTF-8"?>
<Package xmlns="http://soap.sforce.com/2006/04/metadata">
${types.map(([name, ...members]) => `    <types>
${members.map((member) => `        <members>${member}</members>`).join('\n')}
        <name>${name}</name>
    </types>`).join('\n')}
    <version>67.0</version>
</Package>
`;

export const PACKAGE_XML = manifest([['ApexClass', 'Smoke']]);
export const DESTRUCTIVE_XML = manifest([['ApexClass', 'GoneClass', 'OldClass'], ['Flow', 'Active_Flow']]);

const counted = {
  id: DEPLOY_ID,
  done: true,
  checkOnly: true,
  numberComponentsTotal: 4,
  numberTestsTotal: 2,
  numberTestsCompleted: 2
};

export const RESULTS = {
  passed: {
    ...counted,
    status: 'Succeeded',
    success: true,
    numberComponentsDeployed: 4,
    details: {componentFailures: [], runTestResult: {failures: [], codeCoverageWarnings: []}}
  },
  failed: {
    ...counted,
    status: 'Failed',
    success: false,
    numberComponentsDeployed: 3,
    numberComponentErrors: 1,
    numberTestErrors: 1,
    details: {
      componentFailures: [
        {
          fullName: 'Smoke',
          componentType: 'ApexClass',
          problem: 'Variable does not exist: x',
          lineNumber: 3,
          columnNumber: 9
        }
      ],
      runTestResult: {
        failures: [
          {
            name: 'SmokeTest',
            methodName: 'answers',
            message: '::error::Assertion Failed',
            stackTrace: 'Class.SmokeTest: line 4'
          }
        ],
        codeCoverageWarnings: [{name: 'Smoke', message: 'Test coverage of 60% is below 75%'}]
      }
    }
  }
};
