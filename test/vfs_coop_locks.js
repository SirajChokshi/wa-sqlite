import * as Comlink from 'comlink';
import * as SQLite from '../src/sqlite-api.js';

const BUSY_BOUND_MS = 1000;
const OPEN_BOUND_MS = 5000;

export function vfs_coop_locks({ build, config }) {
  describe('vfs_coop_locks', function() {
    const terminators = [];
    afterEach(function() {
      for (const terminate of terminators.splice(0)) terminate();
    });

    async function open(filename) {
      const { sqlite3, terminate } = await connect(build, config);
      terminators.push(terminate);
      return { sqlite3, db: await sqlite3.open_v2(filename) };
    }

    async function rows(sqlite3, db, sql) {
      const values = [];
      await sqlite3.exec(db, sql, Comlink.proxy(row => { values.push(row); }));
      return values;
    }

    async function execRetry(sqlite3, db, sql) {
      const deadline = Date.now() + 10000;
      while (true) {
        try {
          return await rows(sqlite3, db, sql);
        } catch (e) {
          const locked = e.code === SQLite.SQLITE_BUSY || String(e.message).includes('locked');
          if (!locked || Date.now() >= deadline) throw e;
          if (!(await sqlite3.get_autocommit(db))) {
            await sqlite3.exec(db, 'ROLLBACK').catch(() => {});
          }
        }
      }
    }

    it('should keep increments from two connections in one instance', async function() {
      const filename = `same-instance-${Math.random().toString(36).slice(2)}`;
      const { sqlite3, terminate } = await connect(build, config);
      terminators.push(terminate);
      const a = await sqlite3.open_v2(filename);
      await rows(sqlite3, a, 'CREATE TABLE t(n INTEGER); INSERT INTO t VALUES (0);');
      const b = await sqlite3.open_v2(filename);
      const iters = 20;
      const bump = async db => {
        for (let i = 0; i < iters; i++) {
          await execRetry(sqlite3, db, 'BEGIN IMMEDIATE; UPDATE t SET n = n + 1; COMMIT;');
        }
      };
      await Promise.all([bump(a), bump(b)]);
      expect(await rows(sqlite3, a, 'SELECT n FROM t')).toEqual([[iters * 2]]);
      await sqlite3.close(a);
      await sqlite3.close(b);
    });

    it('should honor busy_timeout while another connection holds a write lock', async function() {
      const filename = `busy-timeout-${Math.random().toString(36).slice(2)}`;
      const holder = await open(filename);
      await rows(holder.sqlite3, holder.db, 'CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (1);');
      const writer = await open(filename);
      await rows(writer.sqlite3, writer.db, 'PRAGMA busy_timeout=300');
      await rows(holder.sqlite3, holder.db, 'BEGIN IMMEDIATE; UPDATE t SET x = 2;');

      const started = Date.now();
      let message = null;
      try {
        await rows(writer.sqlite3, writer.db, 'UPDATE t SET x = 3');
      } catch (e) {
        message = e.message;
      }
      expect(message).toContain('locked');
      expect(Date.now() - started).toBeLessThan(BUSY_BOUND_MS);
      await rows(holder.sqlite3, holder.db, 'ROLLBACK');
      expect(await execRetry(writer.sqlite3, writer.db, 'SELECT x FROM t')).toEqual([[1]]);
    });

    it('should not leave a second open waiting for an exclusive holder to close', async function() {
      const filename = `exclusive-${Math.random().toString(36).slice(2)}`;
      const holder = await open(filename);
      await rows(holder.sqlite3, holder.db, 'PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE t(x); INSERT INTO t VALUES (1);');
      const other = await connect(build, config);
      terminators.push(other.terminate);

      const started = Date.now();
      let opened = false;
      let code = null;
      try {
        await other.sqlite3.open_v2(filename);
        opened = true;
      } catch (e) {
        code = e.code;
      }
      expect(opened).toBe(false);
      expect(code === SQLite.SQLITE_BUSY || code === SQLite.SQLITE_CANTOPEN || code == null).toBe(true);
      expect(Date.now() - started).toBeLessThan(OPEN_BOUND_MS);
      expect(await rows(holder.sqlite3, holder.db, 'SELECT x FROM t')).toEqual([[1]]);
    });

    it('should accept truncate and persist journal modes', async function() {
      const filename = `journal-${Math.random().toString(36).slice(2)}`;
      const { sqlite3, db } = await open(filename);
      expect(await rows(sqlite3, db, 'PRAGMA journal_mode=TRUNCATE')).toEqual([['truncate']]);
      await rows(sqlite3, db, 'CREATE TABLE t(x); INSERT INTO t VALUES (1);');
      expect(await rows(sqlite3, db, 'PRAGMA journal_mode=PERSIST')).toEqual([['persist']]);
      await rows(sqlite3, db, 'INSERT INTO t VALUES (2);');
      expect(await rows(sqlite3, db, 'SELECT count(*) FROM t')).toEqual([[2]]);
      expect(await rows(sqlite3, db, 'PRAGMA integrity_check')).toEqual([['ok']]);
    });
  });
}

async function connect(build, config) {
  const url = new URL('./test-worker.js', import.meta.url);
  url.searchParams.set('build', build);
  url.searchParams.set('config', config);
  url.searchParams.set('reset', 'false');
  const worker = new Worker(url, { type: 'module' });
  const port = await new Promise((resolve, reject) => {
    worker.addEventListener('message', ({ data, ports }) => {
      if (ports[0]) resolve(ports[0]);
      else {
        worker.terminate();
        reject(Object.assign(new Error(data?.message), data));
      }
    }, { once: true });
  });
  return { sqlite3: Comlink.wrap(port).sqlite3, terminate: () => worker.terminate() };
}
