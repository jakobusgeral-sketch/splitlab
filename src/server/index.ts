import { loadConfig } from './config';
import { buildApp, startScheduler } from './app';

async function main() {
  const config = loadConfig();
  const { app, ctx } = await buildApp(config);
  if (!config.adminToken) {
    app.log.warn('ADMIN_TOKEN is not set: the dashboard and admin API are open to anyone who can reach this server. Set it in production.');
  }
  const stop = startScheduler(ctx, app.log);
  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    stop();
    await app.close();
    ctx.db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  await app.listen({ port: config.port, host: config.host });
  app.log.info(`Splitlab running at http://localhost:${config.port}  (SDK client key: ${ctx.clientKey})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
