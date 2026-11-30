export type DaemonEvent =
  | {
      type: 'usage.recorded';
      at: string;
      app: string;
      provider: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      costMicros: number;
      status: string;
      httpStatus: number;
      requestId: string;
    }
  | {
      type: 'request.rejected';
      at: string;
      app: string;
      provider: string;
      reason: string;
      requestId: string;
    }
  | {
      type: 'app.changed';
      at: string;
      app: string;
      action: 'created' | 'removed';
    }
  | {
      type: 'cap.changed';
      at: string;
      app: string;
    }
  | {
      type: 'key.changed';
      at: string;
      provider: string;
      action: 'set' | 'removed';
    }
  | {
      type: 'approval.requested';
      at: string;
      id: string;
      app: string;
      provider: string;
      model: string;
      estimateMicros: number;
      expiresAt: string;
    }
  | {
      type: 'approval.resolved';
      at: string;
      id: string;
      app: string;
      decision: 'allowed' | 'denied' | 'expired';
    };

type Listener = (event: DaemonEvent) => void;

/** In-process fan-out for the SSE stream. Payloads are metadata only. */
export class EventHub {
  private readonly listeners = new Set<Listener>();
  private readonly closers = new Set<() => void>();

  track(close: () => void): () => void {
    this.closers.add(close);
    return () => this.closers.delete(close);
  }

  closeAll(): void {
    for (const close of this.closers) close();
    this.closers.clear();
  }

  publish(event: DaemonEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
