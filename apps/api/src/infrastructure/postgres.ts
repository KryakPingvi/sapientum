import pg from 'pg';

export type SqlClient = Pick<pg.PoolClient, 'query'>;

export async function databaseClock(sql: SqlClient): Promise<Date> {
  const { rows } = await sql.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return rows[0]!.now;
}

export class PostgresDatabase {
  private readonly pool: pg.Pool;
  private readonly admission: pg.Pool;

  constructor(config: pg.PoolConfig) {
    const options = { connectionTimeoutMillis: 3000, query_timeout: 5000, ...config };
    this.pool = new pg.Pool(options);
    // pg opens connections on demand. Keep short admissions independent of bulk writes.
    this.admission = new pg.Pool({ ...options, max: 2 });
  }

  async migrate(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async transaction<T>(operation: (client: SqlClient) => Promise<T>, lane: 'pool' | 'admission' = 'pool'): Promise<T> {
    const client = await this[lane].connect();
    let result: T;
    try {
      await client.query('BEGIN');
      result = await operation(client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return result;
  }

  read<T>(operation: (client: SqlClient) => Promise<T>): Promise<T> {
    return operation(this.pool);
  }

  async close(): Promise<void> {
    await Promise.all([this.pool.end(), this.admission.end()]);
  }
}
