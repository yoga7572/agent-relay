import { createClient } from "@libsql/client/node";
import type { InValue, ResultSet, Row } from "@libsql/client/node";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Executor = {
  execute(statement: { sql: string; args: InValue[] }): Promise<ResultSet>;
};

type PreparedStatement = {
  all(...args: InValue[]): Promise<Row[]>;
  get(...args: InValue[]): Promise<Row | undefined>;
  run(...args: InValue[]): Promise<ResultSet>;
};

type QueryableDatabase = {
  prepare(sql: string): PreparedStatement;
};

type Database = QueryableDatabase & {
  exec(sql: string): Promise<void>;
  transaction<T>(callback: (database: QueryableDatabase) => Promise<T>): () => Promise<T>;
};

export function connect(path: string): Database {
  const client = createClient({
    intMode: "number",
    url: databaseUrl(path),
  });
  const lock = createExclusiveLock();
  const executor = {
    execute(statement: { sql: string; args: InValue[] }) {
      return lock(() => client.execute(statement));
    },
  };
  const database = createQueryableDatabase(executor);
  const transactionDatabase = createQueryableDatabase(client);

  return {
    ...database,
    exec(sql) {
      return lock(() => client.executeMultiple(sql));
    },
    transaction(callback) {
      return () =>
        lock(async () => {
          await client.execute("BEGIN IMMEDIATE");
          try {
            const result = await callback(transactionDatabase);
            await client.execute("COMMIT");
            return result;
          } catch (error) {
            try {
              await client.execute("ROLLBACK");
            } catch (rollbackError) {
              client.close();
              throw new AggregateError(
                [error, rollbackError],
                "libSQL transaction and rollback both failed; the database connection was closed.",
              );
            }
            throw error;
          }
        });
    },
  };
}

function databaseUrl(path: string) {
  return path === ":memory:" ? path : pathToFileURL(resolve(path)).href;
}

function createExclusiveLock() {
  let tail = Promise.resolve();

  return async function withLock<T>(callback: () => Promise<T>) {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  };
}

function createQueryableDatabase(executor: Executor): QueryableDatabase {
  return {
    prepare(sql) {
      return {
        async all(...args) {
          return (await executor.execute({ sql, args })).rows;
        },
        async get(...args) {
          return (await executor.execute({ sql, args })).rows[0];
        },
        run(...args) {
          return executor.execute({ sql, args });
        },
      };
    },
  };
}
