function loadEnvFile(filePath = ".env") {
  try {
    process.loadEnvFile(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
}

loadEnvFile();

const config = {
  migrationsTable: "pgmigrations",
  dir: "migrations",
  checkOrder: true,
  verbose: true,
  migrationFileLanguage: "ts",
  databaseUrl: {
    host: process.env.PGHOST,
    port: process.env.PGPORT ? Number(process.env.PGPORT) : undefined,
    database: process.env.PGDATABASE,
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD ?? ""
  }
};

export default config;
