import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import pg from 'pg';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_PORT = Number(process.env.PG_PORT ?? 5432);
const DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;

const jwtSecret = process.env.JWT_SECRET ?? crypto.randomBytes(36).toString('base64url');
const internalToken =
  process.env.INTERNAL_SERVICE_TOKEN ?? crypto.randomBytes(36).toString('base64url');
const webhookApiKey =
  process.env.WEBHOOK_ENGINE_API_KEY ?? `wk_local_${crypto.randomBytes(18).toString('hex')}`;

const sharedEnv = {
  ...process.env,
  NODE_ENV: 'development',
  DATABASE_URL,
  JWT_SECRET: jwtSecret,
  JWT_ISSUER: 'stocksafe-auth',
  JWT_AUDIENCE: 'stocksafe-api',
  JWT_EXPIRES_IN: '15m',
  BCRYPT_ROUNDS: '10',
  INTERNAL_SERVICE_TOKEN: internalToken,
  INVENTORY_SERVICE_URL: 'http://127.0.0.1:3003',
  ORDER_SERVICE_URL: 'http://127.0.0.1:3002',
  AUTH_SERVICE_URL: 'http://127.0.0.1:3001',
  PAYMENT_SERVICE_URL: 'http://127.0.0.1:3004',
  WEBHOOK_ENGINE_URL: 'http://127.0.0.1:4001',
  WEBHOOK_ENGINE_API_KEY: webhookApiKey,
  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID ?? 'rzp_test_local_demo',
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET ?? 'local_demo_not_a_real_secret',
  RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET ?? 'local_demo_webhook_secret',
  GATEWAY_PORT: '3000',
  AUTH_PORT: '3001',
  ORDER_PORT: '3002',
  INVENTORY_PORT: '3003',
  PAYMENT_PORT: '3004',
};

const children = [];

function spawnService(name, cmd, args, extraEnv = {}, cwd = rootDir) {
  const proc = spawn(cmd, args, {
    cwd,
    env: { ...sharedEnv, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (chunk) => {
    process.stdout.write(`[${name}] ${chunk}`);
  });
  proc.stderr.on('data', (chunk) => {
    process.stderr.write(`[${name}] ${chunk}`);
  });
  proc.on('exit', (code, signal) => {
    console.log(`[${name}] exited (code=${code}, signal=${signal})`);
  });
  children.push(proc);
  return proc;
}

async function runCommand(cmd, args, env = sharedEnv) {
  await new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd: rootDir, env, stdio: 'inherit', shell: true });
    proc.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

async function waitForHealth(name, url) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        console.log(`[health] ${name} OK -> ${url}`);
        return;
      }
    } catch {
      // Wait and retry.
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`${name} did not become healthy at ${url}`);
}

async function seedDemoData() {
  const regCustomer = await fetch('http://127.0.0.1:3000/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'customer@stocksafe.local', password: 'Customer!2026' }),
  });
  if (!regCustomer.ok && regCustomer.status !== 409) {
    throw new Error(`Failed to seed customer: ${regCustomer.status}`);
  }

  const regAdmin = await fetch('http://127.0.0.1:3000/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@stocksafe.local', password: 'Admin!2026' }),
  });
  if (!regAdmin.ok && regAdmin.status !== 409) {
    throw new Error(`Failed to seed admin: ${regAdmin.status}`);
  }

  // Promote demo admin directly in DB (public signup can NEVER create admin).
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await pool.query("UPDATE auth.users SET role = 'admin' WHERE email = 'admin@stocksafe.local'");
  } finally {
    await pool.end();
  }

  const adminLogin = await fetch('http://127.0.0.1:3000/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@stocksafe.local', password: 'Admin!2026' }),
  });
  const { accessToken: adminToken } = await adminLogin.json();

  const drops = [
    {
      sku: 'LIMITED-SHOE-01',
      name: 'Midnight Runner Drop',
      description: 'Numbered release — only 100 pairs made.',
      priceMinor: 499900,
      currency: 'INR',
      initialStock: 100,
    },
    {
      sku: 'LIMITED-HOODIE-02',
      name: 'Heavyweight Studio Hoodie',
      description: '480gsm organic cotton fleece.',
      priceMinor: 249900,
      currency: 'INR',
      initialStock: 15,
    },
    {
      sku: 'LIMITED-CAP-03',
      name: 'Archive Wool Cap',
      description: 'Sold-out collector edition.',
      priceMinor: 99900,
      currency: 'INR',
      initialStock: 0,
    },
  ];

  for (const drop of drops) {
    const res = await fetch('http://127.0.0.1:3000/api/inventory/products', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(drop),
    });
    if (!res.ok && res.status !== 409) {
      throw new Error(`Failed to seed product ${drop.sku}: ${res.status} ${await res.text()}`);
    }
  }
}

async function main() {
  console.log('[local-pg] Starting in-memory PGlite PostgreSQL server (dev/demo only)...');
  const db = new PGlite();
  await db.waitReady;

  const schemaSql = fs.readFileSync(
    path.join(rootDir, 'infra', 'postgres', 'init', '01-schemas.sql'),
    'utf8',
  );
  await db.exec(schemaSql);

  const pgServer = new PGLiteSocketServer({
    db,
    port: PG_PORT,
    host: '127.0.0.1',
    maxConnections: 64,
  });
  await pgServer.start();
  console.log(`[local-pg] Listening on 127.0.0.1:${PG_PORT}`);

  console.log('[migrate] Running auth, inventory, order, and payment migrations...');
  await runCommand('npm', ['run', 'migrate']);

  if (process.argv.includes('--migrate-only')) {
    console.log('[local-pg] Migrations complete (--migrate-only). Keeping PG server alive...');
    const shutdownOnly = async () => {
      await pgServer.stop();
      await db.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdownOnly());
    process.on('SIGTERM', () => void shutdownOnly());
    return;
  }

  const webhookPath = path.resolve(rootDir, '..', 'webhook-delivery-engine', 'src', 'server.js');
  if (fs.existsSync(webhookPath)) {
    spawnService(
      'webhook-engine',
      'node',
      [webhookPath],
      {
        PORT: '4001',
        API_KEY: webhookApiKey,
        ALLOW_PRIVATE_ENDPOINTS: 'true',
        DB_PATH: ':memory:',
      },
      path.dirname(path.dirname(webhookPath)),
    );
  }

  spawnService('auth', 'node', ['services/auth/dist/server.js']);
  spawnService('inventory', 'node', ['services/inventory/dist/server.js']);
  spawnService('order', 'node', ['services/order/dist/server.js']);
  spawnService('payment', 'node', ['services/payment/dist/server.js']);
  spawnService('gateway', 'node', ['services/gateway/dist/server.js']);

  await waitForHealth('auth', 'http://127.0.0.1:3001/health');
  await waitForHealth('inventory', 'http://127.0.0.1:3003/health');
  await waitForHealth('order', 'http://127.0.0.1:3002/health');
  await waitForHealth('payment', 'http://127.0.0.1:3004/health');
  await waitForHealth('gateway', 'http://127.0.0.1:3000/health');
  if (fs.existsSync(webhookPath)) {
    await waitForHealth('webhook-engine', 'http://127.0.0.1:4001/health');
  }

  console.log('[seed] Seeding demo customer, admin, and 3 limited-stock drops...');
  await seedDemoData();

  spawnService(
    'web',
    'node',
    ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5173'],
    {},
    path.join(rootDir, 'web'),
  );
  await waitForHealth('web', 'http://127.0.0.1:5173');

  console.log('\n============================================================');
  console.log('StockSafe Local Stack is LIVE (in-memory PGlite dev DB):');
  console.log('  Storefront UI : http://127.0.0.1:5173');
  console.log('  Admin UI      : http://127.0.0.1:5173/admin');
  console.log('  API Gateway   : http://127.0.0.1:3000/health');
  console.log('  Demo Customer : customer@stocksafe.local / Customer!2026');
  console.log('  Demo Admin    : admin@stocksafe.local / Admin!2026');
  console.log('============================================================\n');

  const shutdown = async () => {
    for (const child of children) {
      child.kill('SIGTERM');
    }
    await pgServer.stop();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[run-local] Failed:', err);
  for (const child of children) {
    child.kill('SIGTERM');
  }
  process.exit(1);
});
