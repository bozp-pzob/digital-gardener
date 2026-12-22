export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  success(message: string): void;
}

export function createLogger(options: { verbose?: boolean; quiet?: boolean } = {}): Logger {
  const verbose = options.verbose ?? false;
  const quiet = options.quiet ?? false;

  const write = (prefix: string, message: string): void => {
    process.stderr.write(`${prefix}${message}\n`);
  };

  return {
    debug(message: string): void {
      if (verbose && !quiet) {
        write("[debug] ", message);
      }
    },
    info(message: string): void {
      if (!quiet) {
        write("", message);
      }
    },
    warn(message: string): void {
      write("[warn] ", message);
    },
    error(message: string): void {
      write("[error] ", message);
    },
    success(message: string): void {
      if (!quiet) {
        write("[ok] ", message);
      }
    },
  };
}
