// 诊断：跑测试套件，60s 后打印仍在事件循环里的东西
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const t = setTimeout(() => {
  const h = process._getActiveHandles() || [];
  const r = process._getActiveRequests() || [];
  console.log('--- after 60s ---');
  console.log('active handles:', h.length);
  for (const x of h) {
    console.log('  ', x && x.constructor ? x.constructor.name : typeof x, x && x._id ? ('id=' + x._id) : '');
  }
  console.log('active requests:', r.length);
  for (const x of r) console.log('   req:', x && x.constructor ? x.constructor.name : typeof x);
  process.exit(0);
}, 60000);
t.unref();

const W = path.resolve(os.homedir(), '..', '..', '..', '..');
await import(pathToFileURL(path.resolve('test/test-cache-root-parity.mjs')).href);
console.log('import returned; still importing/executing');