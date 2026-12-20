/** Where a command prints progress. `compare` sends each side's lines to a log file. */
export interface Reporter {
  log(line: string): void;
  error(line: string): void;
}

export const consoleReporter: Reporter = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};
