export type ApprovalDecision = 'allowed' | 'denied' | 'expired';

/** Holds a request in memory until someone allows it, denies it, or the timer fires. */
export class ApprovalQueue {
  private readonly waiting = new Map<string, (decision: 'allowed' | 'denied') => void>();

  hold(id: string, timeoutMs: number): Promise<ApprovalDecision> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve('expired');
      }, timeoutMs);
      this.waiting.set(id, (decision) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(decision);
      });
    });
  }

  cancelAll(): void {
    for (const waiter of this.waiting.values()) waiter('denied');
  }

  decide(id: string, decision: 'allowed' | 'denied'): boolean {
    const waiter = this.waiting.get(id);
    if (!waiter) return false;
    waiter(decision);
    return true;
  }
}
