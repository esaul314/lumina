/**
 * 🌌 Lumina — Ambient Screensaver & Smart Display Entry Point
 * -----------------------------------------------------------
 * Starts the modular server application when executed directly.
 */
// ponytail: this executable is inert when imported; the app exposes an explicit factory.
if (require.main === module) {
  const { startServer, stopServer, server } = require('./server/app.js').createApplication();
  const shutdown = (code = 0) => {
    void stopServer().then(
      () => process.exit(code),
      error => { console.error('Lumina shutdown failed:', error); process.exit(1); }
    );
  };
  process.once('SIGTERM', () => shutdown());
  process.once('SIGINT', () => shutdown());
  server.on('error', () => shutdown(1));
  try {
    startServer();
  } catch (error) {
    console.error('Lumina startup failed:', error);
    shutdown(1);
  }
}
