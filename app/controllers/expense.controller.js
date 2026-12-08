// Expense / income / recurring-expense API — LOCAL TEST COPY ONLY.
// Base: /api/expenses (all endpoints protected with verifyToken, see expenses.routes.js)
// Tables: tblexpense, tblincome, tblrecurring_expense (see expense-tables.sql),
// tblcategory (see expense-categories.sql; created on first categories request).
// No "nguoi chi" (who spent) field, by design.

const db = require("../models");

// Expense categories are stored in tblcategory (see ensureCategories below)
// and managed through GET/POST/PUT/DELETE /api/expenses/categories.
// These are the defaults seeded on first use; the live list in the table
// is the source of truth for validation.
const EXPENSE_CATEGORIES = ["Supplies", "Rent", "Utilities", "Staff wages", "Advertising", "Other"];
// Income categories have no manager UI (follow-up); values are English.
const INCOME_CATEGORIES = ["Services", "Retail", "Other"];
const MAX_RECEIPT_BYTES = 5 * 1024 * 1024; // 5 MB (decoded file size)

// One-off migration of stored Vietnamese category names to English,
// run inside ensureCategories(). Idempotent: after the first run there
// are no Vietnamese values left, so later runs change nothing.
// tblincome is migrated too (its values are English now); income has
// no category manager, so its list stays the 3 values above.
const CATEGORY_MIGRATION = {
  "Vật tư": "Supplies",
  "Thuê mặt bằng": "Rent",
  "Điện nước": "Utilities",
  "Lương nhân viên": "Staff wages",
  "Quảng cáo": "Advertising",
  "Dịch vụ": "Services",
  "Bán lẻ": "Retail",
  "Khác": "Other",
};

// ---------- helpers ----------

// Decoded byte size of a receipt data URL ("data:image/png;base64,...").
// The limit is on the real photo file size, not the base64 text (which is
// ~4/3 larger), so a 5 MB photo must pass. Plain base64 without a prefix
// is also accepted.
function receiptByteSize(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function isValidDateStr(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function isValidMonthStr(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}$/.test(s)) return false;
  const m = parseInt(s.slice(5, 7), 10);
  return m >= 1 && m <= 12;
}

function currentMonth() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

function parseAmount(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))) return Number(v);
  return NaN;
}

function validAmount(v) {
  const n = parseAmount(v);
  return Number.isFinite(n) && n > 0;
}

function monthOf(dateStr) {
  return dateStr.slice(0, 7);
}

function toNum(v) {
  if (v === null || v === undefined) return v;
  const n = Number(v);
  return isNaN(n) ? v : n;
}

// Row mappers: amounts as numbers, dates as 'YYYY-MM-DD' strings.
function mapExpense(r) {
  return {
    pkey: r.pkey,
    name: r.name,
    amount: toNum(r.amount),
    expense_date: r.expense_date,
    category: r.category,
    note: r.note,
    has_receipt: Number(r.has_receipt) ? 1 : 0,
  };
}

function mapExpenseFull(r) {
  return {
    pkey: r.pkey,
    name: r.name,
    amount: toNum(r.amount),
    expense_date: r.expense_date,
    category: r.category,
    note: r.note,
    receipt: r.receipt || null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function mapIncome(r) {
  return {
    pkey: r.pkey,
    name: r.name,
    amount: toNum(r.amount),
    income_date: r.income_date,
    category: r.category,
    note: r.note,
  };
}

function mapRecurring(r) {
  return {
    pkey: r.pkey,
    name: r.name,
    amount: toNum(r.amount),
    category: r.category,
    day_of_month: r.day_of_month,
    note: r.note,
    active: Number(r.active) ? 1 : 0,
    last_recorded: r.last_recorded,
  };
}

async function monthTotals(table, dateCol, month) {
  const year = month.slice(0, 4);
  const rows = await db.sequelize.query(
    `SELECT
       COALESCE(SUM(CASE WHEN DATE_FORMAT(${dateCol}, '%Y-%m') = :month THEN amount ELSE 0 END), 0) AS total_month,
       COALESCE(SUM(CASE WHEN DATE_FORMAT(${dateCol}, '%Y') = :year THEN amount ELSE 0 END), 0) AS total_year
     FROM ${table}`,
    { replacements: { month, year }, type: db.sequelize.QueryTypes.SELECT }
  );
  return { total_month: toNum(rows[0].total_month), total_year: toNum(rows[0].total_year) };
}

function sendError(res, status, message) {
  return res.status(status).send({ message });
}

function handleDbError(res, err) {
  console.error("Expense API error:", err);
  return sendError(res, 500, "Internal server error");
}

// ---------- expense categories (tblcategory) ----------
// Self-migrating: the first categories request creates the table, migrates
// stored Vietnamese names to English, and seeds the 6 defaults when the
// table is empty — so a Railway deploy needs no manual DB step.
// Returns the category rows ({id, name}) in id order.
async function ensureCategories() {
  await db.sequelize.query(
    `CREATE TABLE IF NOT EXISTS tblcategory (
       id INT NOT NULL AUTO_INCREMENT,
       name VARCHAR(100) NOT NULL,
       PRIMARY KEY (id),
       UNIQUE KEY uq_category_name (name)
     ) ENGINE=MyISAM DEFAULT CHARSET=utf8`,
    { type: db.sequelize.QueryTypes.RAW }
  );
  for (const [oldName, newName] of Object.entries(CATEGORY_MIGRATION)) {
    await db.sequelize.query(
      "UPDATE tblexpense SET category = :newName WHERE category = :oldName",
      { replacements: { oldName, newName }, type: db.sequelize.QueryTypes.UPDATE }
    );
    await db.sequelize.query(
      "UPDATE tblrecurring_expense SET category = :newName WHERE category = :oldName",
      { replacements: { oldName, newName }, type: db.sequelize.QueryTypes.UPDATE }
    );
    // Income migration only (no income category manager).
    if (["Services", "Retail", "Other"].includes(newName)) {
      await db.sequelize.query(
        "UPDATE tblincome SET category = :newName WHERE category = :oldName",
        { replacements: { oldName, newName }, type: db.sequelize.QueryTypes.UPDATE }
      );
    }
  }
  const countRows = await db.sequelize.query(
    "SELECT COUNT(*) AS n FROM tblcategory",
    { type: db.sequelize.QueryTypes.SELECT }
  );
  if (Number(countRows[0].n) === 0) {
    for (const name of EXPENSE_CATEGORIES) {
      await db.sequelize.query(
        "INSERT IGNORE INTO tblcategory (name) VALUES (:name)",
        { replacements: { name }, type: db.sequelize.QueryTypes.INSERT }
      );
    }
  }
  return db.sequelize.query(
    "SELECT id, name FROM tblcategory ORDER BY id ASC",
    { type: db.sequelize.QueryTypes.SELECT }
  );
}

async function getExpenseCategoryNames() {
  const rows = await ensureCategories();
  return rows.map((r) => r.name);
}

// How many expense + recurring rows use a category name. Used for the
// delete warning; deleting is allowed either way — existing rows keep
// the category name as stored text.
async function categoryUsageCount(name) {
  const rows = await db.sequelize.query(
    `SELECT (SELECT COUNT(*) FROM tblexpense WHERE category = :name)
            + (SELECT COUNT(*) FROM tblrecurring_expense WHERE category = :name) AS n`,
    { replacements: { name }, type: db.sequelize.QueryTypes.SELECT }
  );
  return Number(rows[0].n);
}

exports.listCategories = async (req, res) => {
  try {
    const cats = await ensureCategories();
    const out = [];
    for (const c of cats) {
      out.push({ id: c.id, name: c.name, usage_count: await categoryUsageCount(c.name) });
    }
    return res.status(200).send({ categories: out });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.createCategory = async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return sendError(res, 400, "name is required");
    if (name.length > 100) return sendError(res, 400, "name must be at most 100 characters");
    await ensureCategories();
    const existing = await db.sequelize.query(
      "SELECT id FROM tblcategory WHERE name = :name",
      { replacements: { name }, type: db.sequelize.QueryTypes.SELECT }
    );
    if (existing.length) return sendError(res, 409, "Category already exists");
    const result = await db.sequelize.query(
      "INSERT INTO tblcategory (name) VALUES (:name)",
      { replacements: { name }, type: db.sequelize.QueryTypes.INSERT }
    );
    return res.status(201).send({ id: result[0], name, usage_count: 0 });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.updateCategory = async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return sendError(res, 400, "name is required");
    if (name.length > 100) return sendError(res, 400, "name must be at most 100 characters");
    await ensureCategories();
    const rows = await db.sequelize.query(
      "SELECT id, name FROM tblcategory WHERE id = :id",
      { replacements: { id: req.params.id }, type: db.sequelize.QueryTypes.SELECT }
    );
    if (!rows.length) return sendError(res, 404, "Category not found");
    const oldName = rows[0].name;
    if (name !== oldName) {
      const dup = await db.sequelize.query(
        "SELECT id FROM tblcategory WHERE name = :name AND id <> :id",
        { replacements: { name, id: req.params.id }, type: db.sequelize.QueryTypes.SELECT }
      );
      if (dup.length) return sendError(res, 409, "Category already exists");
      await db.sequelize.query(
        "UPDATE tblcategory SET name = :name WHERE id = :id",
        { replacements: { name, id: req.params.id }, type: db.sequelize.QueryTypes.UPDATE }
      );
      // A rename follows existing rows so they stay linked to the category.
      await db.sequelize.query(
        "UPDATE tblexpense SET category = :name WHERE category = :oldName",
        { replacements: { name, oldName }, type: db.sequelize.QueryTypes.UPDATE }
      );
      await db.sequelize.query(
        "UPDATE tblrecurring_expense SET category = :name WHERE category = :oldName",
        { replacements: { name, oldName }, type: db.sequelize.QueryTypes.UPDATE }
      );
    }
    return res.status(200).send({ id: rows[0].id, name, usage_count: await categoryUsageCount(name) });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.deleteCategory = async (req, res) => {
  try {
    await ensureCategories();
    const rows = await db.sequelize.query(
      "SELECT id, name FROM tblcategory WHERE id = :id",
      { replacements: { id: req.params.id }, type: db.sequelize.QueryTypes.SELECT }
    );
    if (!rows.length) return sendError(res, 404, "Category not found");
    const usage = await categoryUsageCount(rows[0].name);
    await db.sequelize.query(
      "DELETE FROM tblcategory WHERE id = :id",
      { replacements: { id: req.params.id }, type: db.sequelize.QueryTypes.DELETE }
    );
    // Existing expenses keep the category name as stored text.
    return res.status(200).send({ message: "Category deleted successfully", usage_count: usage });
  } catch (err) {
    return handleDbError(res, err);
  }
};

// Shared validation for an expense/income payload (name, amount, date, category).
// Returns an error message string, or null when valid.
function validateEntry(body, dateField, categories) {
  if (!body || typeof body.name !== "string" || body.name.trim() === "") {
    return "name is required";
  }
  if (!validAmount(body.amount)) {
    return "amount must be a number greater than 0";
  }
  if (!isValidDateStr(body[dateField])) {
    return dateField + " must be a valid date (YYYY-MM-DD)";
  }
  if (!categories.includes(body.category)) {
    return "category must be one of: " + categories.join(", ");
  }
  return null;
}

// ---------- expenses ----------

exports.listExpenses = async (req, res) => {
  try {
    const month = req.query.month || currentMonth();
    if (!isValidMonthStr(month)) return sendError(res, 400, "month must be YYYY-MM");

    const rows = await db.sequelize.query(
      `SELECT pkey, name, amount, DATE_FORMAT(expense_date, '%Y-%m-%d') AS expense_date,
              category, note,
              (receipt IS NOT NULL AND receipt <> '') AS has_receipt
       FROM tblexpense
       WHERE DATE_FORMAT(expense_date, '%Y-%m') = :month
       ORDER BY expense_date DESC, pkey DESC`,
      { replacements: { month }, type: db.sequelize.QueryTypes.SELECT }
    );

    const byCategory = await db.sequelize.query(
      `SELECT category, SUM(amount) AS total
       FROM tblexpense
       WHERE DATE_FORMAT(expense_date, '%Y-%m') = :month
       GROUP BY category ORDER BY total DESC`,
      { replacements: { month }, type: db.sequelize.QueryTypes.SELECT }
    );

    const totals = await monthTotals("tblexpense", "expense_date", month);
    return res.status(200).send({
      expenses: rows.map(mapExpense),
      total_month: totals.total_month,
      total_year: totals.total_year,
      by_category: byCategory.map((r) => ({ category: r.category, total: toNum(r.total) })),
    });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.createExpense = async (req, res) => {
  try {
    const errMsg = validateEntry(req.body, "expense_date", await getExpenseCategoryNames());
    if (errMsg) return sendError(res, 400, errMsg);

    let receipt = null;
    if (req.body.receipt !== undefined && req.body.receipt !== null) {
      if (typeof req.body.receipt !== "string") return sendError(res, 400, "receipt must be a base64 string");
      if (receiptByteSize(req.body.receipt) > MAX_RECEIPT_BYTES) {
        return sendError(res, 413, "receipt is too large (max 5MB)");
      }
      receipt = req.body.receipt;
    }

    const result = await db.sequelize.query(
      `INSERT INTO tblexpense (name, amount, expense_date, category, note, receipt)
       VALUES (:name, :amount, :expense_date, :category, :note, :receipt)`,
      {
        replacements: {
          name: req.body.name.trim(),
          amount: parseAmount(req.body.amount),
          expense_date: req.body.expense_date,
          category: req.body.category,
          note: req.body.note !== undefined ? req.body.note : null,
          receipt,
        },
        type: db.sequelize.QueryTypes.INSERT,
      }
    );
    const pkey = result[0];
    return res.status(201).send(await fetchExpenseRow(pkey, false));
  } catch (err) {
    return handleDbError(res, err);
  }
};

async function fetchExpenseRow(pkey, full) {
  const cols = full
    ? "pkey, name, amount, DATE_FORMAT(expense_date, '%Y-%m-%d') AS expense_date, category, note, receipt, created_at, updated_at"
    : "pkey, name, amount, DATE_FORMAT(expense_date, '%Y-%m-%d') AS expense_date, category, note, (receipt IS NOT NULL AND receipt <> '') AS has_receipt";
  const rows = await db.sequelize.query(
    `SELECT ${cols} FROM tblexpense WHERE pkey = :pkey`,
    { replacements: { pkey }, type: db.sequelize.QueryTypes.SELECT }
  );
  if (!rows.length) return null;
  return full ? mapExpenseFull(rows[0]) : mapExpense(rows[0]);
}

exports.getExpense = async (req, res) => {
  try {
    const row = await fetchExpenseRow(req.params.pkey, true);
    if (!row) return sendError(res, 404, "Expense not found");
    return res.status(200).send(row);
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.updateExpense = async (req, res) => {
  try {
    const errMsg = validateEntry(req.body, "expense_date", await getExpenseCategoryNames());
    if (errMsg) return sendError(res, 400, errMsg);

    const existing = await fetchExpenseRow(req.params.pkey, true);
    if (!existing) return sendError(res, 404, "Expense not found");

    // receipt: absent -> keep existing; null -> clear; string -> replace.
    let receipt = existing.receipt;
    let receiptProvided = false;
    if (req.body.receipt !== undefined) {
      receiptProvided = true;
      if (req.body.receipt === null) {
        receipt = null;
      } else {
        if (typeof req.body.receipt !== "string") return sendError(res, 400, "receipt must be a base64 string");
        if (receiptByteSize(req.body.receipt) > MAX_RECEIPT_BYTES) {
          return sendError(res, 413, "receipt is too large (max 5MB)");
        }
        receipt = req.body.receipt;
      }
    }

    if (receiptProvided) {
      await db.sequelize.query(
        `UPDATE tblexpense SET name=:name, amount=:amount, expense_date=:expense_date,
           category=:category, note=:note, receipt=:receipt WHERE pkey=:pkey`,
        {
          replacements: {
            name: req.body.name.trim(),
            amount: parseAmount(req.body.amount),
            expense_date: req.body.expense_date,
            category: req.body.category,
            note: req.body.note !== undefined ? req.body.note : null,
            receipt,
            pkey: req.params.pkey,
          },
          type: db.sequelize.QueryTypes.UPDATE,
        }
      );
    } else {
      await db.sequelize.query(
        `UPDATE tblexpense SET name=:name, amount=:amount, expense_date=:expense_date,
           category=:category, note=:note WHERE pkey=:pkey`,
        {
          replacements: {
            name: req.body.name.trim(),
            amount: parseAmount(req.body.amount),
            expense_date: req.body.expense_date,
            category: req.body.category,
            note: req.body.note !== undefined ? req.body.note : null,
            pkey: req.params.pkey,
          },
          type: db.sequelize.QueryTypes.UPDATE,
        }
      );
    }
    return res.status(200).send(await fetchExpenseRow(req.params.pkey, true));
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.deleteExpense = async (req, res) => {
  try {
    const existing = await fetchExpenseRow(req.params.pkey, false);
    if (!existing) return sendError(res, 404, "Expense not found");
    await db.sequelize.query("DELETE FROM tblexpense WHERE pkey = :pkey", {
      replacements: { pkey: req.params.pkey },
      type: db.sequelize.QueryTypes.DELETE,
    });
    return res.status(200).send({ message: "Expense deleted successfully" });
  } catch (err) {
    return handleDbError(res, err);
  }
};

// ---------- income ----------

exports.listIncome = async (req, res) => {
  try {
    const month = req.query.month || currentMonth();
    if (!isValidMonthStr(month)) return sendError(res, 400, "month must be YYYY-MM");

    const rows = await db.sequelize.query(
      `SELECT pkey, name, amount, DATE_FORMAT(income_date, '%Y-%m-%d') AS income_date,
              category, note
       FROM tblincome
       WHERE DATE_FORMAT(income_date, '%Y-%m') = :month
       ORDER BY income_date DESC, pkey DESC`,
      { replacements: { month }, type: db.sequelize.QueryTypes.SELECT }
    );
    const totals = await monthTotals("tblincome", "income_date", month);
    return res.status(200).send({
      income: rows.map(mapIncome),
      total_month: totals.total_month,
      total_year: totals.total_year,
    });
  } catch (err) {
    return handleDbError(res, err);
  }
};

async function fetchIncomeRow(pkey) {
  const rows = await db.sequelize.query(
    `SELECT pkey, name, amount, DATE_FORMAT(income_date, '%Y-%m-%d') AS income_date,
            category, note FROM tblincome WHERE pkey = :pkey`,
    { replacements: { pkey }, type: db.sequelize.QueryTypes.SELECT }
  );
  return rows.length ? mapIncome(rows[0]) : null;
}

exports.createIncome = async (req, res) => {
  try {
    const errMsg = validateEntry(req.body, "income_date", INCOME_CATEGORIES);
    if (errMsg) return sendError(res, 400, errMsg);
    const result = await db.sequelize.query(
      `INSERT INTO tblincome (name, amount, income_date, category, note)
       VALUES (:name, :amount, :income_date, :category, :note)`,
      {
        replacements: {
          name: req.body.name.trim(),
          amount: parseAmount(req.body.amount),
          income_date: req.body.income_date,
          category: req.body.category,
          note: req.body.note !== undefined ? req.body.note : null,
        },
        type: db.sequelize.QueryTypes.INSERT,
      }
    );
    return res.status(201).send(await fetchIncomeRow(result[0]));
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.getIncome = async (req, res) => {
  try {
    const row = await fetchIncomeRow(req.params.pkey);
    if (!row) return sendError(res, 404, "Income not found");
    return res.status(200).send(row);
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.updateIncome = async (req, res) => {
  try {
    const errMsg = validateEntry(req.body, "income_date", INCOME_CATEGORIES);
    if (errMsg) return sendError(res, 400, errMsg);
    const existing = await fetchIncomeRow(req.params.pkey);
    if (!existing) return sendError(res, 404, "Income not found");
    await db.sequelize.query(
      `UPDATE tblincome SET name=:name, amount=:amount, income_date=:income_date,
         category=:category, note=:note WHERE pkey=:pkey`,
      {
        replacements: {
          name: req.body.name.trim(),
          amount: parseAmount(req.body.amount),
          income_date: req.body.income_date,
          category: req.body.category,
          note: req.body.note !== undefined ? req.body.note : null,
          pkey: req.params.pkey,
        },
        type: db.sequelize.QueryTypes.UPDATE,
      }
    );
    return res.status(200).send(await fetchIncomeRow(req.params.pkey));
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.deleteIncome = async (req, res) => {
  try {
    const existing = await fetchIncomeRow(req.params.pkey);
    if (!existing) return sendError(res, 404, "Income not found");
    await db.sequelize.query("DELETE FROM tblincome WHERE pkey = :pkey", {
      replacements: { pkey: req.params.pkey },
      type: db.sequelize.QueryTypes.DELETE,
    });
    return res.status(200).send({ message: "Income deleted successfully" });
  } catch (err) {
    return handleDbError(res, err);
  }
};

// ---------- recurring expenses ----------

exports.listRecurring = async (req, res) => {
  try {
    const rows = await db.sequelize.query(
      `SELECT pkey, name, amount, category, day_of_month, note, active,
              DATE_FORMAT(last_recorded, '%Y-%m-%d') AS last_recorded
       FROM tblrecurring_expense ORDER BY day_of_month ASC, pkey ASC`,
      { type: db.sequelize.QueryTypes.SELECT }
    );
    return res.status(200).send({ recurring: rows.map(mapRecurring) });
  } catch (err) {
    return handleDbError(res, err);
  }
};

async function fetchRecurringRow(pkey) {
  const rows = await db.sequelize.query(
    `SELECT pkey, name, amount, category, day_of_month, note, active,
            DATE_FORMAT(last_recorded, '%Y-%m-%d') AS last_recorded
     FROM tblrecurring_expense WHERE pkey = :pkey`,
    { replacements: { pkey }, type: db.sequelize.QueryTypes.SELECT }
  );
  return rows.length ? mapRecurring(rows[0]) : null;
}

function validateRecurring(body, categories) {
  if (!body || typeof body.name !== "string" || body.name.trim() === "") {
    return "name is required";
  }
  if (!validAmount(body.amount)) {
    return "amount must be a number greater than 0";
  }
  if (!categories.includes(body.category)) {
    return "category must be one of: " + categories.join(", ");
  }
  const d = Number(body.day_of_month);
  if (!Number.isInteger(d) || d < 1 || d > 28) {
    return "day_of_month must be an integer between 1 and 28";
  }
  return null;
}

exports.createRecurring = async (req, res) => {
  try {
    const errMsg = validateRecurring(req.body, await getExpenseCategoryNames());
    if (errMsg) return sendError(res, 400, errMsg);
    const result = await db.sequelize.query(
      `INSERT INTO tblrecurring_expense (name, amount, category, day_of_month, note)
       VALUES (:name, :amount, :category, :day_of_month, :note)`,
      {
        replacements: {
          name: req.body.name.trim(),
          amount: parseAmount(req.body.amount),
          category: req.body.category,
          day_of_month: Number(req.body.day_of_month),
          note: req.body.note !== undefined ? req.body.note : null,
        },
        type: db.sequelize.QueryTypes.INSERT,
      }
    );
    return res.status(201).send(await fetchRecurringRow(result[0]));
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.updateRecurring = async (req, res) => {
  try {
    const errMsg = validateRecurring(req.body, await getExpenseCategoryNames());
    if (errMsg) return sendError(res, 400, errMsg);
    const existing = await fetchRecurringRow(req.params.pkey);
    if (!existing) return sendError(res, 404, "Recurring expense not found");
    const active = req.body.active !== undefined ? (Number(req.body.active) ? 1 : 0) : existing.active;
    await db.sequelize.query(
      `UPDATE tblrecurring_expense SET name=:name, amount=:amount, category=:category,
         day_of_month=:day_of_month, note=:note, active=:active WHERE pkey=:pkey`,
      {
        replacements: {
          name: req.body.name.trim(),
          amount: parseAmount(req.body.amount),
          category: req.body.category,
          day_of_month: Number(req.body.day_of_month),
          note: req.body.note !== undefined ? req.body.note : null,
          active,
          pkey: req.params.pkey,
        },
        type: db.sequelize.QueryTypes.UPDATE,
      }
    );
    return res.status(200).send(await fetchRecurringRow(req.params.pkey));
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.deleteRecurring = async (req, res) => {
  try {
    const existing = await fetchRecurringRow(req.params.pkey);
    if (!existing) return sendError(res, 404, "Recurring expense not found");
    await db.sequelize.query("DELETE FROM tblrecurring_expense WHERE pkey = :pkey", {
      replacements: { pkey: req.params.pkey },
      type: db.sequelize.QueryTypes.DELETE,
    });
    return res.status(200).send({ message: "Recurring expense deleted successfully" });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.recordRecurring = async (req, res) => {
  try {
    const rec = await fetchRecurringRow(req.params.pkey);
    if (!rec) return sendError(res, 404, "Recurring expense not found");

    const expenseDate = req.body && req.body.expense_date ? req.body.expense_date : new Date().toISOString().slice(0, 10);
    if (!isValidDateStr(expenseDate)) return sendError(res, 400, "expense_date must be a valid date (YYYY-MM-DD)");

    // 409 if already recorded in the same YYYY-MM (via last_recorded).
    if (rec.last_recorded && monthOf(rec.last_recorded) === monthOf(expenseDate)) {
      return sendError(res, 409, "This recurring expense was already recorded in " + monthOf(expenseDate));
    }

    const result = await db.sequelize.query(
      `INSERT INTO tblexpense (name, amount, expense_date, category, note)
       VALUES (:name, :amount, :expense_date, :category, :note)`,
      {
        replacements: {
          name: rec.name,
          amount: rec.amount,
          expense_date: expenseDate,
          category: rec.category,
          note: rec.note,
        },
        type: db.sequelize.QueryTypes.INSERT,
      }
    );
    await db.sequelize.query(
      "UPDATE tblrecurring_expense SET last_recorded = :expense_date WHERE pkey = :pkey",
      {
        replacements: { expense_date: expenseDate, pkey: req.params.pkey },
        type: db.sequelize.QueryTypes.UPDATE,
      }
    );
    return res.status(201).send(await fetchExpenseRow(result[0], false));
  } catch (err) {
    return handleDbError(res, err);
  }
};
