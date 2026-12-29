import pg from 'pg';

export type SqlClient = Pick<pg.PoolClient, 'query'>;

export async function databaseClock(sql: SqlClient): Promise<Date> {
  const { rows } = await sql.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return rows[0]!.now;
}

export class PostgresDatabase {
  private readonly pool: pg.Pool;

  constructor(config: pg.PoolConfig) {
    this.pool = new pg.Pool({ connectionTimeoutMillis: 3000, query_timeout: 5000, ...config });
  }

  async migrate(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async transaction<T>(operation: (client: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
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

  close(): Promise<void> {
    return this.pool.end();
  }
}
