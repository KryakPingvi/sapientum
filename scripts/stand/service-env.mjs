export const SERVICE_SECRETS = Object.freeze({
  auth: Object.freeze(['DEMO_SERVICE_KEY', 'DEMO_JWT_KEY_BASE64']),
  tournament: Object.freeze(['DEMO_SERVICE_KEY', 'DEMO_SHEET_KEY_BASE64', 'DEMO_INTAKE_SERVICE_KEY']),
  intake: Object.freeze(['DEMO_SHEET_KEY_BASE64', 'DEMO_INTAKE_SERVICE_KEY']),
});

const ALL_SECRETS = new Set(Object.values(SERVICE_SECRETS).flat());

export function serviceEnv(role, base, secrets) {
  if (!Object.hasOwn(SERVICE_SECRETS, role)) throw new Error(`Unknown stand service ${role}`);
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => !ALL_SECRETS.has(name)));
  for (const name of SERVICE_SECRETS[role]) if (secrets[name] !== undefined) env[name] = secrets[name];
  return env;
}
