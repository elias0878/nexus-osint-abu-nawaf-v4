import fs from "node:fs";
import EmbeddedPostgres from "embedded-postgres";

const databaseDir = process.env.PGDATA_DIR || "/home/user/pgdata-nexus";
const port = Number(process.env.PG_PORT || 54329);

const pg = new EmbeddedPostgres({
  databaseDir,
  user: "postgres",
  password: "password",
  port,
  persistent: true,
  autoRehydrateSymlinks: true,
});

if (!fs.existsSync(`${databaseDir}/PG_VERSION`)) {
  console.log("[pg:local] Initialising PostgreSQL cluster at", databaseDir);
  await pg.initialise();
} else if (fs.existsSync(`${databaseDir}/postmaster.pid`)) {
  // إزالة ملف PID اليتيم عند استئناف الحاوية بعد إيقاف غير نظيف
  try {
    const pidLine = fs.readFileSync(`${databaseDir}/postmaster.pid`, "utf8").split("\n")[0]?.trim();
    const oldPid = Number(pidLine);
    let alive = false;
    if (oldPid > 1) {
      try {
        process.kill(oldPid, 0);
        const cmdline = fs.readFileSync(`/proc/${oldPid}/cmdline`, "utf8");
        if (cmdline.includes("postgres")) alive = true;
      } catch {
        alive = false;
      }
    }
    if (!alive) {
      fs.unlinkSync(`${databaseDir}/postmaster.pid`);
      console.log("[pg:local] Removed stale postmaster.pid");
    }
  } catch {
    /* ignore */
  }
}

await pg.start();
try {
  await pg.createDatabase("nexus");
  console.log("[pg:local] Created database 'nexus'");
} catch {
  // already exists
}
console.log(`[pg:local] PostgreSQL ready at postgresql://postgres:password@127.0.0.1:${port}/nexus`);

process.on("SIGINT", async () => {
  await pg.stop().catch(() => {});
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await pg.stop().catch(() => {});
  process.exit(0);
});

setInterval(() => {}, 60_000);
