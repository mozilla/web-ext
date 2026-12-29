import { lstatSync } from 'fs';
import path from 'path';

import Watchpack from 'watchpack';
import debounce from 'debounce';

import { UsageError } from './errors.js';
import { createLogger } from './util/logger.js';

const log = createLogger(import.meta.url);

// onSourceChange types and implementation

export default function onSourceChange({
  sourceDir,
  watchFile,
  watchIgnored,
  artifactsDir,
  onChange,
  shouldWatchFile,
  debounceTime = 500,
}) {
  // When running on Windows, transform the ignored paths and globs
  // as Watchpack does translate the changed files path internally
  // (See https://github.com/webpack/watchpack/blob/v2.1.1/lib/DirectoryWatcher.js#L99-L103).
  const ignored =
    watchIgnored && process.platform === 'win32'
      ? watchIgnored.map((it) => it.replace(/\\/g, '/'))
      : watchIgnored;

  // TODO: For network disks, we would need to add {poll: true}.
  const watcher = ignored ? new Watchpack({ ignored }) : new Watchpack();

  onChange = debounce(onChange, debounceTime, {
    // Allow multiple files to be changed before reloading the extension.
    immediate: false,
  });

  // Only explicitly listed files bypass shouldWatchFile, not directory contents.
  const explicitlyWatchedFiles = new Set();

  watcher.on('change', (filePath) => {
    proxyFileChanges({
      artifactsDir,
      onChange,
      filePath,
      shouldWatchFile: (file) =>
        explicitlyWatchedFiles.has(path.resolve(file)) || shouldWatchFile(file),
    });
  });

  log.debug(
    `Watching ${watchFile ? watchFile.join(',') : sourceDir} for changes`,
  );

  const watchedDirs = [];
  const watchedFiles = [];

  if (watchFile) {
    for (const filePath of watchFile) {
      const stat = lstatSync(filePath, { throwIfNoEntry: false });
      if (stat?.isDirectory()) {
        watchedDirs.push(path.resolve(filePath));
      } else if (!stat || stat.isFile()) {
        // A build process may not have created the file yet.
        watchedFiles.push(filePath);
        explicitlyWatchedFiles.add(path.resolve(filePath));
      } else {
        throw new UsageError(
          'Invalid --watch-file value: ' +
            `"${filePath}" is not a file or directory.`,
        );
      }
    }
  } else {
    watchedDirs.push(sourceDir);
  }

  watcher.watch({
    files: watchedFiles,
    directories: watchedDirs,
    missing: [],
    // startTime: Date.now(), is explicitly NOT set because it causes onChange
    // to be emitted if the files were created shortly before now!
    // See https://github.com/webpack/watchpack/issues/295
  });

  // TODO: support interrupting the watcher on Windows.
  // https://github.com/mozilla/web-ext/issues/225
  process.on('SIGINT', () => watcher.close());
  return watcher;
}

// proxyFileChanges types and implementation.

export function proxyFileChanges({
  artifactsDir,
  onChange,
  filePath,
  shouldWatchFile,
}) {
  if (filePath.indexOf(artifactsDir) === 0 || !shouldWatchFile(filePath)) {
    log.debug(`Ignoring change to: ${filePath}`);
  } else {
    log.debug(`Changed: ${filePath}`);
    log.debug(`Last change detection: ${new Date().toTimeString()}`);
    onChange();
  }
}
