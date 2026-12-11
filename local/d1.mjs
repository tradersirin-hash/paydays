// A small Cloudflare D1 stand-in over node:sqlite, for the local runner and the tests.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCHEMA = fileURLToPath(new URL("../schema.sql", import.meta.url));

export function openD1(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(readFileSync(SCHEMA, "utf8"));
  const plain = (row) => (row ? { ...row } : null);
  const statement = (sql, params = []) => {
    const st = db.prepare(sql);
    return {
      bind: (...p) => statement(sql, p.map((v) => (v === undefined ? null : v))),
      all: async () => ({ results: st.all(...params).map(plain) }),
      first: async () => plain(st.get(...params)),
      run: async () => ({ meta: { changes: st.run(...params).changes } }),
      _run: () => st.run(...params),
    };
  };
  return {
    raw: db,
    prepare: (sql) => statement(sql),
    async batch(list) {
      db.exec("BEGIN");
      try {
        for (const s of list) s._run();
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return list.map(() => ({ success: true }));
    },
  };
}
