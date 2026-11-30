import http from 'node:http';
import type { Socket } from 'node:net';

export interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface MockResponse {
  status?: number;
  contentType?: string;
  body: string;
}

export type MockHandler = (
  request: CapturedRequest,
  res: http.ServerResponse,
) => Promise<void> | void;

export async function startMock(options?: {
  holdFirst?: boolean;
  respond?: (request: CapturedRequest) => MockResponse | undefined;
  handle?: MockHandler;
}): Promise<{
  url: string;
  requests: CapturedRequest[];
  release: () => void;
  close: () => Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const sockets = new Set<Socket>();
  let releaseHold = (): void => {};
  const held = options?.holdFirst
    ? new Promise<void>((resolve) => {
        releaseHold = resolve;
      })
    : null;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks).toString('utf8');
    const captured = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(captured);
    if (held && requests.length === 1) await held;
    if (options?.handle) {
      await options.handle(captured, res);
      return;
    }

    const custom = options?.respond?.(captured);
    if (custom) {
      res.writeHead(custom.status ?? 200, {
        'content-type': custom.contentType ?? 'application/json',
      });
      res.end(custom.body);
      return;
    }

    let stream = false;
    try {
      const parsed = JSON.parse(body || '{}') as { stream?: boolean };
      stream = parsed.stream === true;
    } catch {
      stream = false;
    }

    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'SECRET_REPLY_DO_NOT_LOG' } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'mock',
        choices: [{ message: { role: 'assistant', content: 'SECRET_REPLY_DO_NOT_LOG' } }],
        usage: { prompt_tokens: 11, completion_tokens: 13 },
      }),
    );
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock upstream failed to bind');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    release: () => releaseHold(),
    close: () =>
      new Promise((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
