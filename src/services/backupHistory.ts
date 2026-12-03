export interface BackupHistoryEntry {
  id: string;
  fileName: string;
  createdAt: string;
  json: string;
}

const DATABASE_NAME = 'rockcliff-json-backup-history';
const DATABASE_VERSION = 1;
const STORE_NAME = 'exports';
export const MAX_BACKUP_HISTORY = 5;
let fallbackIdCounter = 0;

export function getBackupExportFileName(date: Date = new Date()): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const timestamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${pad(date.getMilliseconds(), 3)}`;
  return `rockcliff-society-backup-${timestamp}.json`;
}

export function newestBackupExports(entries: BackupHistoryEntry[]): BackupHistoryEntry[] {
  return [...entries]
    .sort((left, right) => {
      const timeDifference = Date.parse(right.createdAt) - Date.parse(left.createdAt);
      return timeDifference || right.id.localeCompare(left.id);
    })
    .slice(0, MAX_BACKUP_HISTORY);
}

function openDatabase(): Promise<IDBDatabase> {
  const factory = globalThis.indexedDB;
  if (!factory) {
    return Promise.reject(new Error('Browser backup history is unavailable. You can still download and import JSON files.'));
  }

  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(DATABASE_NAME, DATABASE_VERSION);
    } catch (error) {
      reject(error instanceof Error ? error : new Error('Could not open browser backup history.'));
      return;
    }

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open browser backup history.'));
    request.onblocked = () => reject(new Error('Browser backup history is busy in another tab. Close the other tab and try again.'));
  });
}

function makeExportId(createdAt: Date): string {
  const randomId = globalThis.crypto?.randomUUID?.();
  fallbackIdCounter += 1;
  return `${createdAt.getTime()}-${randomId || `${Math.random().toString(36).slice(2)}-${fallbackIdCounter}`}`;
}

function databaseError(transaction: IDBTransaction): Error {
  return transaction.error || new Error('Browser backup history could not be updated.');
}

export async function listRecentBackupExports(): Promise<BackupHistoryEntry[]> {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readonly');
      const request = transaction.objectStore(STORE_NAME).getAll();
      let entries: BackupHistoryEntry[] = [];
      request.onsuccess = () => {
        entries = request.result as BackupHistoryEntry[];
      };
      transaction.oncomplete = () => resolve(newestBackupExports(entries));
      transaction.onerror = () => reject(databaseError(transaction));
      transaction.onabort = () => reject(databaseError(transaction));
    });
  } finally {
    database.close();
  }
}

export async function saveBackupExport(json: string, fileName: string, createdAt: Date = new Date()): Promise<BackupHistoryEntry> {
  if (!json.trim()) throw new Error('The JSON backup is empty and was not added to history.');

  const entry: BackupHistoryEntry = {
    id: makeExportId(createdAt),
    fileName,
    createdAt: createdAt.toISOString(),
    json
  };
  const database = await openDatabase();

  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const saveRequest = store.put(entry);

      saveRequest.onsuccess = () => {
        const listRequest = store.getAll();
        listRequest.onsuccess = () => {
          const retainedIds = new Set(newestBackupExports(listRequest.result as BackupHistoryEntry[]).map(item => item.id));
          for (const item of listRequest.result as BackupHistoryEntry[]) {
            if (!retainedIds.has(item.id)) store.delete(item.id);
          }
        };
      };

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(databaseError(transaction));
      transaction.onabort = () => reject(databaseError(transaction));
    });
    return entry;
  } finally {
    database.close();
  }
}
