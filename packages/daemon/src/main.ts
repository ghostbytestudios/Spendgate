import { spndrHome } from '@spndr/core';
import { createDaemon } from './server.js';

const home = spndrHome();
const handle = await createDaemon({ home, logStderr: true });
const shutdown = async (): Promise<void> => {
  await handle.close();
  process.exit(0);
};
process.on('SIGTERM', () => {
  void shutdown();
});
process.on('SIGINT', () => {
  void shutdown();
});
