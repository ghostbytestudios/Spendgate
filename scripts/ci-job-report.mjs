import fs from 'node:fs';

const [name, reproduce, ...outcomes] = process.argv.slice(2);
const ok = outcomes.length > 0 && outcomes.every((outcome) => outcome === 'success');
const status = ok ? 'pass' : 'fail';
const body = [`## ${name}`, '', `**${status}**`, '', `Local command: \`${reproduce}\``, ''].join(
  '\n',
);

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
}
console.log(body.trim());
if (!ok) {
  const title = name.replaceAll('\n', ' ');
  console.log(`::error title=${title}::${name} failed. Reproduce locally with: ${reproduce}`);
  process.exit(1);
}
