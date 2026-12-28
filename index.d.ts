import type { ChildProcess, StdioOptions } from 'node:child_process';

export interface Options {
  /** Folder to watch. Default: the current one. */
  root?: string;
  /** Where the command runs. Default: `root`. */
  cwd?: string;
  /** Extra environment variables for the command. */
  env?: Record<string, string>;
  /** Globs of paths and temp names to skip. */
  ignore?: string[];
  /** Skip processes with one of these texts in their command line. */
  ignoreProcess?: string[];
  /** How long processes may take to end, in ms. Default: 1000. */
  grace?: number;
  /** Let the command use the normal temp folder. */
  sharedTemp?: boolean;
  /** Also compare the dotfiles in the home folder. */
  home?: boolean;
  /** Keep the last snapshot as the start of the next run. Only for `open()`. */
  keep?: boolean;
  onStart?: (child: ChildProcess) => void;
}

export interface LeftProcess {
  pid: number;
  command: string;
  /** Addresses it listens on, like `127.0.0.1:3000`. TCP only. */
  ports: string[];
  /** pid of the leftover process that started it, if any */
  parent: number | null;
  /** The test file, or else the script, that started it, when it could be told */
  startedBy: string | null;
  /** Name of a tool that stays in the background on purpose */
  daemon: string | null;
}

export interface Entry {
  path: string;
  change: 'new' | 'changed' | 'deleted';
  tracked: boolean;
  dir: boolean;
  files: number;
  bytes: number;
}

export interface TempEntry {
  name: string;
  full: string;
  dir: boolean;
  files: number;
  bytes: number;
  socket: boolean;
}

export interface Cleaned {
  killed: number;
  stillRunning: number[];
  moved: number;
  failed: { path: string; why: string }[];
  /** Pass this to `undo()`. */
  trash: string | null;
}

export interface Report {
  command: string[];
  exitCode: number;
  signal: string | null;
  durationMs: number;
  root: string;
  /** Nothing in processes, project, temp and git */
  clean: boolean;
  processes: LeftProcess[];
  project: Entry[];
  temp: { dir: string; own: boolean; entries: TempEntry[] };
  git: string[];
  home: { path: string; change: 'new' | 'changed' | 'deleted' }[] | null;
  /** Seen, but not counted */
  quiet: {
    caches: string[];
    ignored: Entry[];
    rewritten: string[];
    userIgnored: number;
    tempCaches: string[];
    maybeTemp: string[];
    daemons: LeftProcess[];
  };
  checked: { files: number; processes: boolean; git: boolean };
  cleaned: Cleaned | null;
  /** Stops the processes and moves the new files to a trash folder. */
  cleanUp(): Promise<Cleaned>;
}

/** Runs one command and tells what it left behind. */
export function whatsleft(command: string[], options?: Options & { stdio?: StdioOptions }): Promise<Report>;

/** For several commands in a row. */
export function open(options?: Options): Promise<{
  root: string;
  run(command: string[], io?: { stdio?: StdioOptions }): Promise<Report>;
  close(): void;
}>;

/** Puts back what `cleanUp()` moved. Never overwrites a file. */
export function undo(trash: string): { back: string[]; failed: { path: string; why: string }[] };
