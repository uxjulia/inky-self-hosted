import { existsSync } from "node:fs";

// Keep local download overrides out of builds and deployed backend processes.
const envFile = new URL("../.env.development.local", import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);
