// TEST COPY — database settings come from environment variables.
// Copy backend/.env.example to backend/.env and fill in YOUR OWN values.
// Never point this at the production database.
module.exports = {
  HOST: process.env.DB_HOST || "127.0.0.1",
  USER: process.env.DB_USER || "salon_test",
  PASSWORD: process.env.DB_PASSWORD || "CHANGE_ME_IN_YOUR_.env_FILE",
  DB: process.env.DB_NAME || "app_salon_test",
  dialect: "mysql",
  pool: {
    max: 5,
    min: 0,
    acquire: 30000,
    idle: 10000
  }
};
