import * as Comlink from 'comlink';
import * as SQLite from '../src/sqlite-api.js';

const INCREMENTS = 20;
const RETRY_BOUND_MS = 10_000;

/**
 * Connections that share one wa-sqlite instance share the access handle of
 * a database, but each holds SQLite locks of its own. A lock another of
 * those connections holds is refused with SQLITE_BUSY, and closing one
 * connection leaves the others on that database working.
 * @param {{ build: string, config: string }} params
 */
export function vfs_coop_same_instance({ build, config }) {
  describe('vfs_coop_same_instance', function() {
    const terminators = [];
    afterEach(function() {
      for (const terminate of terminators.splice(0)) terminate();
    });

    // Both connections of a test are opened in one worker.
    async function instance() {
      const connected = await connect(build, config);
      terminators.push(connected.terminate);
      return connected;
    }

    async function rows(sqlite3, db, sql) {
      const values = [];
      await sqlite3.exec(db, sql, Comlink.proxy(row => { values.push(row); }));
      return values;
    }

    // Runs a statement again while the other connection holds a lock that
    // conflicts with it. A transaction the failed statement left open is
    // rolled back first.
    async function execRetry(sqlite3, db, sql) {
      const deadline = Date.now() + RETRY_BOUND_MS;
      while (true) {
        try {
          return await rows(sqlite3, db, sql);
        } catch (e) {
          const busy = e.code === SQLite.SQLITE_BUSY || String(e.message).includes('locked');
          if (!busy || Date.now() >= deadline) throw e;
          if (!(await sqlite3.get_autocommit(db))) {
            await sqlite3.exec(db, 'ROLLBACK').catch(() => {});
          }
        }
      }
    }

    it('should keep every increment made through two connections', async function() {
      const filename = `same-instance-${Math.random().toString(36).slice(2)}`;
      const { sqlite3 } = await instance();
      const a = await sqlite3.open_v2(filename);
      await rows(sqlite3, a, 'CREATE TABLE t(n INTEGER); INSERT INTO t VALUES (0);');
      const b = await sqlite3.open_v2(filename);

      // Each transaction reads the counter and writes it back one higher, so
      // a transaction that ran on a stale lock loses the other's increment.
      const increment = async db => {
        for (let i = 0; i < INCREMENTS; i++) {
          await execRetry(sqlite3, db, 'BEGIN IMMEDIATE; UPDATE t SET n = n + 1; COMMIT;');
        }
      };
      await Promise.all([increment(a), increment(b)]);

      expect(await rows(sqlite3, a, 'SELECT n FROM t')).toEqual([[INCREMENTS * 2]]);
      expect(await rows(sqlite3, a, 'PRAGMA integrity_check')).toEqual([['ok']]);
      await sqlite3.close(a);
      await sqlite3.close(b);
    });

    it('should keep the other connection working after one is closed', async function() {
      const filename = `same-instance-close-${Math.random().toString(36).slice(2)}`;
      const { sqlite3 } = await instance();
      const a = await sqlite3.open_v2(filename);
      await rows(sqlite3, a, 'CREATE TABLE t(n INTEGER); INSERT INTO t VALUES (0);');
      const b = await sqlite3.open_v2(filename);
      expect(await rows(sqlite3, b, 'SELECT n FROM t')).toEqual([[0]]);

      await sqlite3.close(a);

      // The closed connection must not have taken the access handle with it.
      await rows(sqlite3, b, 'BEGIN IMMEDIATE; UPDATE t SET n = n + 1; COMMIT;');
      expect(await rows(sqlite3, b, 'SELECT n FROM t')).toEqual([[1]]);
      expect(await rows(sqlite3, b, 'PRAGMA integrity_check')).toEqual([['ok']]);
      await sqlite3.close(b);

      const c = await sqlite3.open_v2(filename);
      expect(await rows(sqlite3, c, 'SELECT n FROM t')).toEqual([[1]]);
      await sqlite3.close(c);
    });

    it('should let a transaction commit after the other connection is closed', async function() {
      const filename = `same-instance-held-${Math.random().toString(36).slice(2)}`;
      const { sqlite3 } = await instance();
      const a = await sqlite3.open_v2(filename);
      await rows(sqlite3, a, 'CREATE TABLE t(n INTEGER); INSERT INTO t VALUES (0);');
      const b = await sqlite3.open_v2(filename);

      // The transaction holds the write lock while the other connection,
      // which read inside it, is closed.
      await rows(sqlite3, b, 'BEGIN IMMEDIATE; UPDATE t SET n = n + 1;');
      expect(await rows(sqlite3, a, 'SELECT n FROM t')).toEqual([[0]]);
      await sqlite3.close(a);
      await rows(sqlite3, b, 'COMMIT;');

      expect(await rows(sqlite3, b, 'SELECT n FROM t')).toEqual([[1]]);
      await sqlite3.close(b);
    });
  });
}

/**
 * Starts a test worker and returns its SQLite API with a way to terminate
 * the worker directly, whatever TestContext.destroy() does first.
 * @param {string} build
 * @param {string} config
 */
async function connect(build, config) {
  const url = new URL('./test-worker.js', import.meta.url);
  url.searchParams.set('build', build);
  url.searchParams.set('config', config);
  url.searchParams.set('reset', 'false');
  const worker = new Worker(url, { type: 'module' });
  const port = await new Promise((resolve, reject) => {
    worker.addEventListener('message', ({ data, ports }) => {
      if (ports[0]) {
        resolve(ports[0]);
      } else {
        worker.terminate();
        reject(Object.assign(new Error(data?.message), data));
      }
    }, { once: true });
  });
  return { sqlite3: Comlink.wrap(port).sqlite3, terminate: () => worker.terminate() };
}
