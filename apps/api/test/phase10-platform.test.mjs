// Phase 10 (W2) platform unit tests — queues, storage, observability,
// setup CLI. No real Redis/S3/Sentry: Redis is tested at protocol level
// against an in-process fake RESP server, S3/Sentry/OTel via mock fetch,
// SigV4 against the AWS documentation worked example. Live-service
// verification is a CI/staging step and is NOT claimed here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const here = dirname(fileURLToPath(import.meta.url));
const apiDir = join(here, '..');
const repoRoot = join(apiDir, '..', '..');

let queues, redis, worker, storage, s3, obs, adapters, outDir, tmpRoot;

before(() => {
  const tsc = [
    join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    join(apiDir, 'node_modules', 'typescript', 'bin', 'tsc'),
  ].find((p) => existsSync(p));
  assert.ok(tsc, 'typescript compiler not found');
  outDir = mkdtempSync(join(tmpdir(), 'devpilot-phase10-'));
  tmpRoot = mkdtempSync(join(tmpdir(), 'devpilot-phase10-data-'));
  execFileSync(process.execPath, [
    tsc,
    join(apiDir, 'src', 'queues', 'index.ts'),
    join(apiDir, 'src', 'queues', 'redis.ts'),
    join(apiDir, 'src', 'queues', 'worker.ts'),
    join(apiDir, 'src', 'storage', 'index.ts'),
    join(apiDir, 'src', 'storage', 's3.ts'),
    join(apiDir, 'src', 'observability', 'index.ts'),
    join(apiDir, 'src', 'observability', 'adapters.ts'),
    '--outDir', outDir,
    '--rootDir', join(apiDir, 'src'),
    '--module', 'commonjs',
    '--target', 'es2022',
    '--moduleResolution', 'node',
    '--strict',
    '--esModuleInterop',
    '--skipLibCheck',
  ], { stdio: 'pipe' });
  const require = createRequire(import.meta.url);
  queues = require(join(outDir, 'queues', 'index.js'));
  redis = require(join(outDir, 'queues', 'redis.js'));
  worker = require(join(outDir, 'queues', 'worker.js'));
  storage = require(join(outDir, 'storage', 'index.js'));
  s3 = require(join(outDir, 'storage', 's3.js'));
  obs = require(join(outDir, 'observability', 'index.js'));
  adapters = require(join(outDir, 'observability', 'adapters.js'));
});
after(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

/* ---------------- queues: in-memory ---------------- */

test('in-memory queue: enqueue/claim/complete + all 9 job types defined', async () => {
  assert.deepEqual([...queues.JOB_TYPES], [
    'email', 'push', 'ai-review', 'doc-indexing', 'repo-sync',
    'security-scan', 'monitor-check', 'automation', 'report',
  ]);
  const q = new queues.InMemoryQueue();
  assert.match(q.backend, /dev\/test only/);
  const { id, deduped } = await q.enqueue('email', { to: 'a@example.test' });
  assert.equal(deduped, false);
  const job = await q.claim(['push']);
  assert.equal(job, null, 'type filter respected');
  const claimed = await q.claim(['email']);
  assert.equal(claimed.id, id);
  assert.equal(claimed.payload.to, 'a@example.test');
  await q.complete(id);
  const stats = await q.stats();
  assert.equal(stats.counters.completed, 1);
  assert.equal(stats.waiting, 0);
  await assert.rejects(() => q.enqueue('nope', {}), /unknown job type/);
});

test('in-memory queue: idempotency dedupe', async () => {
  const q = new queues.InMemoryQueue();
  const a = await q.enqueue('report', { n: 1 }, { idempotencyKey: 'rep-1' });
  const b = await q.enqueue('report', { n: 2 }, { idempotencyKey: 'rep-1' });
  assert.equal(b.id, a.id);
  assert.equal(b.deduped, true);
  assert.equal((await q.stats()).waiting, 1);
});

test('in-memory queue: delayed/scheduled jobs not claimable early', async () => {
  let now = 1_000_000;
  const q = new queues.InMemoryQueue({ clock: { now: () => now } });
  await q.enqueue('monitor-check', {}, { delayMs: 5_000 });
  await q.enqueue('automation', {}, { runAt: now + 60_000 });
  assert.equal(await q.claim(['monitor-check', 'automation']), null);
  assert.equal((await q.stats()).delayed, 2);
  now += 5_000;
  const job = await q.claim(['monitor-check', 'automation']);
  assert.equal(job.type, 'monitor-check');
});

test('in-memory queue: retry backoff then DLQ after maxAttempts', async () => {
  let now = 0;
  const q = new queues.InMemoryQueue({
    clock: { now: () => now }, random: () => 1, backoffBaseMs: 100, backoffCapMs: 10_000,
  });
  await q.enqueue('security-scan', {}, { maxAttempts: 3 });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const job = await q.claim(['security-scan']);
    assert.ok(job, `attempt ${attempt} claimable`);
    const outcome = await q.fail(job.id, new Error('boom'));
    if (attempt < 3) {
      assert.equal(outcome, 'retried');
      assert.equal(await q.claim(['security-scan']), null, 'backoff delays retry');
      now += 100 * 2 ** (attempt - 1);
    } else {
      assert.equal(outcome, 'dead');
    }
  }
  const dead = await q.deadLetters();
  assert.equal(dead.length, 1);
  assert.equal(dead[0].attempts, 3);
  assert.equal(dead[0].lastError, 'boom');
  const stats = await q.stats();
  assert.equal(stats.counters.retried, 2);
  assert.equal(stats.counters.deadLettered, 1);
});

test('backoffMs: exponential ceiling with cap and jitter', () => {
  assert.equal(queues.backoffMs(0, 100, 10_000, () => 1), 100);
  assert.equal(queues.backoffMs(3, 100, 10_000, () => 1), 800);
  assert.equal(queues.backoffMs(30, 100, 5_000, () => 1), 5_000);
  assert.equal(queues.backoffMs(3, 100, 10_000, () => 0), 0);
});

test('worker runner: dispatch, failure to DLQ path, graceful stop drains', async () => {
  const q = new queues.InMemoryQueue({ random: () => 0 });
  const seen = [];
  const w = new worker.WorkerRunner(q, { pollMs: 5, concurrency: 2 });
  w.register('email', async (job) => { seen.push(job.payload.n); });
  w.register('push', async () => { throw new Error('push down'); });
  await q.enqueue('email', { n: 1 });
  await q.enqueue('push', {}, { maxAttempts: 1 });
  assert.equal(await w.runOnce(), true);
  assert.equal(await w.runOnce(), true);
  assert.equal(await w.runOnce(), false);
  assert.deepEqual(seen, [1]);
  assert.equal((await q.deadLetters()).length, 1);
  assert.equal(w.health().processed, 1);
  assert.equal(w.health().failed, 1);

  // Graceful shutdown: start loop, enqueue slow job, stop waits for it.
  let finished = false;
  const w2 = new worker.WorkerRunner(q, { pollMs: 5 });
  w2.register('report', async () => {
    await new Promise((r) => setTimeout(r, 60));
    finished = true;
  });
  await q.enqueue('report', {});
  w2.start();
  await new Promise((r) => setTimeout(r, 20));
  const drained = await w2.stop();
  assert.equal(drained, true);
  assert.equal(finished, true);
  assert.equal(w2.health().running, false);
});

test('in-memory lock / rate limiter / pub-sub', async () => {
  let now = 0;
  const clock = { now: () => now };
  const lock = new queues.InMemoryLock(clock);
  const a = await lock.acquire('job:x', 1_000);
  assert.ok(a);
  assert.equal(await lock.acquire('job:x', 1_000), null, 'held lock blocks');
  assert.equal(await a.extend(2_000), true);
  now += 1_500;
  assert.equal(await lock.acquire('job:x', 1_000), null, 'extension honored');
  assert.equal(await a.release(), true);
  assert.equal(await a.release(), false, 'double release is false');
  const b = await lock.acquire('job:x', 10);
  assert.ok(b);
  now += 20; // expire
  assert.ok(await lock.acquire('job:x', 10), 'expired lock re-acquirable');

  const rl = new queues.InMemoryRateLimiter(clock);
  assert.equal((await rl.check('u1', 2, 1_000)).allowed, true);
  assert.equal((await rl.check('u1', 2, 1_000)).remaining, 0);
  assert.equal((await rl.check('u1', 2, 1_000)).allowed, false);
  now += 1_001;
  assert.equal((await rl.check('u1', 2, 1_000)).allowed, true, 'window resets');

  const ps = new queues.InMemoryPubSub();
  const got = [];
  const unsub = await ps.subscribe('events', (ch, msg) => got.push(`${ch}:${msg}`));
  await ps.subscribe('events', () => { throw new Error('bad handler'); });
  assert.equal(await ps.publish('events', 'hi'), 2, 'fan-out to both, error isolated');
  assert.deepEqual(got, ['events:hi']);
  assert.equal(ps.handlerErrors, 1);
  await unsub();
  assert.equal(await ps.publish('events', 'again'), 1);
});

/* ---------------- queues: Redis RESP (fake server) ---------------- */

function startFakeRedis() {
  const strings = new Map();
  const zsets = new Map();
  const lists = new Map();
  const subs = new Map(); // channel -> Set<socket>
  const enc = {
    simple: (s) => `+${s}\r\n`,
    error: (s) => `-ERR ${s}\r\n`,
    int: (n) => `:${n}\r\n`,
    bulk: (s) => (s === null || s === undefined ? '$-1\r\n' : `$${Buffer.byteLength(s)}\r\n${s}\r\n`),
    array: (items) => `*${items.length}\r\n${items.map((i) => enc.bulk(i)).join('')}`,
  };
  const zset = (k) => { if (!zsets.has(k)) zsets.set(k, new Map()); return zsets.get(k); };
  const list = (k) => { if (!lists.has(k)) lists.set(k, []); return lists.get(k); };

  function handle(socket, args) {
    const cmd = String(args[0]).toUpperCase();
    const a = args.slice(1);
    switch (cmd) {
      case 'PING': return enc.simple('PONG');
      case 'AUTH': case 'SELECT': return enc.simple('OK');
      case 'SET': {
        const [key, value] = a;
        if (a.includes('NX') && strings.has(key)) return enc.bulk(null);
        strings.set(key, value);
        return enc.simple('OK');
      }
      case 'GET': return enc.bulk(strings.get(a[0]) ?? null);
      case 'DEL': return enc.int(strings.delete(a[0]) ? 1 : 0);
      case 'ZADD': zset(a[0]).set(a[2], Number(a[1])); return enc.int(1);
      case 'ZRANGEBYSCORE': {
        const max = a[2] === '+inf' ? Infinity : Number(a[2]);
        const limitIdx = a.indexOf('LIMIT');
        const count = limitIdx >= 0 ? Number(a[limitIdx + 2]) : Infinity;
        const due = [...zset(a[0]).entries()]
          .filter(([, score]) => score <= max)
          .sort((x, y) => x[1] - y[1])
          .slice(0, count)
          .map(([member]) => member);
        return enc.array(due);
      }
      case 'ZREM': return enc.int(zset(a[0]).delete(a[1]) ? 1 : 0);
      case 'ZCARD': return enc.int(zset(a[0]).size);
      case 'ZCOUNT': {
        const max = a[2] === '+inf' ? Infinity : Number(a[2]);
        return enc.int([...zset(a[0]).values()].filter((s) => s <= max).length);
      }
      case 'LPUSH': list(a[0]).unshift(a[1]); return enc.int(list(a[0]).length);
      case 'LRANGE': return enc.array(list(a[0]).slice(Number(a[1]), Number(a[2]) + 1));
      case 'LLEN': return enc.int(list(a[0]).length);
      case 'INCR': {
        const n = Number(strings.get(a[0]) ?? 0) + 1;
        strings.set(a[0], String(n));
        return enc.int(n);
      }
      case 'PEXPIRE': return enc.int(1);
      case 'PTTL': return enc.int(60_000);
      case 'PUBLISH': {
        const set = subs.get(a[0]) ?? new Set();
        for (const s of set) s.write(enc.array(['message', a[0], a[1]]));
        return enc.int(set.size);
      }
      case 'SUBSCRIBE': {
        if (!subs.has(a[0])) subs.set(a[0], new Set());
        subs.get(a[0]).add(socket);
        return `*3\r\n${enc.bulk('subscribe')}${enc.bulk(a[0])}${enc.int(1)}`;
      }
      case 'UNSUBSCRIBE': {
        subs.get(a[0])?.delete(socket);
        return `*3\r\n${enc.bulk('unsubscribe')}${enc.bulk(a[0])}${enc.int(0)}`;
      }
      default: return enc.error(`unknown command ${cmd}`);
    }
  }

  const server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      // Parse complete RESP arrays (test-grade parser).
      for (;;) {
        const text = buf.toString('utf8');
        if (!text.startsWith('*')) break;
        const lines = text.split('\r\n');
        const count = Number(lines[0].slice(1));
        const args = [];
        let consumed = lines[0].length + 2;
        let complete = true;
        for (let i = 0; i < count; i++) {
          const lenLine = lines[1 + i * 2];
          const value = lines[2 + i * 2];
          if (lenLine === undefined || value === undefined) { complete = false; break; }
          args.push(value);
          consumed += lenLine.length + 2 + Buffer.byteLength(value) + 2;
        }
        if (!complete || buf.length < consumed) break;
        buf = buf.subarray(consumed);
        socket.write(handle(socket, args));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('RESP parser: incremental, nested, null, error', () => {
  const p = new redis.RespParser();
  assert.deepEqual(p.push(Buffer.from('+PO')), []);
  assert.deepEqual(p.push(Buffer.from('NG\r\n:42\r\n$-1\r\n')), ['PONG', 42, null]);
  assert.deepEqual(
    p.push(Buffer.from('*3\r\n$1\r\na\r\n:2\r\n*1\r\n$1\r\nb\r\n')),
    [['a', 2, ['b']]],
  );
  const [err] = p.push(Buffer.from('-ERR nope\r\n'));
  assert.ok(err instanceof redis.RedisError);
  assert.equal(
    redis.encodeCommand(['SET', 'k', 'v v']).toString(),
    '*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$3\r\nv v\r\n',
  );
  const parsed = redis.parseRedisUrl('rediss://user:p%40ss@redis.example:6380/2');
  assert.deepEqual(
    { host: parsed.host, port: parsed.port, username: parsed.username, db: parsed.db, tls: parsed.tls },
    { host: 'redis.example', port: 6380, username: 'user', db: 2, tls: true },
  );
});

test('RedisQueue/Lock/RateLimiter/PubSub over fake RESP server (protocol-level)', async () => {
  const { server, port } = await startFakeRedis();
  try {
    const opts = { host: '127.0.0.1', port };
    const client = new redis.RespClient(opts);
    const q = new redis.RedisQueue(client, { random: () => 0 });
    assert.equal((await q.health()).ok, true);

    const a = await q.enqueue('ai-review', { pr: 7 }, { idempotencyKey: 'rev-7' });
    const b = await q.enqueue('ai-review', { pr: 7 }, { idempotencyKey: 'rev-7' });
    assert.equal(b.deduped, true);
    assert.equal(b.id, a.id);
    await q.enqueue('email', { to: 'x@example.test' }, { delayMs: 60_000 });

    const job = await q.claim(['ai-review', 'email']);
    assert.equal(job.id, a.id);
    assert.equal(job.payload.pr, 7);
    assert.equal(await q.claim(['email']), null, 'delayed job not due');
    assert.equal(await q.fail(job.id, new Error('model down')), 'retried');
    const retry = await q.claim(['ai-review']);
    assert.equal(retry.attempts, 1);
    await q.complete(retry.id);

    const stats = await q.stats();
    assert.equal(stats.delayed, 1);
    assert.equal(stats.counters.completed, 1);
    assert.equal(stats.counters.deduped, 1);

    // DLQ path
    const c = await q.enqueue('report', {}, { maxAttempts: 1 });
    const cj = await q.claim(['report']);
    assert.equal(cj.id, c.id);
    assert.equal(await q.fail(cj.id, 'nope'), 'dead');
    assert.equal((await q.deadLetters()).length, 1);

    const lock = new redis.RedisLock(client);
    const h1 = await lock.acquire('sync:1', 5_000);
    assert.ok(h1);
    assert.equal(await lock.acquire('sync:1', 5_000), null);
    assert.equal(await h1.release(), true);
    assert.ok(await lock.acquire('sync:1', 5_000));

    const rl = new redis.RedisRateLimiter(client);
    assert.equal((await rl.check('api:u1', 1, 60_000)).allowed, true);
    assert.equal((await rl.check('api:u1', 1, 60_000)).allowed, false);

    const ps = new redis.RedisPubSub(client, opts);
    const received = new Promise((resolve) => {
      ps.subscribe('alerts', (ch, msg) => resolve(`${ch}:${msg}`));
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await ps.publish('alerts', 'hello'), 1);
    assert.equal(await received, 'alerts:hello');
    await ps.close();
    await q.close();
  } finally {
    server.close();
  }
});

/* ---------------- storage ---------------- */

test('tenant keys: prefixing, traversal and cross-tenant rejection', () => {
  assert.equal(storage.buildTenantKey('ws_1', 'docs/a.pdf'), 'tenants/ws_1/docs/a.pdf');
  for (const bad of ['../secret', 'a/../../b', '/etc/passwd', 'a\\b', 'a//b', './x', '']) {
    assert.throws(() => storage.buildTenantKey('ws_1', bad), storage.StorageError, bad);
  }
  assert.throws(() => storage.buildTenantKey('../evil', 'x.txt'), /invalid tenant/);
  assert.equal(storage.assertKeyBelongsToTenant('ws_1', 'tenants/ws_1/a.txt'), 'a.txt');
  assert.throws(
    () => storage.assertKeyBelongsToTenant('ws_1', 'tenants/ws_2/a.txt'),
    /does not belong/,
  );
  assert.throws(
    () => storage.assertKeyBelongsToTenant('ws_1', 'tenants/ws_1/../ws_2/a.txt'),
    storage.StorageError,
  );
});

test('upload validation: size limit and MIME allowlist', () => {
  storage.validateUpload(Buffer.from('hi'), 'text/plain');
  assert.throws(
    () => storage.validateUpload(Buffer.alloc(10), 'text/plain', { maxBytes: 5 }),
    /limit is 5/,
  );
  assert.throws(
    () => storage.validateUpload(Buffer.from('MZ'), 'application/x-msdownload'),
    /not allowed/,
  );
  assert.throws(() => storage.validateUpload(Buffer.alloc(0), 'text/plain'), /empty/);
});

test('local FS storage: put/get/list/delete with tenant isolation', async () => {
  const svc = new storage.StorageService(
    new storage.LocalFsStorage(join(tmpRoot, 'local')),
    { quota: new storage.InMemoryQuota(1024) },
  );
  const put = await svc.put('ws_a', 'docs/readme.txt', Buffer.from('hello'), {
    contentType: 'text/plain', metadata: { author: 'test' },
  });
  assert.equal(put.key, 'tenants/ws_a/docs/readme.txt');
  assert.equal(put.etag, storage.sha256Hex(Buffer.from('hello')));
  assert.equal(put.scan.status, 'unavailable', 'no scanner => explicit unavailable, not fake clean');

  const got = await svc.get('ws_a', put.key);
  assert.equal(got.data.toString(), 'hello');
  assert.equal(got.object.metadata.author, 'test');
  await assert.rejects(() => svc.get('ws_b', put.key), /does not belong/);
  assert.equal((await svc.list('ws_a')).length, 1);
  assert.equal((await svc.list('ws_b')).length, 0);
  assert.equal(await svc.presign('ws_a', put.key, 'get', 60), null, 'local cannot presign');

  await assert.rejects(
    () => svc.put('ws_a', 'big.txt', Buffer.alloc(2000), { contentType: 'text/plain' }),
    /quota exceeded/,
  );
  assert.equal(await svc.delete('ws_a', put.key), true);
  assert.equal(await svc.head('ws_a', put.key), null);
});

test('malware scan hook: infected rejected, requireScan rejects unavailable', async () => {
  const provider = new storage.LocalFsStorage(join(tmpRoot, 'scan'));
  const infected = new storage.StorageService(provider, {
    scanner: { name: 'fake', scan: async () => ({ status: 'infected', scanner: 'fake', detail: 'EICAR' }) },
  });
  await assert.rejects(
    () => infected.put('ws_a', 'x.txt', Buffer.from('x'), { contentType: 'text/plain' }),
    /malware|rejected by scanner/,
  );
  const strict = new storage.StorageService(provider, { requireScan: true });
  await assert.rejects(
    () => strict.put('ws_a', 'x.txt', Buffer.from('x'), { contentType: 'text/plain' }),
    /scan required but unavailable/,
  );
  const httpScanner = new storage.HttpMalwareScanner('http://scanner.test/scan', async () => ({
    ok: true, status: 200, json: async () => ({ clean: true }),
  }));
  assert.equal((await httpScanner.scan(Buffer.from('x'), 'text/plain')).status, 'clean');
});

test('SigV4: matches AWS documentation worked example', () => {
  const signed = s3.signRequest({
    method: 'GET',
    url: new URL('https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08'),
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    payload: '',
    region: 'us-east-1',
    service: 'iam',
    credentials: {
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    },
    date: new Date('2015-08-30T12:36:00Z'),
  });
  // Canonical-request hash from the AWS SigV4 documentation example.
  assert.equal(
    s3.sha256HexStr(signed.canonicalRequest),
    'f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59',
  );
  assert.equal(signed.signature, '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
  assert.match(signed.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20150830\/us-east-1\/iam\/aws4_request/);
});

test('S3 storage via mock fetch: put/get/list/presign, tenant guard', async () => {
  const calls = [];
  const objects = new Map();
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = new URL(String(url));
    const key = decodeURIComponent(u.pathname.replace(/^\/bucket\//, ''));
    if (init.method === 'PUT') {
      objects.set(key, Buffer.from(init.body));
      return new Response(null, { status: 200, headers: { etag: '"abc123"' } });
    }
    if (init.method === 'GET' && u.searchParams.get('list-type') === '2') {
      const prefix = u.searchParams.get('prefix');
      const contents = [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k).length}</Size><ETag>"e"</ETag><LastModified>2027-01-01T00:00:00Z</LastModified></Contents>`)
        .join('');
      // Include a foreign-tenant key: list must filter it out.
      return new Response(
        `<ListBucketResult>${contents}<Contents><Key>tenants/other/secret.txt</Key><Size>3</Size></Contents></ListBucketResult>`,
        { status: 200 },
      );
    }
    if (init.method === 'GET') {
      const data = objects.get(key);
      if (!data) return new Response('NoSuchKey', { status: 404 });
      return new Response(data, {
        status: 200,
        headers: { 'content-type': 'text/plain', etag: '"abc123"', 'x-amz-meta-author': 'test' },
      });
    }
    if (init.method === 'HEAD') return new Response(null, { status: 200 });
    if (init.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
    return new Response('?', { status: 400 });
  };
  const provider = new s3.S3Storage({
    bucket: 'bucket',
    region: 'us-east-1',
    endpoint: 'http://minio.test:9000',
    credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
    fetchFn: mockFetch,
  });
  assert.match(provider.backend, /s3-compatible/);

  const put = await provider.put('ws_a', 'docs/a.txt', Buffer.from('data'), {
    contentType: 'text/plain', metadata: { author: 'test' },
  });
  assert.equal(put.key, 'tenants/ws_a/docs/a.txt');
  assert.equal(put.etag, 'abc123');
  const putCall = calls.find((c) => c.init.method === 'PUT');
  assert.match(putCall.init.headers.authorization, /AWS4-HMAC-SHA256/);
  assert.equal(putCall.init.headers['x-amz-meta-author'], 'test');
  assert.ok(putCall.init.headers['x-amz-content-sha256']);

  const got = await provider.get('ws_a', put.key);
  assert.equal(got.data.toString(), 'data');
  assert.equal(got.object.metadata.author, 'test');
  await assert.rejects(() => provider.get('ws_b', put.key), /does not belong/);

  const listed = await provider.list('ws_a');
  assert.deepEqual(listed.map((o) => o.key), ['tenants/ws_a/docs/a.txt']);

  const presigned = await provider.presign('ws_a', put.key, 'get', 300);
  const pu = new URL(presigned);
  assert.equal(pu.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(pu.searchParams.get('X-Amz-Expires'), '300');
  assert.ok(pu.searchParams.get('X-Amz-Signature'));
  assert.ok(!presigned.includes('SK'), 'secret never in presigned URL');
  await assert.rejects(() => provider.presign('ws_b', put.key, 'get', 60), /does not belong/);

  assert.equal(s3.s3FromEnv({}), null, 'unconfigured S3 is null, not half-built');
  assert.ok(s3.s3FromEnv({ S3_BUCKET: 'b', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's' }));
});

/* ---------------- observability ---------------- */

test('metrics registry: counters/gauge/histogram Prometheus text', () => {
  const reg = new obs.MetricsRegistry();
  reg.incCounter('http_requests_total', 'requests', { method: 'GET', status: '200' });
  reg.incCounter('http_requests_total', 'requests', { method: 'GET', status: '200' });
  reg.setGauge('queue_depth', 'depth', { queue: 'email' }, 3);
  reg.observeHistogram('http_duration_seconds', 'duration', { route: '/x' }, 0.07);
  reg.observeHistogram('http_duration_seconds', 'duration', { route: '/x' }, 2);
  const text = reg.render();
  assert.match(text, /# TYPE http_requests_total counter/);
  assert.match(text, /http_requests_total\{method="GET",status="200"\} 2/);
  assert.match(text, /queue_depth\{queue="email"\} 3/);
  assert.match(text, /http_duration_seconds_bucket\{le="0.1",route="\/x"\} 1/);
  assert.match(text, /http_duration_seconds_bucket\{le="\+Inf",route="\/x"\} 2/);
  assert.match(text, /http_duration_seconds_count\{route="\/x"\} 2/);
  assert.throws(() => reg.incCounter('bad-name!', 'x'), /invalid metric name/);
});

test('metrics handler: token gate', async () => {
  const reg = new obs.MetricsRegistry();
  reg.incCounter('up_total', 'up');
  const open = obs.createMetricsHandler(reg);
  assert.equal((await open({})).status, 200);
  const gated = obs.createMetricsHandler(reg, { token: 's3cret-token' });
  assert.equal((await gated({})).status, 401);
  assert.equal((await gated({ authorization: 'Bearer wrong' })).status, 401);
  const ok = await gated({ 'x-metrics-token': 's3cret-token' });
  assert.equal(ok.status, 200);
  assert.match(ok.contentType, /text\/plain/);
});

test('structured logger: JSON, redaction, correlation id', () => {
  const lines = [];
  const logger = new obs.StructuredLogger({ sink: (l) => lines.push(l), level: 'debug' });
  obs.withCorrelationId('corr-12345678', () => {
    logger.info('login ok', {
      userId: 'u1',
      password: 'hunter2',
      nested: { apiKey: 'sk-live-123', note: 'Bearer abc.def.ghi' },
      db: 'postgresql://user:p4ss@db:5432/app',
    });
  });
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.level, 'info');
  assert.equal(entry.correlationId, 'corr-12345678');
  assert.equal(entry.password, '[REDACTED]');
  assert.equal(entry.nested.apiKey, '[REDACTED]');
  assert.ok(!lines[0].includes('hunter2'));
  assert.ok(!lines[0].includes('sk-live-123'));
  assert.ok(!lines[0].includes('p4ss'));
  assert.match(entry.nested.note, /Bearer \[REDACTED\]/);
  assert.equal(obs.sanitizeCorrelationId('bad id with spaces!').length, 36, 'uuid fallback');
  assert.equal(obs.sanitizeCorrelationId('valid-id_123'), 'valid-id_123');
});

test('Sentry/OTel adapters: disabled explicit, delivery via mock fetch', async () => {
  const off = adapters.SentryAdapter.fromEnv({});
  assert.equal(off.status.enabled, false);
  assert.match(off.status.reason, /SENTRY_DSN/);
  assert.deepEqual(
    await off.captureException(new Error('x')),
    { delivered: false, reason: 'SENTRY_DSN not configured' },
  );
  const otelOff = adapters.OtelAdapter.fromEnv({});
  assert.equal(otelOff.status.enabled, false);
  assert.equal((await otelOff.sendSpan({ name: 's', startTimeMs: 0, endTimeMs: 1 })).delivered, false);

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200 };
  };
  const sentry = adapters.SentryAdapter.fromEnv(
    { SENTRY_DSN: 'https://publickey@o1.ingest.sentry.io/42', NODE_ENV: 'test' },
    mockFetch,
  );
  assert.equal(sentry.status.enabled, true);
  const res = await sentry.captureException(new Error('kaboom'), { token: 'should-hide' });
  assert.equal(res.delivered, true);
  assert.equal(calls[0].url, 'https://o1.ingest.sentry.io/api/42/envelope/');
  assert.ok(!calls[0].init.body.includes('should-hide'), 'context redacted');
  assert.match(calls[0].init.body, /kaboom/);

  const otel = adapters.OtelAdapter.fromEnv(
    { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318', OTEL_SERVICE_NAME: 'api' },
    mockFetch,
  );
  const spanRes = await otel.sendSpan({ name: 'GET /x', startTimeMs: 1000, endTimeMs: 1250 });
  assert.equal(spanRes.delivered, true);
  assert.equal(calls[1].url, 'http://collector:4318/v1/traces');
  const payload = JSON.parse(calls[1].init.body);
  assert.equal(payload.resourceSpans[0].scopeSpans[0].spans[0].name, 'GET /x');
});

test('health checks aggregation', async () => {
  const result = await obs.runHealthChecks([
    { name: 'db', run: async () => ({ ok: true }) },
    { name: 'redis', run: async () => { throw new Error('down'); } },
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.checks[1].detail, 'down');
  assert.ok(result.checks.every((c) => typeof c.latencyMs === 'number'));
});

/* ---------------- setup CLI ---------------- */

test('setup CLI --check --json: statuses, no secret leakage', () => {
  const script = join(repoRoot, 'scripts', 'setup.mjs');
  const env = {
    ...process.env,
    DATABASE_URL: '', REDIS_URL: '', S3_BUCKET: '', S3_ACCESS_KEY: '', S3_SECRET_KEY: '',
    STRIPE_SECRET_KEY: 'sk_test_TOPSECRETVALUE', STRIPE_WEBHOOK_SECRET: '',
    SENTRY_DSN: '', OTEL_EXPORTER_OTLP_ENDPOINT: '',
    STORAGE_LOCAL_DIR: join(tmpRoot, 'setup-storage'),
  };
  const run = spawnSync(process.execPath, [script, '--check', '--json', '--no-probe'], {
    env, encoding: 'utf8',
  });
  assert.ok(!run.stdout.includes('TOPSECRETVALUE'), 'secret value never printed');
  const { checks } = JSON.parse(run.stdout);
  const byName = Object.fromEntries(checks.map((c) => [c.name, c.status]));
  assert.equal(byName['Database (PostgreSQL)'], 'Not Configured');
  assert.equal(byName['Redis (queues/locks/pub-sub)'], 'Not Configured');
  assert.equal(byName['Stripe billing'], 'Failed', 'partial Stripe config is Failed');
  assert.equal(byName.Sentry, 'Disabled');
  assert.equal(byName.OpenTelemetry, 'Disabled');
  assert.equal(run.status, 1, 'Failed rows => exit 1');
});

test('setup CLI --write-env: placeholders only, refuses overwrite', () => {
  const script = join(repoRoot, 'scripts', 'setup.mjs');
  const envFile = join(tmpRoot, 'generated', '.env');
  const first = spawnSync(
    process.execPath, [script, '--write-env', '--env-path', envFile, '--no-probe', '--json'],
    { env: { ...process.env, STORAGE_LOCAL_DIR: join(tmpRoot, 's2') }, encoding: 'utf8' },
  );
  assert.ok(existsSync(envFile));
  const content = readFileSync(envFile, 'utf8');
  assert.match(content, /JWT_SECRET=change-me/);
  assert.match(content, /REDIS_URL=redis:\/\/localhost:6379/);
  const second = spawnSync(
    process.execPath, [script, '--write-env', '--env-path', envFile, '--no-probe', '--json'],
    { env: { ...process.env, STORAGE_LOCAL_DIR: join(tmpRoot, 's2') }, encoding: 'utf8' },
  );
  assert.equal(second.status, 1, 'overwrite refused without --force');
  assert.match(second.stderr, /already exists/);
  void first;
});
