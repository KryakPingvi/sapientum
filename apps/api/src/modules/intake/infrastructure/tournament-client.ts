export class TournamentClient {
  readonly baseUrls: readonly string[];
  readonly budgetMs: number;

  constructor(
    baseUrls: readonly string[],
    private readonly serviceKey: string,
    private readonly timeoutMs = 1500,
  ) {
    if (serviceKey.length < 32) throw new Error('Service key must have at least 32 characters.');
    if (baseUrls.length === 0) throw new Error('At least one tournament address is required.');
    this.baseUrls = baseUrls.map((url) => new URL(url).href.replace(/\/+$/, ''));
    this.budgetMs = baseUrls.length * timeoutMs;
  }

  async request(url: string, method: 'GET' | 'POST', body?: unknown): Promise<{ status: number; body: unknown }> {
    const response = await fetch(url, {
      method,
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', 'X-Service-Key': this.serviceKey },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    return { status: response.status, body: parsed(text) };
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
