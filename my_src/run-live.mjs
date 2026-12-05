// 真机驱动：用真实模型跑你的 Agent。
// 用法：  npm run live -- "your prompt"
// 需要 ANTHROPIC_API_KEY（可选 ANTHROPIC_BASE_URL / ANTHROPIC_MODEL_ID），
// 先读本地 .env，缺省再回落到仓库根 .env（若有）。
import { existsSync, readFileSync } from "fs";
import { join, dirname } from "path";
import { pathToFileURL, fileURLToPath } from "url";

const HERE = dirname(fileURLToPath(import.meta.url));
const envFile = existsSync(join(HERE, ".env")) ? join(HERE, ".env") : join(HERE, "..", ".env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf-8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const prompt = process.argv.slice(2).join(" ");
if (!prompt) { console.log('usage: npm run live -- "your prompt"'); process.exit(1); }

const mod = await import(pathToFileURL(join(HERE, "dist", "src", "core", "agent.js")).href);
await new mod.Agent().chat(prompt);
