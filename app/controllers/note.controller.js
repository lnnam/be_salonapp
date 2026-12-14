// Notes API — LOCAL TEST COPY ONLY.
// Base: /api/notes (all endpoints protected with verifyToken, see notes.routes.js)
// Table: tblnote (see notes-tables.sql; created on first notes request).
// Note categories live in tblnote_category (see notes-categories.sql)
// and are managed through GET/POST/PUT/DELETE /api/notes/categories
// (same pattern as the expense categories in tblcategory).
// A note is a free-form record: title, amount (£), note text, category
// (chosen from the managed note categories), date.

const db = require("../models");

// ---------- helpers ----------

function isValidDateStr(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parseAmount(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))) return Number(v);
  return NaN;
}

function parseOptionalAmount(v) {
  if (v === undefined || v === null || v === "") return 0;
  return parseAmount(v);
}

function validAmount(v) {
  const n = parseAmount(v);
  return Number.isFinite(n) && n > 0;
}

function toNum(v) {
  if (v === null || v === undefined) return v;
  const n = Number(v);
  return isNaN(n) ? v : n;
}

function sendError(res, status, message) {
  return res.status(status).send({ message });
}

function handleDbError(res, err) {
  console.error("Notes API error:", err);
  return sendError(res, 500, "Internal server error");
}

// ---------- table ----------
// Self-creating: the first notes request creates the table, so a Railway
// deploy needs no manual DB step (same pattern as tblcategory).
async function ensureNotes() {
  await db.sequelize.query(
    `CREATE TABLE IF NOT EXISTS tblnote (
       pkey INT NOT NULL AUTO_INCREMENT,
       title VARCHAR(200) NOT NULL,
       amount DECIMAL(10,2) NOT NULL,
       amount2 DECIMAL(10,2) NOT NULL DEFAULT 0,
       note TEXT,
       category VARCHAR(100) NOT NULL,
       note_date DATE NOT NULL,
       created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
       updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
       PRIMARY KEY (pkey)
     ) ENGINE=MyISAM DEFAULT CHARSET=utf8`,
    { type: db.sequelize.QueryTypes.RAW }
  );

  const amount2Column = await db.sequelize.query(
    "SHOW COLUMNS FROM tblnote LIKE 'amount2'",
    { type: db.sequelize.QueryTypes.SELECT }
  );
  if (amount2Column.length === 0) {
    await db.sequelize.query(
      "ALTER TABLE tblnote ADD COLUMN amount2 DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER amount",
      { type: db.sequelize.QueryTypes.RAW }
    );
  }
}

// Row mapper: amounts as numbers, dates as 'YYYY-MM-DD' strings.
function mapNote(r) {
  return {
    pkey: r.pkey,
    title: r.title,
    amount: toNum(r.amount),
    amount2: toNum(r.amount2),
    note: r.note,
    category: r.category,
    note_date: r.note_date,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

// Shared validation for a note payload. Returns an error message string,
// or null when valid. Category must be one of the managed note categories
// (see getNoteCategoryNames); the dropdown in the app only offers those,
// so the exact-match free-text caveat ("supplies" vs "Supplies" counting
// as different categories) is gone.
function validateNote(body, categories) {
  if (!body || typeof body.title !== "string" || body.title.trim() === "") {
    return "title is required";
  }
  if (body.title.trim().length > 200) {
    return "title must be at most 200 characters";
  }
  if (!validAmount(body.amount)) {
    return "amount must be a number greater than 0";
  }
  const amount2 = parseOptionalAmount(body.amount2);
  if (!Number.isFinite(amount2) || amount2 < 0) {
    return "amount2 must be a number greater than or equal to 0";
  }
  if (!isValidDateStr(body.note_date)) {
    return "note_date must be a valid date (YYYY-MM-DD)";
  }
  if (typeof body.category !== "string" || body.category.trim() === "") {
    return "category is required";
  }
  if (body.category.trim().length > 100) {
    return "category must be at most 100 characters";
  }
  if (categories && !categories.includes(body.category.trim())) {
    return "category must be one of: " + categories.join(", ");
  }
  return null;
}

async function fetchNoteRow(pkey) {
  const rows = await db.sequelize.query(
    `SELECT pkey, title, amount, amount2, note, category,
            DATE_FORMAT(note_date, '%Y-%m-%d') AS note_date,
            created_at, updated_at
     FROM tblnote WHERE pkey = :pkey`,
    { replacements: { pkey }, type: db.sequelize.QueryTypes.SELECT }
  );
  return rows.length ? mapNote(rows[0]) : null;
}

// ---------- note categories (tblnote_category) ----------
// Self-migrating: the first categories request creates the table, seeds it
// with the distinct categories already used by existing notes (if any)
// plus the defaults when the table is empty — so a Railway deploy needs
// no manual DB step (same pattern as tblcategory).
// Returns the category rows ({id, name}) in id order.
const NOTE_DEFAULT_CATEGORIES = ["Supplies", "Staff", "Personal", "Other"];

async function ensureNoteCategories() {
  await ensureNotes();
  await db.sequelize.query(
    `CREATE TABLE IF NOT EXISTS tblnote_category (
       id INT NOT NULL AUTO_INCREMENT,
       name VARCHAR(100) NOT NULL,
       PRIMARY KEY (id),
       UNIQUE KEY uq_note_category_name (name)
     ) ENGINE=MyISAM DEFAULT CHARSET=utf8`,
    { type: db.sequelize.QueryTypes.RAW }
  );
  const countRows = await db.sequelize.query(
    "SELECT COUNT(*) AS n FROM tblnote_category",
    { type: db.sequelize.QueryTypes.SELECT }
  );
  if (Number(countRows[0].n) === 0) {
    // First run: keep the distinct categories already used by notes,
    // then the defaults — so nothing already stored is lost.
    const used = await db.sequelize.query(
      "SELECT DISTINCT category FROM tblnote WHERE category IS NOT NULL AND category <> ''",
      { type: db.sequelize.QueryTypes.SELECT }
    );
    const names = [...used.map((r) => r.category), ...NOTE_DEFAULT_CATEGORIES];
    for (const name of names) {
      await db.sequelize.query(
        "INSERT IGNORE INTO tblnote_category (name) VALUES (:name)",
        { replacements: { name }, type: db.sequelize.QueryTypes.INSERT }
      );
    }
  }
  return db.sequelize.query(
    "SELECT id, name FROM tblnote_category ORDER BY id ASC",
    { type: db.sequelize.QueryTypes.SELECT }
  );
}

async function getNoteCategoryNames() {
  const rows = await ensureNoteCategories();
  return rows.map((r) => r.name);
}

// How many notes use a category name. Used for the delete warning;
// deleting is allowed either way — existing notes keep the category
// name as stored text.
async function noteCategoryUsageCount(name) {
  const rows = await db.sequelize.query(
    "SELECT COUNT(*) AS n FROM tblnote WHERE category = :name",
    { replacements: { name }, type: db.sequelize.QueryTypes.SELECT }
  );
  return Number(rows[0].n);
}

exports.listNoteCategories = async (req, res) => {
  try {
    const cats = await ensureNoteCategories();
    const out = [];
    for (const c of cats) {
      out.push({ id: c.id, name: c.name, usage_count: await noteCategoryUsageCount(c.name) });
    }
    return res.status(200).send({ categories: out });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.createNoteCategory = async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return sendError(res, 400, "name is required");
    if (name.length > 100) return sendError(res, 400, "name must be at most 100 characters");
    await ensureNoteCategories();
    const existing = await db.sequelize.query(
      "SELECT id FROM tblnote_category WHERE name = :name",
      { replacements: { name }, type: db.sequelize.QueryTypes.SELECT }
    );
    if (existing.length) return sendError(res, 409, "Category already exists");
    const result = await db.sequelize.query(
      "INSERT INTO tblnote_category (name) VALUES (:name)",
      { replacements: { name }, type: db.sequelize.QueryTypes.INSERT }
    );
    return res.status(201).send({ id: result[0], name, usage_count: 0 });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.updateNoteCategory = async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return sendError(res, 400, "name is required");
    if (name.length > 100) return sendError(res, 400, "name must be at most 100 characters");
    await ensureNoteCategories();
    const rows = await db.sequelize.query(
      "SELECT id, name FROM tblnote_category WHERE id = :id",
      { replacements: { id: req.params.id }, type: db.sequelize.QueryTypes.SELECT }
    );
    if (!rows.length) return sendError(res, 404, "Category not found");
    const oldName = rows[0].name;
    if (name !== oldName) {
      const dup = await db.sequelize.query(
        "SELECT id FROM tblnote_category WHERE name = :name AND id <> :id",
        { replacements: { name, id: req.params.id }, type: db.sequelize.QueryTypes.SELECT }
      );
      if (dup.length) return sendError(res, 409, "Category already exists");
      await db.sequelize.query(
        "UPDATE tblnote_category SET name = :name WHERE id = :id",
        { replacements: { name, id: req.params.id }, type: db.sequelize.QueryTypes.UPDATE }
      );
      // A rename follows existing notes so they stay linked to the category.
      await db.sequelize.query(
        "UPDATE tblnote SET category = :name WHERE category = :oldName",
        { replacements: { name, oldName }, type: db.sequelize.QueryTypes.UPDATE }
      );
    }
    return res.status(200).send({ id: rows[0].id, name, usage_count: await noteCategoryUsageCount(name) });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.deleteNoteCategory = async (req, res) => {
  try {
    await ensureNoteCategories();
    const rows = await db.sequelize.query(
      "SELECT id, name FROM tblnote_category WHERE id = :id",
      { replacements: { id: req.params.id }, type: db.sequelize.QueryTypes.SELECT }
    );
    if (!rows.length) return sendError(res, 404, "Category not found");
    const usage = await noteCategoryUsageCount(rows[0].name);
    await db.sequelize.query(
      "DELETE FROM tblnote_category WHERE id = :id",
      { replacements: { id: req.params.id }, type: db.sequelize.QueryTypes.DELETE }
    );
    // Existing notes keep the category name as stored text.
    return res.status(200).send({ message: "Category deleted successfully", usage_count: usage });
  } catch (err) {
    return handleDbError(res, err);
  }
};

// ---------- endpoints ----------

exports.listNotes = async (req, res) => {
  try {
    await ensureNotes();
    const rows = await db.sequelize.query(
      `SELECT pkey, title, amount, amount2, note, category,
              DATE_FORMAT(note_date, '%Y-%m-%d') AS note_date,
              created_at, updated_at
       FROM tblnote ORDER BY note_date DESC, pkey DESC`,
      { type: db.sequelize.QueryTypes.SELECT }
    );
    return res.status(200).send({ notes: rows.map(mapNote) });
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.getNote = async (req, res) => {
  try {
    await ensureNotes();
    const row = await fetchNoteRow(req.params.pkey);
    if (!row) return sendError(res, 404, "Note not found");
    return res.status(200).send(row);
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.createNote = async (req, res) => {
  try {
    await ensureNotes();
    const errMsg = validateNote(req.body, await getNoteCategoryNames());
    if (errMsg) return sendError(res, 400, errMsg);
    const result = await db.sequelize.query(
      `INSERT INTO tblnote (title, amount, amount2, note, category, note_date)
       VALUES (:title, :amount, :amount2, :note, :category, :note_date)`,
      {
        replacements: {
          title: req.body.title.trim(),
          amount: parseAmount(req.body.amount),
          amount2: parseOptionalAmount(req.body.amount2),
          note: req.body.note !== undefined ? req.body.note : null,
          category: req.body.category.trim(),
          note_date: req.body.note_date,
        },
        type: db.sequelize.QueryTypes.INSERT,
      }
    );
    return res.status(201).send(await fetchNoteRow(result[0]));
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.updateNote = async (req, res) => {
  try {
    await ensureNotes();
    const errMsg = validateNote(req.body, await getNoteCategoryNames());
    if (errMsg) return sendError(res, 400, errMsg);
    const existing = await fetchNoteRow(req.params.pkey);
    if (!existing) return sendError(res, 404, "Note not found");
    const amount2 =
      req.body.amount2 === undefined
        ? existing.amount2
        : parseOptionalAmount(req.body.amount2);
    await db.sequelize.query(
      `UPDATE tblnote SET title=:title, amount=:amount, amount2=:amount2, note=:note,
         category=:category, note_date=:note_date WHERE pkey=:pkey`,
      {
        replacements: {
          title: req.body.title.trim(),
          amount: parseAmount(req.body.amount),
          amount2,
          note: req.body.note !== undefined ? req.body.note : null,
          category: req.body.category.trim(),
          note_date: req.body.note_date,
          pkey: req.params.pkey,
        },
        type: db.sequelize.QueryTypes.UPDATE,
      }
    );
    return res.status(200).send(await fetchNoteRow(req.params.pkey));
  } catch (err) {
    return handleDbError(res, err);
  }
};

exports.deleteNote = async (req, res) => {
  try {
    await ensureNotes();
    const existing = await fetchNoteRow(req.params.pkey);
    if (!existing) return sendError(res, 404, "Note not found");
    await db.sequelize.query("DELETE FROM tblnote WHERE pkey = :pkey", {
      replacements: { pkey: req.params.pkey },
      type: db.sequelize.QueryTypes.DELETE,
    });
    return res.status(200).send({ message: "Note deleted successfully" });
  } catch (err) {
    return handleDbError(res, err);
  }
};
