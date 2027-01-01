#!/usr/bin/env node
/**
 * Phase 10 (W2) — DevPilot AI setup CLI.
 *
 *   node scripts/setup.mjs --check [--json]     report integration status
 *   node scripts/setup.mjs --write-env [--force] [--env-path path]
 *                                               write .env from placeholders
 *   node scripts/setup.mjs --interactive        prompt before writing .env
 *
 * Statuses: Not Configured / Configured / Verified / Failed / Disabled.
 * "Verified" means a live probe succeeded (TCP connect, Redis PING, local
 * dir writable). It never claims credential validity beyond the probe.
 * Secret values are NEVER printed — only variable names and statuses.
 * .env is written only with the explicit --write-env flag (or interactive
 * confirmation), with placeholder values only, and never overwritten
 * without --force.
 */
import { createConnection } from 'node:net';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATUSES = ['Not Configured', 'Configured', 'Verified', 'Failed', 'Disabled'];

const PLACEHOLDER = /change-me|placeholder|your[-_]|example|xxxx|replace-me/i;

function present(env, name) {
  const v = env[name];
  return typeof v === 'string' && v.length > 0 && !PLACEHOLDER.test(v);
}

function tcpProbe(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok, detail) => { socket.destroy(); resolve({ ok, detail }); };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true, `TCP ${host}:${port} reachable`));
    socket.once('timeout', () => done(false, `TCP ${host}:${port} timed out`));
    socket.once('error', (e) => done(false, `TCP ${host}:${port} ${e.code ?? e.message}`));
  });
}

function redisPing(url, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { resolve({ ok: false, detail: 'REDIS_URL is not a valid URL' }); return; }
    const socket = createConnection({ host: u.hostname || '127.0.0.1', port: Number(u.port || 6379) });
    let buf = '';
    const done = (ok, detail) => { socket.destroy(); resolve({ ok, detail }); };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      const cmds = [];
      if (u.password) {
        const args = u.username
          ? ['AUTH', decodeURIComponent(u.username), decodeURIComponent(u.password)]
          : ['AUTH', decodeURIComponent(u.password)];
        cmds.push(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`);
      }
      cmds.push('*1\r\n$4\r\nPING\r\n');
      socket.write(cmds.join(''));
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.includes('+PONG')) done(true, 'Redis PING -> PONG');
      else if (buf.includes('-ERR') || buf.includes('-NOAUTH') || buf.includes('-WRONGPASS')) {
        done(false, 'Redis rejected AUTH/PING');
      }
    });
    socket.once('timeout', () => done(false, 'Redis probe timed out'));
    socket.once('error', (e) => done(false, `Redis probe ${e.code ?? e.message}`));
  });
}

/**
 * Evaluate every integration. Pure w.r.t. the passed env except for the
 * explicit network/filesystem probes. Returns rows without secret values.
 */
export async function runChecks(env = process.env, { probe = true } = {}) {
  const rows = [];
  const row = (name, status, detail, vars) => rows.push({ name, status, detail, vars });

  // Database
  if (!present(env, 'DATABASE_URL')) {
    row('Database (PostgreSQL)', 'Not Configured',
      'DATABASE_URL missing; API falls back to in-memory store (dev/test only)', ['DATABASE_URL']);
  } else if (!probe) {
    row('Database (PostgreSQL)', 'Configured', 'DATABASE_URL set (probe skipped)', ['DATABASE_URL']);
  } else {
    try {
      const u = new URL(env.DATABASE_URL);
      const r = await tcpProbe(u.hostname, Number(u.port || 5432));
      row('Database (PostgreSQL)', r.ok ? 'Verified' : 'Failed',
        r.ok ? `${r.detail} (reachability only; credentials not tested)` : r.detail,
        ['DATABASE_URL']);
    } catch {
      row('Database (PostgreSQL)', 'Failed', 'DATABASE_URL is not a valid URL', ['DATABASE_URL']);
    }
  }

  // Redis / queues
  if (!present(env, 'REDIS_URL')) {
    row('Redis (queues/locks/pub-sub)', 'Not Configured',
      'REDIS_URL missing; queues use in-memory adapter (dev/test only)', ['REDIS_URL']);
  } else if (!probe) {
    row('Redis (queues/locks/pub-sub)', 'Configured', 'REDIS_URL set (probe skipped)', ['REDIS_URL']);
  } else {
    const r = await redisPing(env.REDIS_URL);
    row('Redis (queues/locks/pub-sub)', r.ok ? 'Verified' : 'Failed', r.detail, ['REDIS_URL']);
  }

  // Storage
  const s3Vars = ['S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'];
  const s3Set = s3Vars.filter((v) => present(env, v));
  if (s3Set.length === s3Vars.length) {
    row('Object storage (S3/MinIO/R2)', 'Configured',
      `S3 vars set${env.S3_ENDPOINT ? ' with custom endpoint' : ''}; live bucket check runs via API health`,
      [...s3Vars, 'S3_ENDPOINT', 'S3_REGION']);
  } else if (s3Set.length > 0) {
    row('Object storage (S3/MinIO/R2)', 'Failed',
      `partially configured; missing: ${s3Vars.filter((v) => !present(env, v)).join(', ')}`,
      s3Vars);
  } else {
    const dir = env.STORAGE_LOCAL_DIR || join(process.cwd(), '.devpilot-storage');
    let writable = false;
    if (probe) {
      try {
        await mkdir(dir, { recursive: true });
        await access(dir, constants.W_OK);
        writable = true;
      } catch { writable = false; }
    }
    row('Object storage (S3/MinIO/R2)', 'Not Configured',
      `S3 vars missing; local FS fallback (development only)${probe ? (writable ? ' writable' : ' NOT writable') : ''}`,
      [...s3Vars, 'STORAGE_LOCAL_DIR']);
  }

  // Email
  const emailVars = ['SMTP_HOST', 'RESEND_API_KEY', 'SENDGRID_API_KEY'];
  const emailSet = emailVars.filter((v) => present(env, v));
  row('Email', emailSet.length ? 'Configured' : 'Not Configured',
    emailSet.length
      ? `provider vars set: ${emailSet.join(', ')} (send not tested by setup)`
      : 'no SMTP/provider vars; email jobs will fail explicitly until configured',
    emailVars);

  // AI
  const aiVars = ['AI_ENCRYPTION_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OLLAMA_BASE_URL'];
  const aiSet = aiVars.filter((v) => present(env, v));
  row('AI providers', aiSet.length ? 'Configured' : 'Not Configured',
    aiSet.length
      ? `vars set: ${aiSet.join(', ')} (per-workspace keys are stored encrypted in DB)`
      : 'no AI vars; AI endpoints return 503 ai_not_configured / labelled fallbacks',
    aiVars);

  // Stripe
  const stripeVars = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'];
  const stripeSet = stripeVars.filter((v) => present(env, v));
  row('Stripe billing',
    stripeSet.length === stripeVars.length ? 'Configured'
      : stripeSet.length ? 'Failed' : 'Not Configured',
    stripeSet.length === stripeVars.length
      ? 'secret + webhook secret set (live charge not tested by setup)'
      : stripeSet.length
        ? `partially configured; missing: ${stripeVars.filter((v) => !present(env, v)).join(', ')}`
        : 'Stripe vars missing; hosted checkout returns 503 until configured',
    stripeVars);

  // GitHub
  const ghVars = ['GITHUB_APP_ID', 'GITHUB_APP_WEBHOOK_SECRET', 'GITHUB_TOKEN'];
  const ghSet = ghVars.filter((v) => present(env, v));
  row('GitHub', ghSet.length ? 'Configured' : 'Not Configured',
    ghSet.length
      ? `vars set: ${ghSet.join(', ')}`
      : 'no GitHub App/token; public-repo import only',
    ghVars);

  // OAuth
  const oauthVars = ['OAUTH_REDIRECT_BASE', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET',
    'MICROSOFT_OAUTH_CLIENT_ID', 'MICROSOFT_OAUTH_CLIENT_SECRET'];
  const oauthSet = oauthVars.filter((v) => present(env, v));
  row('OAuth (Google/Microsoft)', oauthSet.length ? 'Configured' : 'Not Configured',
    oauthSet.length ? `vars set: ${oauthSet.join(', ')}` : 'no OAuth provider vars set',
    oauthVars);

  // Push
  const pushVars = ['EXPO_ACCESS_TOKEN', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'];
  const pushSet = pushVars.filter((v) => present(env, v));
  row('Push notifications', pushSet.length ? 'Configured' : 'Not Configured',
    pushSet.length ? `vars set: ${pushSet.join(', ')}` : 'no Expo/VAPID vars; push jobs unavailable',
    pushVars);

  // Sentry / OTel
  row('Sentry', present(env, 'SENTRY_DSN') ? 'Configured' : 'Disabled',
    present(env, 'SENTRY_DSN')
      ? 'SENTRY_DSN set (delivery not tested by setup)'
      : 'SENTRY_DSN missing; adapter disabled explicitly',
    ['SENTRY_DSN']);
  row('OpenTelemetry', present(env, 'OTEL_EXPORTER_OTLP_ENDPOINT') ? 'Configured' : 'Disabled',
    present(env, 'OTEL_EXPORTER_OTLP_ENDPOINT')
      ? 'OTLP endpoint set (delivery not tested by setup)'
      : 'OTEL_EXPORTER_OTLP_ENDPOINT missing; adapter disabled explicitly',
    ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_SERVICE_NAME']);

  // Malware scanner
  row('Malware scanner', present(env, 'MALWARE_SCANNER_URL') ? 'Configured' : 'Disabled',
    present(env, 'MALWARE_SCANNER_URL')
      ? 'scanner endpoint set'
      : 'no scanner; uploads report scan=unavailable (never fake clean)',
    ['MALWARE_SCANNER_URL']);

  return rows;
}

export const ENV_TEMPLATE = `# DevPilot AI environment — generated by scripts/setup.mjs
# Placeholder values only. Fill in real values locally; NEVER commit .env.
NODE_ENV=development
API_PORT=4000
DATABASE_URL=postgresql://devpilot:change-me@localhost:5432/devpilot
JWT_SECRET=change-me-to-a-long-random-secret
CORS_ORIGINS=http://localhost:3000
REDIS_URL=redis://localhost:6379
S3_ENDPOINT=http://localhost:9000
S3_REGION=us-east-1
S3_BUCKET=devpilot
S3_ACCESS_KEY=change-me
S3_SECRET_KEY=change-me
STORAGE_LOCAL_DIR=.devpilot-storage
SMTP_HOST=
RESEND_API_KEY=
SENDGRID_API_KEY=
AI_ENCRYPTION_KEY=change-me-64-hex-chars
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
GITHUB_APP_ID=
GITHUB_APP_WEBHOOK_SECRET=
GITHUB_TOKEN=
OAUTH_REDIRECT_BASE=http://localhost:4000
EXPO_ACCESS_TOKEN=
VAPID_PUBLIC_KEY=
VAPID_PRIVATE_KEY=
SENTRY_DSN=
OTEL_EXPORTER_OTLP_ENDPOINT=
OTEL_SERVICE_NAME=devpilot-api
MALWARE_SCANNER_URL=
METRICS_TOKEN=
`;

/** Write placeholder .env. Refuses to overwrite unless force=true. */
export async function writeEnvFile(path, { force = false } = {}) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, ENV_TEMPLATE, { flag: force ? 'w' : 'wx' });
  return path;
}

function printRows(rows) {
  const width = Math.max(...rows.map((r) => r.name.length));
  for (const r of rows) {
    console.log(`${r.name.padEnd(width)}  ${r.status.padEnd(15)}  ${r.detail}`);
  }
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  console.log(`\nSummary: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join('  ')}`);
}

async function main(argv) {
  const args = new Set(argv);
  const envFileIdx = argv.indexOf('--env-path');
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const envFile = envFileIdx >= 0 ? argv[envFileIdx + 1] : join(repoRoot, '.env');

  if (args.has('--help') || args.has('-h')) {
    console.log('Usage: node scripts/setup.mjs [--check] [--json] [--no-probe]\n' +
      '       node scripts/setup.mjs --write-env [--force] [--env-path path]\n' +
      '       node scripts/setup.mjs --interactive');
    return 0;
  }

  if (args.has('--interactive')) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(`Write placeholder .env to ${envFile}? [y/N] `);
      if (/^y(es)?$/i.test(answer.trim())) {
        try {
          await writeEnvFile(envFile, { force: args.has('--force') });
          console.log(`Wrote ${envFile} (placeholders only — fill in real values, never commit it).`);
        } catch (e) {
          if (e.code === 'EEXIST') console.log(`${envFile} already exists; re-run with --force to overwrite.`);
          else throw e;
        }
      } else {
        console.log('Skipped .env generation.');
      }
    } finally {
      rl.close();
    }
  }

  if (args.has('--write-env')) {
    try {
      await writeEnvFile(envFile, { force: args.has('--force') });
      console.log(`Wrote ${envFile} (placeholders only — fill in real values, never commit it).`);
    } catch (e) {
      if (e.code === 'EEXIST') {
        console.error(`${envFile} already exists; re-run with --force to overwrite.`);
        return 1;
      }
      throw e;
    }
  }

  // Default and --check: report status. Exit 1 only on Failed rows.
  const rows = await runChecks(process.env, { probe: !args.has('--no-probe') });
  if (args.has('--json')) console.log(JSON.stringify({ checks: rows }, null, 2));
  else printRows(rows);
  return rows.some((r) => r.status === 'Failed') ? 1 : 0;
}

const invokedDirectly = process.argv[1]
  && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; },
  );
}
