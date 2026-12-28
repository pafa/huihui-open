import { DatabaseSync } from "node:sqlite";

// Use real SQLite constraints, triggers, blobs and savepoints when testing DO logic under Node.
export function makeSqlStorage() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  let depth = 0, alarm = null;
  return {
    sql: {
      exec(query, ...bindings) {
        const statement = db.prepare(query);
        const rows = statement.all(...bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value));
        for (const row of rows) {
          for (const key of Object.keys(row)) {
            if (row[key] instanceof Uint8Array) row[key] = row[key].slice().buffer;
          }
        }
        const cursor = rows.values();
        cursor.toArray = () => [...cursor];
        cursor.one = () => {
          const entries = [...cursor];
          if (entries.length !== 1) throw new Error("Expected one row");
          return entries[0];
        };
        return cursor;
      },
    },
    transactionSync(fn) {
      const name = "test_transaction_" + (++depth);
      db.exec("SAVEPOINT " + name);
      try { const result = fn(); db.exec("RELEASE " + name); return result; }
      catch (error) { db.exec("ROLLBACK TO " + name); db.exec("RELEASE " + name); throw error; }
      finally { depth--; }
    },
    async getAlarm() { return alarm; },
    async setAlarm(at) { alarm = Number(at); },
    async deleteAlarm() { alarm = null; },
    close() { db.close(); },
  };
}
