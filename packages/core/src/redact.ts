const SECRET =
  /spndr_[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-or-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}/g;

/** Strip app tokens and common provider-key shapes before anything is logged. */
export function redact(text: string): string {
  return text.replace(SECRET, '[redacted]');
}
