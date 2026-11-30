import fs from 'node:fs';

const checks = [
  ['Lint, format, and typecheck', process.env.RESULT_LINT],
  ['Build and unit tests', process.env.RESULT_BUILD],
  ['Daemon smoke test', process.env.RESULT_SMOKE],
  ['Spend-cap enforcement', process.env.RESULT_CAPS],
  ['Usage logging', process.env.RESULT_USAGE],
];

const lines = ['## Spndr CI', '', '| Check | Result |', '| --- | --- |'];
let failed = false;
for (const [name, result] of checks) {
  const status = result ?? 'missing';
  const pass = status === 'success';
  if (!pass) failed = true;
  lines.push(`| ${name} | ${pass ? 'pass' : 'fail'} (${status}) |`);
}
lines.push('');
lines.push(
  failed
    ? 'One or more checks failed. Open the failed job. Its error annotation names the local command that reproduces it.'
    : 'All checks passed.',
);
const summary = `${lines.join('\n')}\n`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
console.log(summary);
if (failed) {
  console.log(
    '::error title=Spndr CI::One or more checks failed. Open the failed job for the local command that reproduces it.',
  );
  process.exit(1);
}
