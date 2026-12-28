# Contributing

The most useful reports: something was left behind and whatsleft missed it, or it named something that isn't a leftover. Please add the output of `--json` and your system.

```sh
npm test                     # no install needed, there are no dependencies
npm run -s demo              # the output in the README
npm run -s demo -- --each
```

Where things are: `src/session.js` runs the command and puts the report together, `src/files.js` compares two snapshots of the project, `src/git.js` asks git, `src/temp.js` looks after the temp folder, `src/procs/` lists processes and ports (one file for each system, `index.js` decides which are ours), `src/clean.js` moves files to the trash folder and back, `src/report.js` prints.

The parsers for Windows and macOS are tested with written-down output of `netstat`, `wmic`, PowerShell, `ps` and `lsof`. If yours looks different, please send it.

`assets/demo.svg` is the output of `FORCE_COLOR=1 npm run -s demo`, from the summary on, turned into an SVG.
