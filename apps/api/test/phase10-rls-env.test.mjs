// Phase 10 W1: production RLS defaults + startup DB-role decision +
// controller-split inventory guard. Pure unit tests (no database, no HTTP):
// env validation, the strict-context decision, evaluateDatabaseRole, and
// the 212-route domain-controller split.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const { validateEnv, loadConfig, rlsRequireContext } = await import('../dist/env.js');
const { evaluateDatabaseRole, runWithRequestContext, runWithSystemContext, enterTenantContext, getTenantContext } =
  await import('../dist/prisma-store.js');

const PROD_BASE = {
  NODE_ENV: 'production',
  JWT_SECRET: 'kX9$mQ2!vR7#zL4&pW8@nB5*sT3^yH6%',
  DATABASE_URL: 'postgresql://devpilot_app:placeholder@db.internal:5432/devpilot',
  AI_ENCRYPTION_KEY: 'a'.repeat(63) + 'b',
  CORS_ORIGINS: 'https://app.example.com',
};

test('production defaults to strict RLS context without the env flag', () => {
  assert.equal(rlsRequireContext({ NODE_ENV: 'production' }), true);
  assert.equal(rlsRequireContext({ NODE_ENV: 'production', RLS_REQUIRE_CONTEXT: '1' }), true);
  assert.deepEqual(validateEnv(PROD_BASE), []);
  assert.equal(loadConfig(PROD_BASE).rlsRequireContext, true);
});

test('production refuses RLS_REQUIRE_CONTEXT=0 (no silent opt-out)', () => {
  const errors = validateEnv({ ...PROD_BASE, RLS_REQUIRE_CONTEXT: '0' });
  assert.ok(errors.some((e) => e.includes('RLS_REQUIRE_CONTEXT')), JSON.stringify(errors));
});

test('non-production: strict only when explicitly enabled', () => {
  assert.equal(rlsRequireContext({}), false);
  assert.equal(rlsRequireContext({ NODE_ENV: 'development' }), false);
  assert.equal(rlsRequireContext({ NODE_ENV: 'test', RLS_REQUIRE_CONTEXT: '1' }), true);
  assert.equal(rlsRequireContext({ NODE_ENV: 'development', RLS_REQUIRE_CONTEXT: '0' }), false);
  assert.deepEqual(validateEnv({ NODE_ENV: 'development', RLS_REQUIRE_CONTEXT: '0' }), []);
});

test('invalid RLS_REQUIRE_CONTEXT value is a validation error everywhere', () => {
  for (const env of [{}, { NODE_ENV: 'production', ...PROD_BASE }]) {
    const errors = validateEnv({ ...env, RLS_REQUIRE_CONTEXT: 'yes' });
    assert.ok(errors.some((e) => e.includes('RLS_REQUIRE_CONTEXT')), JSON.stringify(errors));
  }
});

test('evaluateDatabaseRole: devpilot_app-like role is safe', () => {
  const check = evaluateDatabaseRole({
    role: 'devpilot_app', isSuperuser: false, bypassRls: false, ownedTables: 0,
  });
  assert.equal(check.safe, true);
  assert.deepEqual(check.reasons, []);
});

test('evaluateDatabaseRole: owner / BYPASSRLS / superuser are unsafe', () => {
  const owner = evaluateDatabaseRole({
    role: 'devpilot', isSuperuser: false, bypassRls: false, ownedTables: 78,
  });
  assert.equal(owner.safe, false);
  assert.ok(owner.reasons.some((r) => r.includes('owns 78')));

  const bypass = evaluateDatabaseRole({
    role: 'svc', isSuperuser: false, bypassRls: true, ownedTables: 0,
  });
  assert.equal(bypass.safe, false);
  assert.ok(bypass.reasons.some((r) => r.includes('BYPASSRLS')));

  const superuser = evaluateDatabaseRole({
    role: 'postgres', isSuperuser: true, bypassRls: true, ownedTables: 78,
  });
  assert.equal(superuser.safe, false);
  assert.equal(superuser.reasons.length, 3);
});

// Phase 10 wave 2 added routes/controllers (passkeys, files, admin,
// GitHub installations, AI stream): 13 controllers / 238 routes at the
// W7 wiring checkpoint. Recount when merging parallel wave-2 work.
test('controller split inventory: 13 domain controllers, 238 routes, no monolith', () => {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  assert.equal(existsSync(join(srcDir, 'devpilot.controller.ts')), false,
    'the 212-route monolith controller must stay split');
  const files = readdirSync(join(srcDir, 'controllers'))
    .filter((f) => f.endsWith('.controller.ts'));
  assert.equal(files.length, 13, files.join(','));
  let routes = 0;
  const seen = new Set();
  for (const file of files) {
    const text = readFileSync(join(srcDir, 'controllers', file), 'utf8');
    for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete)\('([^']+)'\)/g)) {
      routes += 1;
      const key = `${m[1]} ${m[2]}`;
      assert.ok(!seen.has(key), `duplicate route ${key}`);
      seen.add(key);
    }
  }
  assert.equal(routes, 238);
});

test('request context: gate binding propagates to the caller (enterWith pitfall)', async () => {
  // Regression: Phase 9 enterWith() inside the awaited gate did not reach
  // post-gate caller code, so by-id reads ran unbound on Postgres.
  await runWithRequestContext(async () => {
    assert.deepEqual(getTenantContext(), {});
    async function byIdDiscovery() {
      return runWithSystemContext(async () => ({ workspaceId: 'ws-a' }));
    }
    async function gate() {
      await runWithSystemContext(async () => undefined); // membership lookup scope
      enterTenantContext({ workspaceId: 'ws-a', userId: 'user-a' });
    }
    async function serviceMethod() {
      const entity = await byIdDiscovery();
      await gate();
      // This is the post-gate caller continuation that used to lose the binding.
      assert.deepEqual(getTenantContext(), { workspaceId: 'ws-a', userId: 'user-a' });
      return entity;
    }
    await serviceMethod();
    assert.deepEqual(getTenantContext(), { workspaceId: 'ws-a', userId: 'user-a' });
    // Nested system scope overrides, then restores the request binding.
    await runWithSystemContext(async () => {
      assert.deepEqual(getTenantContext(), { bypass: true });
    });
    assert.deepEqual(getTenantContext(), { workspaceId: 'ws-a', userId: 'user-a' });
  });
});
