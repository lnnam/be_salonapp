// TEST COPY — database settings come from environment variables.
// Copy backend/.env.example to backend/.env and fill in YOUR OWN values.
// Never point this at the production database.
module.exports = {
  HOST: "83.136.248.80",
  USER: "lnnam",
  PASSWORD: "mysqladmin",
  DB: "app_salon2026",
  dialect: "mysql",
  pool: {
    max: 5,
    min: 0,
    acquire: 30000,
    idle: 10000
  }
};
