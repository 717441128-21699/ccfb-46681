import { deleteDatabaseFiles } from '../db/reset.js';
import { DATA_DIR } from '../config.js';

const removed = deleteDatabaseFiles();
console.log('已清空数据库文件于', DATA_DIR, removed.length ? `（删除 ${removed.length} 个文件）` : '（本无残留）');
