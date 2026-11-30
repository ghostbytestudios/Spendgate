import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import http from 'node:http';

const portFile = process.argv[2];
if (!portFile) {
  console.error('Usage: node examples/mock-openai.mjs <port-file>');
  process.exit(1);
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString('utf8');
  const authorization = req.headers.authorization ?? '';
  if (!authorization.startsWith('Bearer ') || authorization.includes('spndr_')) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({ error: { message: 'mock expected the provider key, not an app token' } }),
    );
    return;
  }

  let stream = false;
  try {
    stream = JSON.parse(body || '{}').stream === true;
  } catch {
    stream = false;
  }

  if (stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
    res.write('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":7}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'mock',
      choices: [{ message: { role: 'assistant', content: 'hello from the mock' } }],
      usage: { prompt_tokens: 11, completion_tokens: 13 },
    }),
  );
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') {
    console.error('mock failed to bind');
    process.exit(1);
  }
  fs.writeFileSync(portFile, String(address.port));
  console.error(`mock OpenAI listening on 127.0.0.1:${address.port}`);
});
