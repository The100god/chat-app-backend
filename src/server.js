const app = require("./app");

// src/app.js already creates and starts the HTTP + Socket.IO server on PORT.
// Keeping this entrypoint thin avoids EADDRINUSE duplicate listen errors.
module.exports = app;
