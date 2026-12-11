import { startServer } from './index.js';

try {
  const { url } = await startServer();
  console.log(`OpenLabel listening on ${url}`);
} catch (e) {
  console.error(`OpenLabel failed to start: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
