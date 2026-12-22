import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Wait } from "testcontainers";

/**
 * Starts an empty TimescaleDB for a test file.
 *
 * Testcontainers would check its health every 250 ms for as long as it runs, which takes over half
 * a CPU for each database, idle or not, and starves the tests beside it. So wait for the server's
 * own message instead, and leave the health check (which Testcontainers adds if there is none) idle.
 */
export function startTestDatabase(): Promise<StartedPostgreSqlContainer> {
  return new PostgreSqlContainer("timescale/timescaledb:latest-pg17")
    .withHealthCheck({ test: ["CMD", "true"], interval: 24 * 3_600_000 })
    .withWaitStrategy(
      Wait.forAll([
        // The first time is the temporary server that sets the database up.
        Wait.forLogMessage(/database system is ready to accept connections/, 2),
        Wait.forListeningPorts(),
      ]),
    )
    .start();
}
