// Tiny OpenAI-compatible client. Point it at Spndr with a spndr_ token.
const url = process.argv[2];
const token = process.argv[3];
const stream = process.argv[4] === 'stream';
const content = process.argv[5] ?? 'hello from quickstart';

if (!url || !token) {
  console.error('Usage: node examples/chat.mjs <url> <token> [stream] [prompt]');
  process.exit(1);
}

const response = await fetch(url, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    model: 'gpt-4o-mini',
    stream,
    messages: [{ role: 'user', content }],
  }),
});
const text = await response.text();
if (!response.ok) {
  console.error(text);
  process.exit(1);
}
process.stdout.write(text);
if (!text.endsWith('\n')) process.stdout.write('\n');
