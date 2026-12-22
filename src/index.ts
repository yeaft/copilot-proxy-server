import { createProxyServer } from "./listener.js";

import { loadConfig, ensureDataDir } from "./config.js";
import { logger } from "./lib/logger.js";
import { initDatabase } from "./lib/db.js";
import { state } from "./lib/state.js";
import { setupGitHubToken } from "./auth/github-token.js";
import { setupCopilotToken } from "./auth/copilot-token.js";
import { setupDeepseekToken } from "./auth/deepseek-token.js";
import { cacheModels } from "./services/copilot-models.js";

async function main() {
  const config = loadConfig();

  // Configure logging
  if (config.verbose) {
    logger.setLevel("debug");
    logger.info("Verbose logging enabled");
  }

  // Configure state
  state.accountType = config.accountType;
  state.vsCodeVersion = config.vsCodeVersion;
  state.rateLimitSeconds = config.rateLimitSeconds;
  state.apiKey = config.apiKey;

  if (config.apiKey) {
    logger.info("API key authentication enabled");
  }

  if (config.accountType !== "individual") {
    logger.info(`Using ${config.accountType} Copilot account`);
  }

  // Ensure data directory exists
  await ensureDataDir(config.dataDir);

  // Explicit authentication commands do not start HTTP servers or modify usage databases.
  if (config.authOnly) {
    await setupGitHubToken({
      dataDir: config.dataDir,
      providedToken: config.githubToken,
      force: true,
    });
    logger.info("GitHub authentication completed. Token saved.");
    return;
  }

  // Initialize usage tracking database
  await initDatabase(config.dataDir);

  // Setup GitHub token
  await setupGitHubToken({
    dataDir: config.dataDir,
    providedToken: config.githubToken,
  });

  // Exchange for Copilot token
  await setupCopilotToken();

  // Setup DeepSeek API key (independent of Copilot, no device flow needed)
  await setupDeepseekToken({
    dataDir: config.dataDir,
    providedToken: config.deepseekApiKey,
  });

  // Cache available models
  await cacheModels();

  if (state.models) {
    logger.info(
      `Available models:\n${state.models.data.map((m) => `  - ${m.id}`).join("\n")}`
    );
  }

  const server = createProxyServer(process.env.TLS_CERT_FILE, process.env.TLS_KEY_FILE);
  server.listen(config.port);
  const secure = !!process.env.TLS_CERT_FILE;
  const base = `${secure ? "https" : "http"}://localhost:${config.port}`;
  logger.info(`CopilotProxyServer running on ${base}`);
  logger.info("Endpoints:");
  logger.info(`  Responses:  ${secure ? "wss" : "ws"}://localhost:${config.port}/v1/responses or POST ${base}/v1/responses`);
  logger.info(`  OpenAI:     POST ${base}/v1/chat/completions`);
  logger.info(`  Anthropic:  POST ${base}/v1/messages`);
  logger.info(`  Gemini:     POST ${base}/v1/models/{model}:generateContent`);
  logger.info(`  Gemini SSE: POST ${base}/v1/models/{model}:streamGenerateContent`);
  logger.info(`  Models:     GET  ${base}/v1/models`);
  logger.info(`  Health:     GET  ${base}/`);
  logger.info(`  Dashboard:  GET  ${base}/dashboard`);
}

main().catch((error) => {
  logger.error("Failed to start server:", error);
  process.exit(1);
});
