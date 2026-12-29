import path from 'path';
import fs from 'fs/promises';

import { it, describe } from 'mocha';
import * as sinon from 'sinon';
import { assert } from 'chai';
import Watchpack from 'watchpack';

import {
  default as onSourceChange,
  proxyFileChanges,
} from '../../src/watcher.js';
import { createFileFilter } from '../../src/util/file-filter.js';
import { withTempDir } from '../../src/util/temp-dir.js';

describe('watcher', () => {
  // Watchpack watch initial scan is asynchronous and there is no public "ready" event,
  // and so a touch that lands before its async initial scan completes becomes part of
  // the baseline and is never reported as a detected change.
  // This issue was a source of intermittent failure (e.g. the "changes if the watched
  // file is touched" test case was failing intermittently due to this kind of race).
  const waitForInitialScan = async (watcher) => {
    try {
      const internalDirectoryWatchers = [
        ...watcher.fileWatchers.values(),
        ...watcher.directoryWatchers.values(),
      ].map((w) => w.watcher?.directoryWatcher);

      // Sanity checks.
      assert.isAbove(internalDirectoryWatchers.length, 0);
      for (const dw of internalDirectoryWatchers) {
        // Guard against upstream Watchpack internals changing.
        assert.isBoolean(dw?.initialScan, 'Watchpack internals changed');
      }

      // Wait for the directory watchers to have completed their initial scan.
      while (internalDirectoryWatchers.some((dw) => dw.initialScan)) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    } catch (error) {
      // Prevent the watcher from leaking in case of unexpected failure
      // (it would keep the mocha process alive).
      watcher.close();
      throw error;
    }
  };

  const watchChange = ({
    watchFile,
    touchedFile,
    createShouldWatchFile = () => () => true,
  } = {}) =>
    withTempDir(async (tmpDir) => {
      const artifactsDir = path.join(tmpDir.path(), 'web-ext-artifacts');
      const someFile = path.join(tmpDir.path(), touchedFile);

      if (watchFile) {
        watchFile = watchFile.map((f) => path.join(tmpDir.path(), f));
      }

      let resolveChange;
      const whenFilesChanged = new Promise((resolve) => {
        resolveChange = resolve;
      });
      const onChange = sinon.spy(() => {
        resolveChange();
      });

      await fs.mkdir(path.dirname(someFile), { recursive: true });
      await fs.writeFile(someFile, '<contents>');
      const watcher = onSourceChange({
        sourceDir: tmpDir.path(),
        watchFile,
        artifactsDir,
        onChange,
        shouldWatchFile: createShouldWatchFile(tmpDir.path()),
      });

      const { fileWatchers, directoryWatchers } = watcher;
      let watchedFilePath;
      let watchedDirPath;

      if (fileWatchers?.size > 0) {
        watchedFilePath = Array.from(fileWatchers.keys())[0];
      }

      if (directoryWatchers?.size > 0) {
        watchedDirPath = Array.from(directoryWatchers.keys())[0];
      }

      await waitForInitialScan(watcher);

      await fs.utimes(someFile, Date.now() / 1000, Date.now() / 1000);
      const assertParams = {
        onChange,
        watchedFilePath,
        watchedDirPath,
        tmpDirPath: tmpDir.path(),
      };

      await Promise.race([
        whenFilesChanged,
        // Time out if no files are changed
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      watcher.close();
      // This delay seems to avoid stat errors from the watcher
      // which can happen when the temp dir is deleted (presumably
      // before watcher.close() has removed all listeners).
      await new Promise((resolve) => setTimeout(resolve, 2));
      return assertParams;
    });

  it('watches for changes in the sourceDir', async () => {
    const defaultDebounce = 500;
    const { onChange, watchedFilePath, watchedDirPath, tmpDirPath } =
      await watchChange({
        touchedFile: 'foo.txt',
      });

    await new Promise((resolve) => setTimeout(resolve, defaultDebounce + 50));

    sinon.assert.calledOnce(onChange);
    assert.equal(watchedDirPath, tmpDirPath);
    assert.isUndefined(watchedFilePath);
  });

  describe('--watch-file option is passed in', () => {
    let promiseWatchChangeNotTouched;
    it('does not change if watched file is not touched (setup)', () => {
      // The "not changed" test here takes at least one second (the time before
      // we conclude that the file has not changed), while the next test has
      // been observed to take around half a second. Schedule this test without
      // waiting, to allow the next test to run in parallel to save time.
      promiseWatchChangeNotTouched = watchChange({
        watchFile: ['bar.txt'],
        touchedFile: 'foo.txt',
      });
    });
    it('changes if the watched file is touched', async () => {
      const { onChange, watchedFilePath, watchedDirPath, tmpDirPath } =
        await watchChange({
          watchFile: ['foo.txt'],
          touchedFile: 'foo.txt',
        });

      sinon.assert.calledOnce(onChange);
      assert.isUndefined(watchedDirPath);
      assert.equal(watchedFilePath, path.join(tmpDirPath, 'foo.txt'));
    });

    it('changes if a watched hidden file is touched', async () => {
      const { onChange, watchedFilePath, tmpDirPath } = await watchChange({
        watchFile: ['.build-finished'],
        touchedFile: '.build-finished',
        createShouldWatchFile: (sourceDir) => {
          const fileFilter = createFileFilter({ sourceDir });
          return (file) => fileFilter.wantFile(file);
        },
      });

      sinon.assert.calledOnce(onChange);
      assert.equal(watchedFilePath, path.join(tmpDirPath, '.build-finished'));
    });

    it('changes if a watched zip file is touched', async () => {
      const { onChange } = await watchChange({
        watchFile: ['build.zip'],
        touchedFile: 'build.zip',
        createShouldWatchFile: (sourceDir) => {
          const fileFilter = createFileFilter({ sourceDir });
          return (file) => fileFilter.wantFile(file);
        },
      });

      sinon.assert.calledOnce(onChange);
    });

    it('does not change if watched file is not touched (await)', async () => {
      const { onChange, watchedFilePath, watchedDirPath, tmpDirPath } =
        await promiseWatchChangeNotTouched;

      sinon.assert.notCalled(onChange);
      assert.isUndefined(watchedDirPath);
      assert.equal(watchedFilePath, path.join(tmpDirPath, 'bar.txt'));
    });

    it('watches a directory alongside an individual file', async () => {
      const { onChange, watchedFilePath, watchedDirPath, tmpDirPath } =
        await watchChange({
          watchFile: ['build', 'ready.txt'],
          touchedFile: 'build/bundle.js',
        });

      sinon.assert.calledOnce(onChange);
      assert.equal(watchedDirPath, path.join(tmpDirPath, 'build'));
      assert.equal(watchedFilePath, path.join(tmpDirPath, 'ready.txt'));
    });

    it('still filters ignored files inside watched directories', async () => {
      const { onChange } = await watchChange({
        watchFile: ['build'],
        touchedFile: 'build/output.zip',
        createShouldWatchFile: (sourceDir) => {
          const fileFilter = createFileFilter({ sourceDir });
          return (file) => fileFilter.wantFile(file);
        },
      });

      sinon.assert.notCalled(onChange);
    });

    it('rejects a symbolic link passed to --watch-file', () =>
      withTempDir(async (tmpDir) => {
        const link = path.join(tmpDir.path(), 'link');
        const target = path.join(tmpDir.path(), 'target');
        await fs.mkdir(target);
        await fs.symlink(target, link, 'junction');

        assert.throws(
          () => onSourceChange({ watchFile: [link], onChange: () => {} }),
          /Invalid --watch-file value: .+ is not a file or directory/,
        );
      }));
  });

  describe('proxyFileChanges', () => {
    const defaults = {
      artifactsDir: '/some/artifacts/dir/',
      onChange: () => {},
      shouldWatchFile: () => true,
    };

    it('proxies file changes', () => {
      const onChange = sinon.spy(() => {});
      proxyFileChanges({
        ...defaults,
        filePath: '/some/file.js',
        onChange,
      });
      sinon.assert.called(onChange);
    });

    it('ignores changes to artifacts', () => {
      const onChange = sinon.spy(() => {});
      proxyFileChanges({
        ...defaults,
        filePath: '/some/artifacts/dir/build.xpi',
        artifactsDir: '/some/artifacts/dir/',
        onChange,
      });
      sinon.assert.notCalled(onChange);
    });

    it('provides a callback for ignoring files', () => {
      function shouldWatchFile(filePath) {
        if (filePath === '/somewhere/freaky') {
          return false;
        } else {
          return true;
        }
      }

      const conf = {
        ...defaults,
        shouldWatchFile,
        onChange: sinon.spy(() => {}),
      };

      proxyFileChanges({ ...conf, filePath: '/somewhere/freaky' });
      sinon.assert.notCalled(conf.onChange);
      proxyFileChanges({ ...conf, filePath: '/any/file/' });
      sinon.assert.called(conf.onChange);
    });
  });

  describe('--watch-ignored is passed in', () => {
    it('does not call onChange if ignored file is touched', () =>
      withTempDir(async (tmpDir) => {
        const debounceTime = 10;
        const onChange = sinon.spy();
        const tmpPath = tmpDir.path();
        const files = ['foo.txt', 'bar.txt', 'foobar.txt'].map((filePath) =>
          path.join(tmpPath, filePath),
        );

        const watcher = onSourceChange({
          sourceDir: tmpPath,
          artifactsDir: path.join(tmpPath, 'web-ext-artifacts'),
          onChange,
          watchIgnored: ['foo.txt'].map((filePath) =>
            path.join(tmpPath, filePath),
          ),
          shouldWatchFile: (filePath) => filePath !== tmpPath,
          debounceTime,
        });

        const watchAll = new Watchpack();
        watchAll.watch({ files, directories: [], missing: [], startTime: 0 });

        async function waitDebounce() {
          await new Promise((resolve) => setTimeout(resolve, debounceTime * 2));
        }

        async function assertOnChange(filePath, expectedCallCount) {
          const promiseOnChanged = new Promise((resolve) =>
            watchAll.once('change', (f) => resolve(f)),
          );
          await waitDebounce();
          await fs.writeFile(filePath, '<content>');
          assert.equal(filePath, await promiseOnChanged);
          await waitDebounce();
          sinon.assert.callCount(onChange, expectedCallCount);
        }

        // Verify foo.txt is being ignored.
        await assertOnChange(files[0], 0);

        // Verify that the other two files are not be ignored.
        await assertOnChange(files[1], 1);
        await assertOnChange(files[2], 2);

        watcher.close();
        watchAll.close();
        // Leave watcher.close some time to complete its cleanup before withTempDir will remove the
        // test directory.
        await waitDebounce();
      }));
  });
});
