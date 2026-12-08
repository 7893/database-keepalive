import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { URL as NodeURL } from 'node:url';
import { parseDatabases, schedulePolicy, safeMessage, SafeError, parseConfig, dailyPolicy, parseRetention, retentionRule } from '../src/config.ts';
import { dailyPlan, requestId, INTERVAL, RETRY_WINDOW } from '../src/schedule.ts';
import { checkin, openDriver, Oracle, Supabase, MySQL, type Driver, type Checkin } from '../src/db.ts';
import { handleRequest as workerRequest, STATUS_CACHE_TTL_MS } from '../src/worker.ts';
import { writeOne, type DriverFactory } from '../src/execute.ts';
import { schedulerHarness } from './scheduler-helpers.ts';
import type { Connection } from 'mysql2/promise';

const database = { id: 'one', type: 'supabase', url: 'https://example.com', key: 'sb_secret_test', name: 'One', region: '' } as const;
const env = { CONFIG: JSON.stringify({ timezone: 'Asia/Hong_Kong', dailyCheckins: { min: 1, max: 3 }, databases: [database] }) } as Env;
const harnesses = new WeakMap<Env, ReturnType<typeof schedulerHarness>>();
async function runScheduled(env: Env, now: number, factory: DriverFactory) {
  let harness = harnesses.get(env);
  if (!harness) { harness = schedulerHarness(env, now, factory); harnesses.set(env, harness); }
  await harness.tick(now);
}
async function handleRequest(request: Request, env: Env, factory: DriverFactory) {
  const harness = harnesses.get(env) ?? schedulerHarness(env, Date.now(), factory);
  return workerRequest(request, env, factory, () => harness.runner.nextTimes());
}
const record: Checkin = { id: '1', ping_time: '2026-10-14T00:00:00.000Z', status: 'SUCCESS' };
function memoryDriver() {
  const rows = new Map<string, Checkin>();
  let inserts = 0, closes = 0;
  const driver: Driver = {
    latest: async () => [...rows.values()],
    find: async id => rows.get(id),
    insert: async id => { inserts++; rows.set(id, record); },
    prune: async () => {},
    close: async () => { closes++; },
  };
  return { driver, rows, counts: () => ({ inserts, closes }) };
}

test('configuration rejects duplicate IDs, Db2, insecure URLs and invalid schedule bounds', () => {
  for (const entries of [[database, database], [{ ...database, type: 'db2' }], [{ ...database, url: 'http://example.com' }], [{ ...database, url: 'https://user:password@example.com' }], [{ ...database, schema: 'bad\nschema' }], [{ ...database, schema: '2026_keepalive' }]]) {
    assert.throws(() => parseDatabases(JSON.stringify(entries)), SafeError);
  }
  assert.throws(() => schedulePolicy(0, 3));
  assert.throws(() => schedulePolicy(3, 2));
  assert.throws(() => schedulePolicy(1, 73));
  assert.equal(parseDatabases(JSON.stringify([database]))[0]?.id, 'one');
  assert.equal((parseDatabases(JSON.stringify([{ ...database, schema: 'keepalive_2026' }]))[0] as typeof database & { schema: string }).schema, 'keepalive_2026');
});

test('plans are deterministic, bounded and aligned to seconds', async () => {
  const day = Date.UTC(2026, 9, 14);
  for (let i = 0; i < 30; i++) {
    const policy = { min: 1, max: 12 };
    const plan = await dailyPlan(`db-${i}`, day, policy);
    assert.deepEqual(plan, await dailyPlan(`db-${i}`, day + 1234, policy));
    assert.ok(plan.length >= 1 && plan.length <= 12);
    for (const [index, time] of plan.entries()) {
      assert.ok(time >= day && time < day + 86_400_000);
      assert.equal(time % 1000, 0);
      if (index > 0) assert.ok(time - plan[index - 1]! >= 1000);
    }
  }
});

test('configuration supports repeated database types, global counts and per-node overrides', () => {
  const types = [database,
    { id: 'adb', type: 'oracle', url: 'https://example.com/ords/schema', user: 'schema', password: 'private' },
    { id: 'mysql', type: 'mysql', binding: 'MYSQL_JP' }];
  const databases = Array.from({ length: 30 }, (_, i) => ({ ...types[i % 3], id: `node-${i}`, ...(i === 0 ? { dailyCheckins: 2 } : {}) }));
  const config = parseConfig(JSON.stringify({ timezone: 'Europe/London', dailyCheckins: { min: 2, max: 5 }, databases }));
  assert.equal(config.databases.length, 30);
  assert.deepEqual(dailyPolicy(config.databases[0]!.dailyCheckins!), { min: 2, max: 2 });
  assert.deepEqual(dailyPolicy(config.databases[1]!.dailyCheckins ?? config.dailyCheckins), { min: 2, max: 5 });
  for (const dailyCheckins of [0, 73, 1.5, '3', {}, { min: 2 }, { min: 4, max: 2 }, { min: 1, max: 2.5 }]) {
    assert.throws(() => parseConfig(JSON.stringify({ databases: [database], dailyCheckins })), SafeError);
    assert.throws(() => parseConfig(JSON.stringify({ databases: [{ ...database, dailyCheckins }] })), SafeError);
  }
  assert.throws(() => parseConfig(JSON.stringify({ databases: [database], timezone: 'not/a-timezone' })), SafeError);
});

test('fixed counts are exact and random ranges remain bounded up to 72 events', async () => {
  const day = Date.UTC(2026, 9, 14);
  for (const count of [1, 3, 12, 36, 72]) {
    const plan = await dailyPlan('fixed', day, dailyPolicy(count));
    assert.equal(plan.length, count);
    assert.equal(new Set(plan).size, count);
    assert.ok(plan.every(t => t >= day && t < day + 86_400_000));
    assert.ok(plan.slice(1).every((t, i) => t - plan[i]! >= 1000));
  }
  const counts = new Set<number>();
  for (let i = 0; i < 30; i++) {
    const plan = await dailyPlan('random', day + i * 86_400_000, { min: 2, max: 5 });
    assert.ok(plan.length >= 2 && plan.length <= 5);
    counts.add(plan.length);
  }
  assert.ok(counts.size > 1);
});

test('display timezone does not change UTC scheduling and many nodes use bounded connections', async () => {
  const clock = mock.method(Date, 'now', () => Date.UTC(2026, 9, 14, 12));
  const databases = Array.from({ length: 24 }, (_, i) => ({ ...database, id: `node-${i}` }));
  let active = 0, peak = 0;
  const factory: DriverFactory = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 1));
    return { ...memoryDriver().driver, close: async () => { active--; } };
  };
  try {
    const responses = [];
    for (const timezone of ['Asia/Hong_Kong', 'America/New_York']) {
      const configEnv = { ...env, CONFIG: JSON.stringify({ timezone, dailyCheckins: 3, databases }) };
      const response = await handleRequest(new Request('https://test/api/status'), configEnv, factory);
      const body = await response.json() as { timezone: string; instances: { id: string; next_time: string }[] };
      assert.equal(body.timezone, timezone);
      assert.equal(body.instances.length, databases.length);
      assert.deepEqual(body.instances.map(x => x.id), databases.map(x => x.id));
      responses.push(body.instances.map(x => x.next_time));
    }
    assert.deepEqual(responses[0], responses[1]);
    assert.ok(peak <= 6);
    assert.equal(active, 0);
  } finally { clock.mock.restore(); }
});

test('status degrades next_time to null when scheduler RPC fails', async () => {
  const memory = memoryDriver();
  const response = await workerRequest(new Request('https://test/api/status'), env, async () => memory.driver, async () => {
    throw new Error('transient DO failure');
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { instances: { id: string; next_time: string | null; last_status: string }[] };
  assert.equal(body.instances[0]?.id, 'one');
  assert.equal(body.instances[0]?.next_time, null);
  assert.equal(body.instances[0]?.last_status, 'EMPTY');
});

test('scheduled handler applies per-node fixed counts rather than the global range', async () => {
  const memory = memoryDriver();
  const settings = { dailyCheckins: { min: 2, max: 5 }, databases: [{ ...database, dailyCheckins: 1 }] };
  const configEnv = { ...env, CONFIG: JSON.stringify(settings) };
  const day = Date.UTC(2026, 9, 14);
  const planned = (await dailyPlan(database.id, day, { min: 1, max: 1 }))[0]!;
  await runScheduled(configEnv, planned, async () => memory.driver);
  await runScheduled(configEnv, planned + INTERVAL, async () => memory.driver);
  assert.equal(memory.counts().inserts, 1);
  assert.ok(memory.rows.has(await requestId(`scheduled-v2:${database.id}:${planned}`)));
});

test('IDs are stable UUIDs and isolate databases and scheduled times', async () => {
  const id = await requestId('scheduled-v2:one:123');
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.equal(id, await requestId('scheduled-v2:one:123'));
  assert.notEqual(id, await requestId('scheduled-v2:two:123'));
  assert.notEqual(id, await requestId('scheduled-v2:one:456'));
});

test('check-in requires a committed receipt and a retry never inserts twice', async () => {
  const memory = memoryDriver(), id = await requestId('test');
  await checkin(memory.driver, id);
  await checkin(memory.driver, id);
  assert.equal(memory.counts().inserts, 1);
  const noReceipt: Driver = { ...memory.driver, find: async () => undefined, insert: async () => {} };
  await assert.rejects(checkin(noReceipt, id), /receipt not found/);
  await assert.rejects(checkin(memory.driver, "' OR 1=1 --"), /Invalid request ID/);
});

test('HTTP cannot trigger writes, including the removed manual endpoint', async () => {
  let opened = 0;
  const factory: DriverFactory = async () => { opened++; return memoryDriver().driver; };
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    const response = await handleRequest(new Request('https://test/api/trigger', { method }), env, factory);
    assert.equal(response.status, 404);
  }
  const methodNotAllowed = await handleRequest(new Request('https://test/api/status', { method: 'POST' }), env, factory);
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get('Allow'), 'GET, HEAD');
  assert.equal(methodNotAllowed.headers.get('Cache-Control'), 'no-store');
  assert.equal(opened, 0);
});

test('status is read-only, reports query failures and never exposes connection fields', async () => {
  const memory = memoryDriver();
  const response = await handleRequest(new Request('https://test/api/status'), env, async () => memory.driver);
  const body = await response.text();
  assert.ok(!body.includes(database.key) && !body.includes(database.url));
  assert.equal(memory.counts().inserts, 0);
  assert.equal(JSON.parse(body).instances[0].last_status, 'EMPTY');
  const failure = await handleRequest(new Request('https://test/api/status'), env, async () => { throw new Error('private'); });
  assert.equal((await failure.json() as { instances: { last_status: string }[] }).instances[0]?.last_status, 'FAILED');
});

test('scheduled retries share an ID across ticks and successful ticks remain idempotent', async () => {
  const memory = memoryDriver();
  const now = (await dailyPlan('one', Date.UTC(2026, 9, 14), { min: 1, max: 3 }))[0]!;
  let attempts = 0;
  const factory: DriverFactory = async () => {
    if (++attempts === 1) throw new Error('temporary network failure');
    return memory.driver;
  };
  await runScheduled(env, now, factory);
  await runScheduled(env, now + INTERVAL, factory);
  await runScheduled(env, now + INTERVAL * 2, factory);
  assert.equal(memory.counts().inserts, 1);
});

test('Oracle commits explicitly and rejects errors in any ORDS statement', async () => {
  const sql: string[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sql.push(JSON.parse(String(init.body)).statementText);
    return new Response(JSON.stringify({ items: [{ errorCode: 0 }] }));
  });
  try {
    const driver = new Oracle({ id: 'adb', name: 'ADB', region: '', type: 'oracle', url: 'https://example.com/ords/schema', user: 'schema', password: 'secret' });
    await driver.insert(await requestId('oracle'));
    assert.match(sql[0]!, /COMMIT;/);
    await driver.latest();
    assert.match(sql[1]!, /ORDER BY keepalive_log.ping_time DESC, id DESC FETCH FIRST 10 ROWS ONLY$/);
    fetchMock.mock.mockImplementation(async () => new Response(JSON.stringify({ items: [{ errorCode: 0 }, { errorCode: 942, errorDetails: 'secret upstream SQL' }] })));
    await assert.rejects(driver.latest(), /Oracle SQL error 942/);
  } finally { fetchMock.mock.restore(); }
});

test('Supabase secret keys are not sent as JWTs; duplicate inserts request ignore-duplicates', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get('apikey'), database.key);
    assert.equal(headers.get('Content-Profile'), 'keepalive_2026');
    assert.equal(headers.get('Accept-Profile'), null);
    assert.equal(headers.get('Authorization'), null);
    assert.match(headers.get('Prefer')!, /ignore-duplicates/);
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 201 });
  });
  try { await new Supabase({ ...database, schema: 'keepalive_2026' }).insert(await requestId('supabase')); }
  finally { fetchMock.mock.restore(); }
});

test('timezone-less database times are UTC even on a non-UTC host', async () => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/New_York';
  const fetchMock = mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    assert.equal(new URL(String(url)).searchParams.get('limit'), '10');
    assert.equal(new Headers(init.headers).get('Accept-Profile'), 'keepalive_2026');
    assert.equal(new Headers(init.headers).get('Content-Profile'), null);
    return new Response(JSON.stringify([
    { ...record, ping_time: '2026-10-14T03:43:59.776879' },
    { ...record, ping_time: '2026-10-14T11:43:59.776+08:00' },
  ]));
  });
  try {
    const rows = await new Supabase({ ...database, schema: 'keepalive_2026' }).latest();
    assert.equal(rows[0]?.ping_time, '2026-10-14T03:43:59.776Z');
    assert.equal(rows[1]?.ping_time, rows[0]?.ping_time);
    const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Hong_Kong', hour: '2-digit', hourCycle: 'h23' }).format(new Date(rows[0]!.ping_time));
    assert.equal(hour, '11');
  } finally {
    fetchMock.mock.restore();
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('Supabase schema selection prefers per-database settings, then Worker defaults, then public', async () => {
  const profiles: (string | null)[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    profiles.push(new Headers(init.headers).get('Accept-Profile'));
    return new Response('[]');
  });
  try {
    await (await openDriver(database, {})).latest();
    await (await openDriver(database, { SUPABASE_SCHEMA: 'keepalive_2026' })).latest();
    await (await openDriver({ ...database, schema: 'public' }, { SUPABASE_SCHEMA: 'keepalive_2026' })).latest();
    assert.deepEqual(profiles, ['public', 'keepalive_2026', 'public']);
  } finally { fetchMock.mock.restore(); }
});

test('MySQL recent activity reads the ten newest receipts', async () => {
  const connection = { end: async () => {}, destroy: () => {}, query: async (query: unknown) => {
    assert.ok(query && typeof query === 'object' && 'sql' in query && typeof query.sql === 'string');
    assert.match(query.sql, /ORDER BY keepalive_logs.ping_time DESC, keepalive_logs.id DESC LIMIT 10$/);
    return [Array.from({ length: 10 }, (_, index) => ({ ...record, id: String(10 - index) })), []];
  } } satisfies Pick<Connection, 'query' | 'end' | 'destroy'>;
  const rows = await new MySQL(connection).latest();
  assert.equal(rows.length, 10);
  assert.equal(rows[0]?.id, '10');
  assert.equal(rows[9]?.id, '1');
});

test('database redirects are rejected without forwarding credentials', async () => {
  let calls = 0;
  const fetchMock = mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    calls++;
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://untrusted.example' } });
  });
  try {
    await assert.rejects(new Supabase(database).latest(), /HTTP 302/);
    assert.equal(calls, 1);
  } finally { fetchMock.mock.restore(); }
});

test('MySQL only ignores duplicate keys; permission errors still fail without UPDATE or DDL', async () => {
  let errno = 1062;
  const connection = { end: async () => {}, destroy: () => {}, query: async (query: unknown) => {
    assert.ok(query && typeof query === 'object' && 'sql' in query && typeof query.sql === 'string');
    assert.match(query.sql, /^INSERT INTO/);
    assert.doesNotMatch(query.sql, /UPDATE|CREATE|IGNORE/);
    throw { errno };
  } } satisfies Pick<Connection, 'query' | 'end' | 'destroy'>;
  const driver = new MySQL(connection);
  await driver.insert(await requestId('mysql'));
  errno = 1142;
  await assert.rejects(driver.insert(await requestId('mysql')));
  assert.equal(safeMessage(new Error('sensitive payload')), 'Database request failed; check connectivity and credentials.');
});


test('retention preserves the selected rule through serialization and rejects ambiguous settings', () => {
  for (const [retention, mode] of [
    [{ maxRows: 12 }, 'maxRows'],
    [{ maxAgeDays: 3 }, 'maxAgeDays'],
  ] as const) {
    const input = JSON.stringify({ databases: [{ ...database, retention }], retention });
    const config = parseConfig(JSON.stringify(parseConfig(input)));
    assert.equal(retentionRule(config.retention)?.mode, mode);
    assert.equal(retentionRule(config.databases[0]!.retention!)?.mode, mode);
    assert.deepEqual(Object.keys(config.retention), Object.keys(retention));
  }
  assert.deepEqual(parseConfig(JSON.stringify({ databases: [database] })).retention, { maxRows: 128 });
  assert.equal(parseConfig(JSON.stringify({ databases: [database], retention: false })).retention, false);
  for (const value of [{ maxAgeDays: 30, maxRows: 120 }, { maxRows: 120, maxAgeDays: 30 }, null, true, {}, [], 30, { maxRows: 11 }, { maxAgeDays: 2 }, { maxRows: 12, maxAgeDays: 2 }, { maxRows: 0 }, { maxAgeDays: -1 }, { maxRows: 1.5 }, { maxRows: '10' }, { maxRows: 2147483648 }, { maxAgeDays: 36501 }, { maxRows: 12, typo: 30 }]) {
    assert.throws(() => parseRetention(value), SafeError);
  }
});

test('retention inherits globally, overrides per node, can be disabled, and never runs on HTTP reads', async () => {
  const calls: { mode: string; value: number }[] = [];
  const memory = memoryDriver();
  memory.driver.prune = async rule => { calls.push(rule); };
  const time = (await dailyPlan(database.id, Date.UTC(2026, 9, 14), { min: 1, max: 1 }))[0]!;
  for (const retention of [undefined, false, { maxRows: 12 }]) {
    const configEnv = { ...env, CONFIG: JSON.stringify({ dailyCheckins: 1, retention: { maxAgeDays: 7 }, databases: [{ ...database, ...(retention === undefined ? {} : { retention }) }] }) };
    const before = calls.length;
    await handleRequest(new Request('https://test/api/status'), configEnv, async () => memory.driver);
    assert.equal(calls.length, before);
    await runScheduled(configEnv, time, async () => memory.driver);
  }
  assert.deepEqual(calls, [{ mode: 'maxAgeDays', value: 7 }, { mode: 'maxRows', value: 12 }]);
  assert.equal(memory.counts().inserts, 1);
});

test('failed cleanup preserves the successful check-in, retries cleanup without reinserting, and closes the driver', async () => {
  const memory = memoryDriver();
  let attempts = 0;
  memory.driver.prune = async () => { if (++attempts === 1) throw new Error('private upstream detail'); };
  const configEnv = { ...env, CONFIG: JSON.stringify({ retention: { maxRows: 120 }, databases: [database] }) };
  const time = (await dailyPlan(database.id, Date.UTC(2026, 9, 14), { min: 1, max: 3 }))[0]!;
  await runScheduled(configEnv, time, async () => memory.driver);
  await runScheduled(configEnv, time + INTERVAL, async () => memory.driver);
  assert.equal(attempts, 2);
  assert.deepEqual(memory.counts(), { inserts: 1, closes: 2 });
  const broken = { ...memory.driver, insert: async () => { throw new Error('write failed'); } };
  const result = await writeOne(database, env, await requestId('different'), async () => broken, { maxRows: 12 });
  assert.equal(result.ok, false);
  assert.equal(attempts, 2);
});

test('Supabase retention sends only the selected rule and rejects errors without exposing credentials', async () => {
  const bodies: unknown[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    assert.equal(url, 'https://example.com/rest/v1/rpc/prune_keepalive_logs');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).get('apikey'), database.key);
    assert.equal(new Headers(init.headers).get('Content-Profile'), 'keepalive_2026');
    bodies.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  });
  try {
    const driver = new Supabase({ ...database, schema: 'keepalive_2026' });
    await driver.prune(retentionRule({ maxRows: 12 })!);
    await driver.prune(retentionRule({ maxAgeDays: 30 })!);
    assert.deepEqual(bodies, [{ max_age_days: null, max_rows: 12 }, { max_age_days: 30, max_rows: null }]);
    fetchMock.mock.mockImplementation(async () => new Response('private', { status: 403 }));
    await assert.rejects(driver.prune({ mode: 'maxRows', value: 12 }), /retention HTTP 403/);
  } finally { fetchMock.mock.restore(); }
});


test('omitted retention defaults to 128 rows and explicit false disables scheduled cleanup', async () => {
  const rules: unknown[] = [];
  const memory = memoryDriver();
  memory.driver.prune = async rule => { rules.push(rule); };
  const time = (await dailyPlan(database.id, Date.UTC(2026, 9, 14), { min: 1, max: 1 }))[0]!;
  for (const retention of [undefined, false]) {
    const configEnv = { ...env, CONFIG: JSON.stringify({ dailyCheckins: 1, databases: [database], ...(retention === undefined ? {} : { retention }) }) };
    await runScheduled(configEnv, time, async () => memory.driver);
  }
  assert.deepEqual(rules, [{ mode: 'maxRows', value: 128 }]);
  assert.equal(memory.counts().inserts, 1);
});

test('status serves settled TTL snapshots, skips caching degraded results, clamps around check-ins, and supports HEAD', async () => {
  let now = Date.UTC(2026, 9, 14, 12, 0, 0);
  const clock = mock.method(Date, 'now', () => now);
  const memory = memoryDriver();
  let driverCalls = 0;
  let scheduleCalls = 0;
  let shouldFail = false;
  let nextIso = '2026-10-14T13:00:00.000Z';
  const factory: DriverFactory = async () => {
    driverCalls++;
    if (shouldFail) throw new Error('transient db failure');
    return memory.driver;
  };
  const readSchedule = async () => {
    scheduleCalls++;
    return {
      nextTimes: { one: nextIso },
      issues: { one: { at: '2026-10-14T11:55:00.000Z', retention_error: 'Supabase retention HTTP 403.' } },
    };
  };
  try {
    const first = await workerRequest(new Request('https://test/api/status'), env, factory, readSchedule);
    assert.equal(driverCalls, 1);
    assert.equal(scheduleCalls, 1);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('Cache-Control'), 'public, max-age=15');
    assert.equal(first.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(first.headers.get('Strict-Transport-Security'), 'max-age=31536000');
    const body1 = await first.text();
    const parsed1 = JSON.parse(body1) as { instances: { schedule_issue?: { retention_error?: string } }[] };
    assert.equal(parsed1.instances[0]?.schedule_issue?.retention_error, 'Supabase retention HTTP 403.');

    // Subsequent requests within TTL hit the in-isolate settled string cache.
    now += STATUS_CACHE_TTL_MS - 1;
    const cachedGet = await workerRequest(new Request('https://test/api/status'), env, factory, readSchedule);
    const cachedHead = await workerRequest(new Request('https://test/api/status', { method: 'HEAD' }), env, factory, readSchedule);
    assert.equal(driverCalls, 1);
    assert.equal(scheduleCalls, 1);
    assert.equal(await cachedGet.text(), body1);
    assert.equal(await cachedHead.text(), '');
    assert.equal(cachedHead.headers.get('Cache-Control'), 'public, max-age=1');

    // Expired cache with an imminent check-in clamps cache TTL to just past next_time.
    now += 1;
    nextIso = new Date(now + 4_000).toISOString();
    const imminent = await workerRequest(new Request('https://test/api/status'), env, factory, readSchedule);
    assert.equal(imminent.status, 200);
    assert.equal(imminent.headers.get('Cache-Control'), 'public, max-age=6');
    assert.equal(driverCalls, 2);

    // Past the clamped expiry, a fresh load runs immediately.
    now += 6_001;
    shouldFail = true;
    const degraded = await workerRequest(new Request('https://test/api/status'), env, factory, readSchedule);
    assert.equal(degraded.status, 200);
    assert.equal(degraded.headers.get('Cache-Control'), 'no-store');
    assert.equal(driverCalls, 3);

    // Degraded responses are not cached, so recovery is visible immediately.
    shouldFail = false;
    nextIso = '2026-10-14T13:00:00.000Z';
    const recovered = await workerRequest(new Request('https://test/api/status'), env, factory, readSchedule);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers.get('Cache-Control'), 'public, max-age=15');
    assert.equal(driverCalls, 4);
  } finally { clock.mock.restore(); }
});

test('Supabase GET omits write headers, validates fallback schemas and URL-encodes IDs; drivers validate retention locally', async () => {
  const seenUrls: string[] = [];
  const profiles: (string | null)[] = [];
  const getPrefers: (string | null)[] = [];
  const getContentTypes: (string | null)[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    seenUrls.push(String(url));
    const headers = new Headers(init.headers);
    profiles.push(headers.get('Accept-Profile'));
    if (init.method === 'GET') {
      getPrefers.push(headers.get('Prefer'));
      getContentTypes.push(headers.get('Content-Type'));
    }
    return new Response('[]');
  });
  try {
    await (await openDriver(database, { SUPABASE_SCHEMA: '' })).latest();
    await (await openDriver(database, { SUPABASE_SCHEMA: 'bad\nschema' })).latest();
    await (await openDriver(database, { SUPABASE_SCHEMA: '2026_invalid' })).latest();
    await new Supabase({ ...database, schema: '' }).latest();
    assert.deepEqual(profiles, ['public', 'public', 'public', 'public']);
    assert.deepEqual(getPrefers, [null, null, null, null]);
    assert.deepEqual(getContentTypes, [null, null, null, null]);

    await new Supabase(database).find('a&b=c/d');
    assert.ok(seenUrls.at(-1)!.includes('request_id=eq.a%26b%3Dc%2Fd&limit=1'));

    const callsBeforeValidation = seenUrls.length;
    await assert.rejects(new Supabase(database).prune({ mode: 'maxRows', value: 1 }), SafeError);
    const oracle = new Oracle({ id: 'adb', name: 'ADB', region: '', type: 'oracle', url: 'https://example.com/ords/schema', user: 'schema', password: 'secret' });
    await assert.rejects(oracle.find("' OR 1=1 --"), SafeError);
    await assert.rejects(oracle.insert("' OR 1=1 --"), SafeError);
    await assert.rejects(oracle.prune({ mode: 'maxRows', value: 1 }), SafeError);
    await assert.rejects(oracle.prune({ mode: 'maxAgeDays', value: Number.NaN }), SafeError);
    assert.equal(seenUrls.length, callsBeforeValidation);

    let mysqlQueries = 0;
    const mysql = new MySQL({ end: async () => {}, destroy: () => {}, query: async () => { mysqlQueries++; return [[], []]; } } as unknown as Pick<Connection, 'query' | 'end' | 'destroy'>);
    await assert.rejects(mysql.prune({ mode: 'maxRows', value: 1 }), SafeError);
    assert.equal(mysqlQueries, 0);
  } finally { fetchMock.mock.restore(); }
});

test('dashboard static assets enforce strict CSP, fetch timeout and leak-free in-place updates', async () => {
  const [headers, html, css, js] = await Promise.all([
    readFile(new NodeURL('../public/_headers', import.meta.url), 'utf8'),
    readFile(new NodeURL('../public/index.html', import.meta.url), 'utf8'),
    readFile(new NodeURL('../public/style.css', import.meta.url), 'utf8'),
    readFile(new NodeURL('../public/app.js', import.meta.url), 'utf8'),
  ]);
  for (const required of [
    'Strict-Transport-Security: max-age=31536000',
    'Cross-Origin-Opener-Policy: same-origin',
    'Cross-Origin-Resource-Policy: same-origin',
    'X-Content-Type-Options: nosniff',
    'X-Frame-Options: DENY',
    'Referrer-Policy: no-referrer',
    'Permissions-Policy: camera=(), microphone=(), geolocation=()',
    "Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Cache-Control: public, max-age=0, must-revalidate',
  ]) {
    assert.ok(headers.includes(required), `Missing header rule: ${required}`);
  }
  assert.ok(!headers.includes('unsafe-inline'));
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\sstyle=/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/style\.css">/);
  assert.match(html, /<script\s+src="\/app\.js"\s+defer><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc="\/app\.js")[^>]*>/i);
  assert.doesNotMatch(js, /\sstyle=/i);
  assert.doesNotMatch(js, /\.style\./);
  assert.doesNotMatch(js, /\.innerHTML\s*=/);
  assert.ok(js.includes("String(inst.type ?? '').toUpperCase()"));
  assert.ok(js.includes('if (loading) return;'));
  assert.ok(js.includes('new AbortController()'));
  assert.ok(js.includes('visibilitychange'));
  assert.ok(js.includes('pagehide'));
  assert.ok(!html.includes('refreshBtn'));
  assert.ok(!js.includes('refreshBtn'));
  assert.ok(js.includes('themeBtn'));
  assert.ok(css.includes('.history-empty'));
  assert.ok(css.includes('.card.card-updated'));
  assert.ok(css.includes('grid-template-columns: repeat(3, minmax(0, 1fr))'));
});
