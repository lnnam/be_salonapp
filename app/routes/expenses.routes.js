// Expense / income / recurring-expense routes — LOCAL TEST COPY ONLY.
// Base: /api/expenses. ALL endpoints require a valid owner token (verifyToken).
// NOTE: /income and /recurring routes are registered BEFORE /:pkey routes,
// otherwise Express would match "income"/"recurring" as a pkey.

const { authJwt } = require("../middleware");
const controller = require("../controllers/expense.controller");
const verifyToken = authJwt.verifyToken;

module.exports = function (app) {

  // ---- Expenses ----
  app.get("/api/expenses", verifyToken, controller.listExpenses);
  app.post("/api/expenses", verifyToken, controller.createExpense);

  // ---- Income (before /:pkey) ----
  app.get("/api/expenses/income", verifyToken, controller.listIncome);
  app.post("/api/expenses/income", verifyToken, controller.createIncome);
  app.get("/api/expenses/income/:pkey", verifyToken, controller.getIncome);
  app.put("/api/expenses/income/:pkey", verifyToken, controller.updateIncome);
  app.delete("/api/expenses/income/:pkey", verifyToken, controller.deleteIncome);

  // ---- Recurring expenses (before /:pkey) ----
  app.get("/api/expenses/recurring", verifyToken, controller.listRecurring);
  app.post("/api/expenses/recurring", verifyToken, controller.createRecurring);
  app.put("/api/expenses/recurring/:pkey", verifyToken, controller.updateRecurring);
  app.delete("/api/expenses/recurring/:pkey", verifyToken, controller.deleteRecurring);
  app.post("/api/expenses/recurring/:pkey/record", verifyToken, controller.recordRecurring);

  // ---- Expense categories (before /:pkey) ----
  app.get("/api/expenses/categories", verifyToken, controller.listCategories);
  app.post("/api/expenses/categories", verifyToken, controller.createCategory);
  app.put("/api/expenses/categories/:id", verifyToken, controller.updateCategory);
  app.delete("/api/expenses/categories/:id", verifyToken, controller.deleteCategory);

  // ---- Single expense (after the fixed sub-paths above) ----
  app.get("/api/expenses/:pkey", verifyToken, controller.getExpense);
  app.put("/api/expenses/:pkey", verifyToken, controller.updateExpense);
  app.delete("/api/expenses/:pkey", verifyToken, controller.deleteExpense);
};
