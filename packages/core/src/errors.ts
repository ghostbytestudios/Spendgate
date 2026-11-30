/** A problem we can explain to the person running Spndr. */
export class SpndrError extends Error {
  readonly code: string;

  constructor(message: string, code = 'error') {
    super(message);
    this.name = 'SpndrError';
    this.code = code;
  }
}
