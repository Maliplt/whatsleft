// Listens on a free port until someone stops it. Writes its pid when asked to.
import { writeFileSync } from 'node:fs';
import http from 'node:http';

http.createServer((_q, s) => s.end('ok')).listen(0, '127.0.0.1', () => {
  if (process.argv[2]) writeFileSync(process.argv[2], String(process.pid));
});
setTimeout(() => process.exit(), 60000); // never outlives a broken test run by much
