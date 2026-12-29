import { createApiServer } from './app';
import { loadApiConfig } from './config';

const config = loadApiConfig();
const { server } = createApiServer({ config });

server.listen(config.port, config.host, () => {
  console.log(
    `[nestway-api] listening on http://${config.host}:${config.port} (env=${config.nodeEnv}, maxTurns=${config.onboardingMaxTurns})`
  );
});

const shutdown = () => {
  server.close(() => process.exit(0));
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
