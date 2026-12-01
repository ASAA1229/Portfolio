import pg from "pg";

const connectionString = process.env.PORTFOLIO_DATABASE_URL?.trim();
if (!connectionString) {
  console.log(JSON.stringify({ status: "ok", postgres: "not_configured" }));
  process.exit(0);
}

const client = new pg.Client({
  connectionString,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
});

try {
  await client.connect();
  await client.query("SELECT 1");
  console.log(JSON.stringify({ status: "ok", postgres: "ok" }));
} catch (error) {
  const code = error?.code;
  const detail =
    typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code)
      ? code
      : error instanceof Error
        ? error.name
        : "error";
  console.log(JSON.stringify({ status: "degraded", postgres: `down:${detail}` }));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
