# whatsleft

[![ci](https://github.com/Maliplt/whatsleft/actions/workflows/ci.yml/badge.svg)](https://github.com/Maliplt/whatsleft/actions/workflows/ci.yml)

What did that command leave behind? Processes, open ports, temp files, changed files.

```sh
npx whatsleft npm test
```

> Not on npm yet. Until then, run it from GitHub: `npx github:Maliplt/whatsleft npm test`.

![whatsleft finds a server that still runs, a changed fixture, a new file and a temp folder](assets/demo.svg)

This is real output from the small demo project in [`scripts/demo.js`](scripts/demo.js). No config, no dependencies, no root rights.

## Why

The tests are green, but something is still there: a server that holds port 3000, a fixture that `git status` shows as modified, a temp folder for each run since March. You notice much later, when the port is taken or the disk is full, and then you have to find out who did it.

whatsleft runs your command as usual. Output, input and exit code are passed through. Afterwards it tells you what is still there. When all is tidy, you get one line.

## Which test did it?

A leftover process names the test file that started it, when the runner gives each file its own process (`node --test` does). For everything else, run the files one by one:

```text
$ npx whatsleft --clean --each "test/*.test.js" node --test
✓ test/cart.test.js 2.1 s
● test/server.test.js 1.9 s, left 1 thing
● test/users.test.js 2.8 s, left 3 things

● whatsleft: ran 3 files one by one, 2 left something behind

  test/server.test.js
  1 process still running, 1 open port
    ! node src/server.js  pid 17810  listening on 127.0.0.1:4873
      started by test/server.test.js

  Cleaned: stopped 1 process.

  test/users.test.js
  2 changes in the project
    ~ test/fixtures/users.json  changed, tracked by git
    + export.csv                new, 11 B

  1 entry in the temp folder /tmp/wl-XHSeqd
    + shop-bqOibl/  1 file, 48 kB

  Cleaned: moved 2 new entries to /tmp/whatsleft-trash-KnyBcr.
  To put the files back: npx whatsleft --undo /tmp/whatsleft-trash-KnyBcr
```

It works with any runner that takes a file: `--each "src/**/*.spec.ts" npx vitest run`, `--each "test/*.js" npx mocha`. Put `{}` in the command if the file doesn't go at the end.

## In CI

```yaml
- run: npx whatsleft --fail --github npm test
```

`--fail` turns the step red when something is left. `--github` adds a table to the job summary and a warning. If your tests fail, you still get their own exit code.

## What counts

| | |
|---|---|
| **Processes** | all that descend from the command, also detached ones and ones whose parent is gone, with the TCP ports they listen on |
| **Project files** | new, changed and deleted ones, and whether git has a copy |
| **Git itself** | a new branch, tag, stash or commit, a changed `.git/config`, a forgotten `index.lock` |
| **Temp folder** | what the command put there, and nothing from other programs |

These do not count. They get one grey line at most:

- files that `.gitignore` covers, `node_modules`, and known caches such as `coverage`, `.nyc_output` or `.turbo` (unless git tracks files in them)
- files that were written again with the same content
- programs that stay in the background on purpose: Turborepo, Nx, Gradle, Watchman and the like

## How it works

- **Files.** One snapshot before and one after: time, size and inode, with git or a hash to see if the content really changed.
- **Temp.** The command gets a temp folder of its own through `TMPDIR` or `TEMP`, so what is in it can only be from the command. If it is empty at the end, or holds only known tool caches, it is removed again. `--shared-tmp` turns this off.
- **Processes.** The command gets a marker in its environment, `WHATSLEFT_ID`, which its children inherit. On Linux and macOS whatsleft looks for that marker. On all systems it also watches the process tree while the command runs, so it can still tell where a process came from after the parent is gone.

## Cleaning up

`--clean` stops the leftover processes and moves the **new** files to a trash folder. It deletes none of them, and it never touches files that were changed or deleted, files that were there before, files that git tracks, or files that git ignores. A file of yours that the command only renamed or moved is left where it is now, and the output says so. The output ends with the command that puts the files back, with `--each` once for each test file. It overwrites nothing: if something else has the name by now, the file stays in the trash folder. A stopped process stays stopped.

Look at the list without `--clean` first. A build that writes to `dist/` without a `.gitignore` entry looks like a leftover, too.

## Options

Options go before the command.

```text
--each <glob>            run the command once for each file and tell them apart
--fail                   exit with 1 when something is left and the command itself passed
--clean                  stop leftover processes, move new files to a trash folder
--undo <folder>          put the files from such a trash folder back
--ignore <glob>          skip these paths and temp names; repeat it for more
--ignore-process <text>  skip processes with this text in their command line
--grace <ms>             how long processes may take to end, default 1000
--root <folder>          folder to watch, default is the current one
--shared-tmp             let the command use the normal temp folder
--home                   also list changes to the dotfiles in your home folder
--all                    show long lists in full
--json                   print the report as JSON on stdout (the command's output goes to stderr)
--github                 write a job summary and warnings for GitHub Actions
```

To keep settings, put them in `package.json`:

```json
{ "whatsleft": { "ignore": ["reports/**"], "ignoreProcess": ["redis-server"] } }
```

Exit code: the one of the command. 1 with `--fail` when something is left. 2 when whatsleft was used wrongly or could not start the command.

There is a small API as well: `import { whatsleft } from 'whatsleft'`, then `await whatsleft(['npm', 'test'])`. See [index.d.ts](index.d.ts).

## Tried on

The test suites of some well known projects, on Linux:

- **express**: all 1,290 tests, nothing left.
- **fastify**: the 9 close, listen and server test files with `--each`, nothing left.
- **tempy**: 22 small entries in the temp folder. Not a surprise for a package that makes temp files, and a good check that all of them are found.

A repository with 50,000 files took about 1 second for each of the two snapshots, on a busy 4-core machine.

## Limits

- **Windows** has no cheap way to read the marker of another process. There, whatsleft only has the process tree, which it asks for a few times a second. A process whose parent lived for less than that and is gone can be missed. On Linux and macOS the same goes for a process that also cleared its environment.
- **Not tested on real Windows or macOS yet.** The Windows version was tested under Wine, where it falls back to `wmic` and has no command lines to show. The usual way, PowerShell, was only run with a made-up process list. The macOS version was only tested with written-down `ps` and `lsof` output.
- A program that writes to a hard-coded `/tmp/x` goes around the private temp folder. `--all` lists what else turned up in the real temp folder, but it can't tell whose it is.
- Untracked files of more than 4 MB are compared by time and size only. If one is written again with the same content, it is listed as changed.
- Files outside of the project and the temp folder are not seen. Neither are Docker containers and services that were started through a daemon, and UDP ports.
- If you edit or create a file while the command runs, it is listed too, and `--clean` can't tell a new file of yours from one of the command. It goes to the trash folder with the others, so don't create files in the project meanwhile.
- The trash folder is in the temp folder of your system. Some systems empty that at a restart.

## Others in this area

- [why-is-node-running](https://github.com/mafintosh/why-is-node-running) and [wtfnode](https://github.com/myndzi/wtfnode) explain why one Node process doesn't exit. whatsleft looks from the outside, at what is left after the end.
- [try](https://github.com/binpash/try) shows the file changes of a command before they become real, on Linux. Better if you don't trust the command. Its README says nothing about processes or ports.
- [fkill](https://github.com/sindresorhus/fkill-cli) and [kill-port](https://www.npmjs.com/package/kill-port) stop a process you already know about.

## Licence

MIT
