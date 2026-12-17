const express = require("express"),
  path = require("node:path");
  fs = require("node:fs");
const { all, get, run, transaction, data } = require("./db");
const { auth, add, clean, check } = require("./auth");
const { streamChatWithWorkspace } = require("./utils/chats/stream");
const { parse } = require("./documents");
const app = express(),
  port = Number(process.env.PORT || 3001);
app.disable("x-powered-by");
app.use((req, res, next) => {
  check(
    ["127.0.0.1", "localhost"].includes(req.hostname),
    "Local access only.",
    403,
  );
  if (req.get("Origin"))
    check(
      req.get("Origin") === "http://" + req.get("Host"),
      "Origin rejected.",
      403,
    );
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
  });
  next();
});
app.use(express.json({ limit: "32kb" }));
auth(app);
const admin = (req) => req.user.role === "admin";
function manage(req) {
  check(req.manage, "Workspace owner or administrator required.", 403);
}
app.get("/api/workspaces", (req, res) => {
  const list = all(
    "SELECT * FROM workspaces WHERE ? OR owner=? OR id IN (SELECT w FROM members WHERE u=?) ORDER BY id DESC",
    +admin(req),
    req.user.id,
    req.user.id,
  );
  res.json(
    list.map((w) => ({ ...w, manage: admin(req) || w.owner === req.user.id })),
  );
});
app.post("/api/workspaces", (req, res) => {
  check(req.user.role !== "student", "Staff only.", 403);
  res.json({
    id: run(
      "INSERT INTO workspaces(name,owner) VALUES(?,?)",
      clean(req.body.name),
      req.user.id,
    ).lastInsertRowid,
  });
});
app.get("/api/users", (req, res) => {
  check(req.user.role !== "student", "Staff only.", 403);
  res.json(all("SELECT id,name,role FROM users ORDER BY name"));
});
app.post("/api/users", async (req, res) => {
  check(admin(req), "Administrator only.", 403);
  res.json({ id: await add(req.body) });
});
app.post("/api/users/:id/role", (req, res) => {
  check(
    admin(req) && req.user.id !== Number(req.params.id),
    "Cannot change this role.",
    403,
  );
  const { role } = req.body;
  check(["student", "admin", "teacher"].includes(role), "Invalid role.");
  if (role === "student")
    check(
      !get("SELECT id FROM workspaces WHERE owner=?", req.params.id),
      "This user still owns workspaces.",
      409,
    );
  run("UPDATE users SET role=? WHERE id=?", role, req.params.id);
  run("DELETE FROM sessions WHERE user=?", req.params.id);
  res.json({ ok: true });
});
app.use("/api/w/:id", (req, res, next) => {
  const w = get("SELECT * FROM workspaces WHERE id=?", req.params.id);
  check(w, "Workspace unavailable.", 404);
  req.manage = admin(req) || w.owner === req.user.id;
  check(
    req.manage ||
      get("SELECT 1 FROM members WHERE w=? AND u=?", w.id, req.user.id),
    "Workspace unavailable.",
    404,
  );
  req.workspace = w;
  next();
});
app.get("/api/w/:id", (req, res) => {
  const w = req.workspace.id;
  res.json({
    docs: all("SELECT id,name FROM docs WHERE w=?", w),
    members: req.manage
      ? all("SELECT u FROM members WHERE w=?", w).map((m) => m.u)
      : [],
    history: all(
      "SELECT q,answer,sources FROM chats WHERE w=? AND u=? ORDER BY id DESC LIMIT 100",
      w,
      req.user.id,
    )
      .reverse()
      .map((c) => ({ ...c, sources: JSON.parse(c.sources) })),
  });
});
app.post("/api/w/:id/settings", (req, res) => {
  manage(req);
  const { provider, model, temperature, name } = req.body;
  check(
    ["search", "openai", "ollama", "openrouter"].includes(provider) &&
      Number.isFinite(temperature) &&
      temperature >= 0 &&
      temperature <= 1,
    "Check model settings.",
  );
  run(
    "UPDATE workspaces SET name=?,provider=?,model=?,temperature=? WHERE id=?",
    clean(name),
    provider,
    provider === "search" ? "" : clean(model, 120),
    temperature,
    req.workspace.id,
  );
  res.json({ ok: true });
});
app.post("/api/w/:id/member", (req, res) => {
  manage(req);
  const { id, enabled } = req.body;
  check(
    get("SELECT 1 FROM users WHERE id=?", id) && typeof enabled === "boolean",
    "Check user.",
  );
  run(
    enabled
      ? "INSERT OR IGNORE INTO members VALUES(?,?)"
      : "DELETE FROM members WHERE w=? AND u=?",
    req.workspace.id,
    id,
  );
  res.json({ ok: true });
});
app.post(
  "/api/w/:id/upload",
  (req, res, next) => {
    manage(req);
    next();
  },
  express.raw({ type: "application/octet-stream", limit: "8mb" }),
  async (req, res) => {
    const name = clean(req.query.name, 180),
      w = req.workspace.id;
    check(
      !/[\\/\x00-\x1f]/.test(name) &&
        /\.(txt|md|pdf|docx)$/i.test(name) &&
        Buffer.isBuffer(req.body),
      "Choose TXT, MD, DOCX or PDF.",
    );
    const chunks = await parse(name, req.body);
    check(
      chunks.length,
      "No readable text. Use a text PDF or a smaller file.",
      422,
    );
    check(
      !get("SELECT id FROM docs WHERE w=? AND name=?", w, name),
      "A document with that name exists.",
      409,
    );
    const id = transaction(() => {
      const id = run("INSERT INTO docs(w,name) VALUES(?,?)", w, name).lastInsertRowid;
      for (const c of chunks)
        run("INSERT INTO chunks(text,doc,page) VALUES(?,?,?)", c.text, id, c.page);
      return id;
    });
    const dir = path.join(data, "files", String(id));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "original" + path.extname(name).toLowerCase());
    fs.writeFileSync(file, req.body);
    run("UPDATE docs SET path=? WHERE id=?", file, id);
    // transaction(() => {
    //   const id = run(
    //     "INSERT INTO docs(w,name) VALUES(?,?)",
    //     w,
    //     name,
    //   ).lastInsertRowid;
    //   for (const c of chunks)
    //     run(
    //       "INSERT INTO chunks(text,doc,page) VALUES(?,?,?)",
    //       c.text,
    //       id,
    //       c.page,
    //     );
    // });
    res.json({ chunks: chunks.length });
  },
);
app.delete("/api/w/:id/docs/:doc", (req, res) => {
  manage(req);
  const r = run("DELETE FROM docs WHERE id=? AND w=?", req.params.doc, req.workspace.id);
  if (r.changes)
    fs.rmSync(path.join(data, "files", String(Number(req.params.doc))), { recursive: true, force: true });
  res.json({ ok: true });
});
// app.delete("/api/w/:id/docs/:doc", (req, res) => {
//   manage(req);
//   run("DELETE FROM docs WHERE id=? AND w=?", req.params.doc, req.workspace.id);
//   res.json({ ok: true });
// });
app.delete("/api/w/:id", (req, res) => {
  manage(req);
  const ids = all("SELECT id FROM docs WHERE w=?", req.workspace.id);
  run("DELETE FROM workspaces WHERE id=?", req.workspace.id);
  for (const d of ids)
    fs.rmSync(path.join(data, "files", String(d.id)), { recursive: true, force: true });
  res.json({ ok: true });
});
// app.delete("/api/w/:id", (req, res) => {
//   manage(req);
//   run("DELETE FROM workspaces WHERE id=?", req.workspace.id);
//   res.json({ ok: true });
// });
app.post("/api/w/:id/chat", streamChatWithWorkspace);
app.delete("/api/w/:id/chat", (req, res) => {
  run("DELETE FROM chats WHERE w=? AND u=?", req.workspace.id, req.user.id);
  res.json({ ok: true });
});


async function study(route, body) {
  const r = await fetch(
    (process.env.STUDY_URL || "http://127.0.0.1:8001") + route,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    },
  ).catch(() => null);
  check(r?.ok, "Study service could not make the question. Try again.", 502);
  return r.json();
}
app.post("/api/w/:id/quiz", async (req, res) => {
  manage(req);
  const count = Math.max(1, Math.min(Number(req.body?.count) || 3, 10));
  const avoid = (Array.isArray(req.body?.avoid) ? req.body.avoid : [])
    .slice(0, 30)
    .map((q) => String(q).slice(0, 500));
  const chunks = all(
    "SELECT chunks.rowid AS id, docs.name AS title, text FROM chunks JOIN docs ON docs.id=chunks.doc WHERE docs.w=? ORDER BY random() LIMIT 8",
    req.workspace.id,
  );
  check(chunks.length, "Upload a document first.", 422);
  res.json(await study("/quiz", { chunks, count, avoid }));
});
app.post("/api/w/:id/quiz/edit", async (req, res) => {
  manage(req);
  const q = req.body?.question || {};
  // The passage must belong to THIS workspace
  const chunk = get(
    "SELECT chunks.rowid AS id, docs.name AS title, text FROM chunks JOIN docs ON docs.id=chunks.doc WHERE chunks.rowid=? AND docs.w=?",
    Number(q.chunk),
    req.workspace.id,
  );
  check(chunk, "Source passage not found.", 404);
  res.json(
    await study("/quiz/edit", {
      chunk,
      question: {
        question: String(q.question || "").slice(0, 1000),
        options: (Array.isArray(q.options) ? q.options : []).slice(0, 4).map((o) => String(o).slice(0, 300)),
        answer: String(q.answer || "").slice(0, 300),
      },
      instruction: clean(req.body?.instruction, 500),
    }),
  );
});



app.use(express.static(path.resolve(__dirname, "../frontend/dist")));
app.use((e, req, res, next) => {
  if (res.headersSent) return next(e);
  res
    .status(e.codeHTTP || e.status || 500)
    .json({
      error: e.codeHTTP
        ? e.message
        : e.status === 413
          ? "File or request too large."
          : "Request failed.",
    });
});
app.listen(port, "127.0.0.1", () =>
  console.log("Open http://127.0.0.1:" + port),
);
