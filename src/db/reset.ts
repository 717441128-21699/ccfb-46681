import { existsSync, rmSync } from 'node:fs';
import { DB_PATH } from '../config.js';

/** 删除数据库主文件及 WAL/SHM 侧车文件，保证每次从零开始 */
export function deleteDatabaseFiles(dbPath: string = DB_PATH): string[] {
  const targets = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  const removed: string[] = [];
  for (const f of targets) {
    if (existsSync(f)) {
      try {
        rmSync(f, { force: true });
        removed.push(f);
      } catch (err) {
        throw new Error(`无法删除数据库文件 ${f}（可能仍被进程占用）: ${(err as Error).message}`);
      }
    }
  }
  return removed;
}
