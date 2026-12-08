// Notes routes — LOCAL TEST COPY ONLY.
// Base: /api/notes. ALL endpoints require a valid owner token (verifyToken).
// Note categories: /api/notes/categories (GET/POST/PUT/DELETE), same pattern
// as the expense categories. The categories routes are registered BEFORE
// /api/notes/:pkey, or Express would match "categories" as a note pkey.

const { authJwt } = require("../middleware");
const controller = require("../controllers/note.controller");
const verifyToken = authJwt.verifyToken;

module.exports = function (app) {
  app.get("/api/notes/categories", verifyToken, controller.listNoteCategories);
  app.post("/api/notes/categories", verifyToken, controller.createNoteCategory);
  app.put("/api/notes/categories/:id", verifyToken, controller.updateNoteCategory);
  app.delete("/api/notes/categories/:id", verifyToken, controller.deleteNoteCategory);
  app.get("/api/notes", verifyToken, controller.listNotes);
  app.post("/api/notes", verifyToken, controller.createNote);
  app.get("/api/notes/:pkey", verifyToken, controller.getNote);
  app.put("/api/notes/:pkey", verifyToken, controller.updateNote);
  app.delete("/api/notes/:pkey", verifyToken, controller.deleteNote);
};
