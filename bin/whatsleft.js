#!/usr/bin/env node
import { main } from '../src/cli.js';

main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
  if (e?.usage) process.stderr.write(`whatsleft: ${e.message}\n`);
  else process.stderr.write(`whatsleft: something went wrong in whatsleft itself. Please report it.\n${e?.stack ?? e}\n`);
  process.exit(2);
});
