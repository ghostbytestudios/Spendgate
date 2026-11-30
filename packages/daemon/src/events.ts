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
      /** False when the model is missing from the price table. */
      known: boolean;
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
      /** False when the hold is for a model missing from the price table. */
      known: boolean;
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
  private readonly streams = new Set<() => void>();

  publish(event: DaemonEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Remember one dashboard SSE response so shutdown can end it. */
  trackStream(end: () => void): () => void {
    this.streams.add(end);
    return () => this.streams.delete(end);
  }

  endStreams(): void {
    for (const end of [...this.streams]) end();
  }
}
