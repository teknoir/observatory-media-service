const express = require("express");
const { engine } = require('express-handlebars');
const cors = require('cors');

function getAllowedCorsOrigins() {
  const raw = process.env.CORS_ALLOWED_ORIGINS || '';
  return raw
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0 && o !== '*');
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.engine('handlebars', engine());
  app.set('view engine', 'handlebars');
  app.set('views', './views');

  const baseUrl = process.env.BASE_URL || "/api";
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  // Add middleware to parse JSON request bodies
  app.use(express.json());

  const allowedOrigins = getAllowedCorsOrigins();
  if (allowedOrigins.length > 0) {
    app.use(cors({ origin: allowedOrigins, credentials: false }));
  }

  app.use(baseUrl, require('./api'));
  return app;
}

const app = createApp();

if (require.main === module) {
  const server = app.listen(8000, function () {
    console.log("Listening on port 8000!");
  });

  // Handle interrupt signals (e.g., Ctrl+C)
  process.on('SIGINT', () => {
    console.log("\nGracefully shutting down...");
    server.close(() => {
      console.log("Server closed.");
      process.exit(0);
    });
  });
}

module.exports = { app, createApp, getAllowedCorsOrigins };
