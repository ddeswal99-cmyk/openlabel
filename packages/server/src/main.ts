import { startServer } from './index.js';

const { url } = await startServer();
console.log(`OpenLabel listening on ${url}`);
