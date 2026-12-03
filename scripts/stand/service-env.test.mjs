import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { SERVICE_SECRETS, serviceEnv } from './service-env.mjs';

const secrets = {
  DEMO_SERVICE_KEY: 's'.repeat(64),
  DEMO_JWT_KEY_BASE64: 'j'.repeat(44),
  DEMO_SHEET_KEY_BASE64: 'k'.repeat(44),
  DEMO_INTAKE_SERVICE_KEY: 'i'.repeat(64),
};

const outside = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DEMO_')));

function secretsSeenBy(role) {
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      "process.stdout.write(Object.keys(process.env).filter((name) => name.startsWith('DEMO_')).sort().join(','))",
    ],
    { env: serviceEnv(role, { ...outside, ...secrets, DEMO_PORT: '3003' }, secrets), encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.split(',');
}

test('a stand process gets only its own keys, so intake never sees the identity or session signing keys', () => {
  assert.deepEqual(secretsSeenBy('intake'), ['DEMO_INTAKE_SERVICE_KEY', 'DEMO_PORT', 'DEMO_SHEET_KEY_BASE64']);
  assert.deepEqual(secretsSeenBy('auth'), ['DEMO_JWT_KEY_BASE64', 'DEMO_PORT', 'DEMO_SERVICE_KEY']);
  assert.deepEqual(secretsSeenBy('tournament'), [
    'DEMO_INTAKE_SERVICE_KEY',
    'DEMO_PORT',
    'DEMO_SERVICE_KEY',
    'DEMO_SHEET_KEY_BASE64',
  ]);
  assert.deepEqual(Object.keys(SERVICE_SECRETS).sort(), ['auth', 'intake', 'tournament']);
  assert.throws(() => serviceEnv('other', {}, secrets), /Unknown stand service/);
});
