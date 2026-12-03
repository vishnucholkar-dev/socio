import assert from 'node:assert/strict';

class FakeTransaction {
  constructor(store) {
    this.store = store;
    this.pending = 0;
    this.completed = false;
  }

  objectStore() {
    return {
      getAll: () => this.request(() => [...this.store.values()]),
      put: entry => this.request(() => this.store.set(entry.id, structuredClone(entry))),
      delete: id => this.request(() => this.store.delete(id))
    };
  }

  request(operation) {
    const request = { result: undefined, error: null, onsuccess: null, onerror: null };
    this.pending += 1;
    queueMicrotask(() => {
      try {
        request.result = operation();
        request.onsuccess?.({ target: request });
      } catch (error) {
        request.error = error;
        request.onerror?.({ target: request });
        this.onerror?.({ target: this });
      } finally {
        this.pending -= 1;
        queueMicrotask(() => {
          if (this.pending === 0 && !this.completed) {
            this.completed = true;
            this.oncomplete?.({ target: this });
          }
        });
      }
    });
    return request;
  }
}

class FakeDatabase {
  constructor() {
    this.stores = new Map();
    this.objectStoreNames = { contains: name => this.stores.has(name) };
  }

  createObjectStore(name) {
    const store = new Map();
    this.stores.set(name, store);
    return store;
  }

  transaction(name) {
    return new FakeTransaction(this.stores.get(name));
  }

  close() {}
}

class FakeIndexedDB {
  constructor() {
    this.databases = new Map();
  }

  open(name) {
    const request = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
    queueMicrotask(() => {
      let database = this.databases.get(name);
      if (!database) {
        database = new FakeDatabase();
        this.databases.set(name, database);
        request.result = database;
        request.onupgradeneeded?.({ target: request });
      } else {
        request.result = database;
      }
      queueMicrotask(() => request.onsuccess?.({ target: request }));
    });
    return request;
  }
}

const history = await import('../src/services/backupHistory.ts');
let passed = 0;
let failed = 0;

async function runTest(name, test) {
  try {
    globalThis.indexedDB = new FakeIndexedDB();
    await test();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${error.stack || error.message}`);
    failed += 1;
  }
}

console.log('\n--- Running JSON Backup History Tests ---\n');

await runTest('History lists newest exports first and retains only the latest five', async () => {
  const start = Date.UTC(2026, 10, 1, 12, 0, 0);
  for (let index = 0; index < 7; index += 1) {
    await history.saveBackupExport(`{ "snapshot": ${index} }`, `backup-${index}.json`, new Date(start + index * 1000));
  }

  const recent = await history.listRecentBackupExports();
  assert.strictEqual(recent.length, 5);
  assert.deepEqual(recent.map(entry => entry.fileName), [
    'backup-6.json', 'backup-5.json', 'backup-4.json', 'backup-3.json', 'backup-2.json'
  ]);
  assert.strictEqual(recent[0].json, '{ "snapshot": 6 }');
});

await runTest('Same-time exports receive unique IDs and timestamped names can distinguish milliseconds', async () => {
  const sameTime = new Date('2026-11-20T10:15:30.123Z');
  const first = await history.saveBackupExport('{"snapshot":"first"}', 'first.json', sameTime);
  const second = await history.saveBackupExport('{"snapshot":"second"}', 'second.json', sameTime);
  assert.notStrictEqual(first.id, second.id);
  assert.notStrictEqual(
    history.getBackupExportFileName(sameTime),
    history.getBackupExportFileName(new Date(sameTime.getTime() + 1))
  );
  assert.strictEqual((await history.listRecentBackupExports()).length, 2);
});

await runTest('Empty JSON is rejected without creating a history entry', async () => {
  await assert.rejects(history.saveBackupExport('  ', 'empty.json'), /empty/i);
  assert.deepEqual(await history.listRecentBackupExports(), []);
});

await runTest('Unavailable IndexedDB reports a recoverable browser-history error', async () => {
  delete globalThis.indexedDB;
  await assert.rejects(history.listRecentBackupExports(), /history is unavailable/i);
  await assert.rejects(history.saveBackupExport('{}', 'backup.json'), /history is unavailable/i);
});

console.log(`\n--- Backup History Results: ${passed} passed, ${failed} failed ---\n`);
if (failed > 0) process.exitCode = 1;
