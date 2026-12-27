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
  
  check(provider !== "openrouter" || String(model || "").trim(), "Enter an OpenRouter model name.");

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
  res.json(await study("/quiz", { chunks, count, avoid, model: req.workspace.provider === "openrouter" ? req.workspace.model : "" }));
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
      model: req.workspace.provider === "openrouter" ? req.workspace.model : "",
      question: {
        question: String(q.question || "").slice(0, 1000),
        options: (Array.isArray(q.options) ? q.options : []).slice(0, 4).map((o) => String(o).slice(0, 300)),
        answer: String(q.answer || "").slice(0, 300),
      },
      instruction: clean(req.body?.instruction, 500),
    }),
  );
});

function checkQuestions(qs) {
  check(Array.isArray(qs) && qs.length > 0 && qs.length <= 50, "Add at least one question.");
  return qs.map((q, i) => {
    const question = String(q.question || "").trim();
    const options = (Array.isArray(q.options) ? q.options : []).map((o) => String(o).trim());
    const answer = String(q.answer || "").trim();
    check(question && question.length <= 1000, `Question ${i + 1} is empty or too long.`);
    check(
      options.length === 4 && new Set(options).size === 4 && options.every((o) => o && o.length <= 300),
      `Question ${i + 1} needs 4 different options.`,
    );
    check(options.includes(answer), `Question ${i + 1}: pick the correct answer.`);
    return { question, options, answer, source: String(q.source || "").slice(0, 180), chunk: Number(q.chunk) || 0 };
  });
}
app.get("/api/w/:id/quizzes", (req, res) => {
  const rows = all(
    "SELECT id,title,questions,approved FROM quizzes WHERE w=? " +
      (req.manage ? "" : "AND approved=1 ") + "ORDER BY id DESC",
    req.workspace.id,
  );
  res.json(
    rows.map((r) => {
      const qs = JSON.parse(r.questions);
      // Students never receive answers or sources
      return { ...r, questions: req.manage ? qs : qs.map(({ question, options }) => ({ question, options })) };
    }),
  );
});
app.post("/api/w/:id/quizzes", (req, res) => {
  manage(req);
  const title = clean(req.body?.title, 120);
  const questions = JSON.stringify(checkQuestions(req.body?.questions));
  const approved = req.body?.approved ? 1 : 0;
  const id = Number(req.body?.id);
  if (id) {
    const r = run(
      "UPDATE quizzes SET title=?,questions=?,approved=? WHERE id=? AND w=?",
      title, questions, approved, id, req.workspace.id,
    );
    check(r.changes, "Quiz not found.", 404);
    return res.json({ id });
  }
  const r = run(
    "INSERT INTO quizzes(w,title,questions,approved,author) VALUES(?,?,?,?,?)",
    req.workspace.id, title, questions, approved, req.user.id,
  );
  res.json({ id: Number(r.lastInsertRowid) });
});
app.delete("/api/w/:id/quizzes/:quiz", (req, res) => {
  manage(req);
  run("DELETE FROM quizzes WHERE id=? AND w=?", req.params.quiz, req.workspace.id);
  res.json({ ok: true });
});

app.post("/api/w/:id/quizzes/:quiz/attempt", (req, res) => {
  // Only approved quizzes in THIS workspace can be answered
  const quiz = get(
    "SELECT questions FROM quizzes WHERE id=? AND w=? AND approved=1",
    req.params.quiz,
    req.workspace.id,
  );
  check(quiz, "Quiz not available.", 404);
  const qs = JSON.parse(quiz.questions);
  const given = Array.isArray(req.body?.answers) ? req.body.answers : [];
  check(
    given.length === qs.length && given.every((a) => typeof a === "string" && a),
    "Answer every question.",
  );
  const results = qs.map((q, i) => ({ correct: given[i] === q.answer, answer: q.answer }));
  const score = results.filter((r) => r.correct).length;
  run(
    "INSERT INTO attempts(quiz,u,answers,score,total,created) VALUES(?,?,?,?,?,?)",
    req.params.quiz,
    req.user.id,
    JSON.stringify(given.map((a) => a.slice(0, 300))),
    score,
    qs.length,
    Date.now(),
  );
  // Answers are revealed only after submitting
  res.json({ score, total: qs.length, results });
});


app.use(express.static(path.resolve(__dirname, "../frontend/dist")));
app.use((e, req, res, next) => {
  if (!e.codeHTTP) console.error("SERVER ERROR:", e);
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
