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

const STUDY = process.env.STUDY_URL || "http://127.0.0.1:8001";
function ingestStatus(d) {
  if (!d.path || !/\.pdf$/i.test(d.path)) return null;  // only PDFs are ingested
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(d.path), "status.json"), "utf8"));
  } catch {
    const queued = fs.existsSync(path.join(path.dirname(d.path), "ingest.json"));
    return { stage: queued ? "waiting" : "none", percent: 0, message: "" };
  }
}
async function startIngest(w, pdf, first, last) {
  const out = path.dirname(pdf);
  const r = await fetch(STUDY + "/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pdf, out, first, last, model: w.provider === "openrouter" ? w.model : "",start }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!r?.ok) {
    const msg = r ? (await r.json().catch(() => ({}))).detail || "Study service error" : "Study service is not running";
    fs.writeFileSync(path.join(out, "status.json"), JSON.stringify({ stage: "error", percent: -1, message: msg }));
  }
}
app.post("/api/w/:id/docs/:doc/ingest", async (req, res) => {
  manage(req);
  const d = get("SELECT path FROM docs WHERE id=? AND w=?", req.params.doc, req.workspace.id);
  check(d?.path && /\.pdf$/i.test(d.path), "Only PDFs can be processed.", 400);
  let o = {};
  try { o = JSON.parse(fs.readFileSync(path.join(path.dirname(d.path), "ingest.json"), "utf8")); } catch {}
  await startIngest(req.workspace, d.path, o.first || null, o.last || null);
  res.json({ ok: true });
});

app.get("/api/w/:id", (req, res) => {
  const w = req.workspace.id;
  res.json({
    docs: all("SELECT id,name,path FROM docs WHERE w=?", w).map((d) => ({ id: d.id, name: d.name, ingest: ingestStatus(d) })),
    parts: all(
      `SELECT parts.id, parts.title, files.name AS fileName FROM workspace_parts
       JOIN parts ON parts.id=workspace_parts.part JOIN files ON files.id=parts.file
       WHERE workspace_parts.w=?`, w),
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
       chunks.length || /\.pdf$/i.test(name),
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
      signal: AbortSignal.timeout(1500000),  // 25 min: reasoning models think longer on hard questions
    },
  ).catch(() => null);
  check(r?.ok, "Study service could not make the question. Try again.", 502);
  return r.json();
}

const SKIP_BOXES = ["objectives", "questions", "command_word"];
function linkedPart(w, partId) {
  return get(
    "SELECT parts.id, parts.file FROM workspace_parts JOIN parts ON parts.id=workspace_parts.part WHERE workspace_parts.w=? AND parts.id=?",
    w, Number(partId),
  );
}
function quizChunks(w, source, limit = 10) {
  const out = [];
  const docIds = Array.isArray(source?.docs) ? source.docs.map(Number).filter(Boolean).slice(0, 50) : [];
  if (source?.part) {
    const p = linkedPart(w, source.part);
    check(p, "That library part isn't in this workspace.", 404);
    let chunks = [];
    try { chunks = JSON.parse(fs.readFileSync(path.join(partDir(p), "chunks.json"), "utf8")); } catch {}
    const scope = String(source.path || "");
    chunks = chunks.filter((c) =>
      (!scope || c.path.join(" › ").startsWith(scope)) &&
      !SKIP_BOXES.includes(c.box) &&
      !c.path.some((t) => /^exam-style/i.test(t)) &&
      c.words >= 30);
    // spread picks across subsections: one from each in turn
    const groups = {};
    for (const c of chunks) (groups[c.path.join(" › ")] ||= []).push(c);
    const lists = Object.values(groups).map((g) => g.sort(() => Math.random() - 0.5)).sort(() => Math.random() - 0.5);
    const want = docIds.length ? Math.ceil(limit / 2) : limit;
    while (out.length < want && lists.some((l) => l.length))
      for (const l of lists)
        if (l.length && out.length < want) {
          const c = l.pop();
          out.push({ id: `p${p.id}:${c.id}`, title: c.path.slice(2).join(" › ") || c.path.join(" › "), text: c.text });
        }
  }
  if (docIds.length ||  !source?.part) {
    const rest = limit - out.length;
    const rows = docIds.length
      ? all(`SELECT chunks.rowid AS id, docs.name AS title, text FROM chunks JOIN docs ON docs.id=chunks.doc
             WHERE docs.w=? AND docs.id IN (${docIds.map(() => "?").join(",")}) ORDER BY random() LIMIT ?`, w, ...docIds, rest)
      : all("SELECT chunks.rowid AS id, docs.name AS title, text FROM chunks JOIN docs ON docs.id=chunks.doc WHERE docs.w=? ORDER BY random() LIMIT ?", w, rest);
    out.push(...rows);
  }
  return out;
}

// The book's own questions (Questions boxes, Exam-style questions) as style examples
function quizExamples(w, source) {
  if (!source?.part) return [];
  const p = linkedPart(w, source.part);
  if (!p) return [];
  let chunks = [];
  try { chunks = JSON.parse(fs.readFileSync(path.join(partDir(p), "chunks.json"), "utf8")); } catch {}
  const isQ = (c) => c.box === "questions" || c.path.some((t) => /^exam-style/i.test(t));
  const scope = String(source.path || "");
  let pool = chunks.filter((c) => isQ(c) && (!scope || c.path.join(" › ").startsWith(scope)));
  if (!pool.length) pool = chunks.filter(isQ);  // none in this section: use the whole part's
  return pool.sort(() => Math.random() - 0.5).slice(0, 3)
    .map((c) => c.text.split("\n\n").slice(1).join("\n\n").slice(0, 800));
}

app.post("/api/w/:id/quiz", async (req, res) => {
  manage(req);
  const count = Math.max(1, Math.min(Number(req.body?.count) || 3, 10));
  const avoid = (Array.isArray(req.body?.avoid) ? req.body.avoid : [])
    .slice(0, 30)
    .map((q) => String(q).slice(0, 500));
  const chunks = quizChunks(req.workspace.id, req.body?.source || null);
  check(chunks.length, "Upload a document first.", 422);
    const src = req.body?.source || {};
  const difficulty = ["recall", "standard", "exam"].includes(src.difficulty) ? src.difficulty : "standard";
  const examples = [
    ...quizExamples(req.workspace.id, src),
    ...String(src.examples || "").split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean).slice(0, 5).map((s) => s.slice(0, 800)),
  ];
  res.json(await study("/quiz", {
    chunks, count, avoid, difficulty, examples,
    context: String(src.context || "").slice(0, 1500),
    model: req.workspace.provider === "openrouter" ? req.workspace.model : "",
  }));
});

app.post("/api/w/:id/quiz/improve", async (req, res) => {
  manage(req);
  res.json(await study("/improve", { text: clean(req.body?.text, 1500) }));
});

app.post("/api/w/:id/quiz/edit", async (req, res) => {
  manage(req);
  const q = req.body?.question || {};
  // The passage must belong to THIS workspace
    const ref = String(q.chunk ?? "");
  const m = ref.match(/^p(\d+):(\d+)$/);
  let chunk;
  if (m) {  // library chunk: the part must be in THIS workspace
    const p = linkedPart(req.workspace.id, m[1]);
    check(p, "Source passage not found.", 404);
    let list = [];
    try { list = JSON.parse(fs.readFileSync(path.join(partDir(p), "chunks.json"), "utf8")); } catch {}
    const c = list.find((x) => x.id === Number(m[2]));
    check(c, "Source passage not found.", 404);
    chunk = { id: ref, title: c.path.slice(2).join(" › "), text: c.text };
  } else {  // workspace upload chunk (old style)
    chunk = get(
      "SELECT chunks.rowid AS id, docs.name AS title, text FROM chunks JOIN docs ON docs.id=chunks.doc WHERE chunks.rowid=? AND docs.w=?",
      Number(ref), req.workspace.id,
    );
    check(chunk, "Source passage not found.", 404);
  }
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
    return { question, options, answer, source: String(q.source || "").slice(0, 180), chunk: /^p\d+:\d+$/.test(String(q.chunk)) ? String(q.chunk) : Number(q.chunk) || 0, solution: String(q.solution || "").slice(0, 6000), solved_by: String(q.solved_by || "").slice(0, 80), };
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

// ---------------- Library: original uploads + processed parts ----------------
const staff = (req) => check(req.user.role !== "student", "Staff only.", 403);
const partDir = (p) => path.join(data, "library", String(p.file), "parts", String(p.id));
function partStatus(p) {
  try {
    return JSON.parse(fs.readFileSync(path.join(partDir(p), "status.json"), "utf8"));
  } catch {
    return { stage: "waiting", percent: 0, message: "" };
  }
}
async function startPart(pdf, out, first, last, model, start = "parse") {
  const r = await fetch(STUDY + "/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pdf, out, first, last, model, start }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!r?.ok) {
    const msg = r ? (await r.json().catch(() => ({}))).detail || "Study service error" : "Study service is not running";
    fs.writeFileSync(path.join(out, "status.json"), JSON.stringify({ stage: "error", percent: -1, message: msg }));
  }
}
function ownPart(req) {  // owner or admin only
  const p = get("SELECT parts.*, files.owner, files.path AS pdf FROM parts JOIN files ON files.id=parts.file WHERE parts.id=?", req.params.part);
  check(p && (p.owner === req.user.id || admin(req)), "Part not found.", 404);
  return p;
}
const partInfo = (p) => ({
  id: p.id, title: p.title, first: p.first, last: p.last, file: p.file,
  fileName: p.fileName, ownerName: p.ownerName, status: partStatus(p),
  shared: all("SELECT u FROM part_shares WHERE part=?", p.id).map((r) => r.u),
  workspaces: all("SELECT w FROM workspace_parts WHERE part=?", p.id).map((r) => r.w),
});

// Upload an original PDF to my library
app.post(
  "/api/library/upload",
  (req, res, next) => { staff(req); next(); },
  express.raw({ type: "application/octet-stream", limit: "200mb" }),
  (req, res) => {
    const name = clean(req.query.name, 180);
    check(
      !/[\\/\x00-\x1f]/.test(name) && /\.pdf$/i.test(name) && Buffer.isBuffer(req.body) &&
        req.body.subarray(0, 4).toString() === "%PDF",
      "Choose a PDF file.",
    );
    const id = Number(run("INSERT INTO files(owner,name,created) VALUES(?,?,?)", req.user.id, name, Date.now()).lastInsertRowid);
    const dir = path.join(data, "library", String(id));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "original.pdf");
    fs.writeFileSync(file, req.body);
    run("UPDATE files SET path=? WHERE id=?", file, id);
    res.json({ id });
  },
);

// My library (admins see everyone's) + parts shared with me
app.get("/api/library", (req, res) => {
  staff(req);
  const files = admin(req)
    ? all("SELECT files.id, files.name, files.owner, users.name AS ownerName FROM files JOIN users ON users.id=files.owner ORDER BY files.id DESC")
    : all("SELECT files.id, files.name, files.owner, users.name AS ownerName FROM files JOIN users ON users.id=files.owner WHERE files.owner=? ORDER BY files.id DESC", req.user.id);
  const sharedWithMe = all(
    `SELECT parts.*, files.name AS fileName, users.name AS ownerName FROM part_shares
     JOIN parts ON parts.id=part_shares.part JOIN files ON files.id=parts.file
     JOIN users ON users.id=files.owner WHERE part_shares.u=?`,
    req.user.id,
  ).map(partInfo);
  res.json({
    files: files.map((f) => ({
      ...f,
      parts: all("SELECT * FROM parts WHERE file=? ORDER BY first", f.id).map(partInfo),
    })),
    sharedWithMe,
  });
});

// Delete an original (blocked if any of its parts is used in a workspace)
app.delete("/api/library/:file", (req, res) => {
  staff(req);
  const f = get("SELECT * FROM files WHERE id=?", req.params.file);
  check(f && (f.owner === req.user.id || admin(req)), "File not found.", 404);
  check(
    !get("SELECT 1 FROM workspace_parts JOIN parts ON parts.id=workspace_parts.part WHERE parts.file=?", f.id),
    "Some parts of this file are used in workspaces. Remove them from those workspaces first.",
    409,
  );
  run("DELETE FROM files WHERE id=?", f.id);
  fs.rmSync(path.join(data, "library", String(f.id)), { recursive: true, force: true });
  res.json({ ok: true });
});

// Process a page range into a new part
app.post("/api/library/:file/parts", async (req, res) => {
  staff(req);
  const f = get("SELECT * FROM files WHERE id=?", req.params.file);
  check(f && (f.owner === req.user.id || admin(req)), "File not found.", 404);
  const title = clean(req.body?.title, 120);
  const first = Number(req.body?.first), last = Number(req.body?.last);
  check(Number.isInteger(first) && Number.isInteger(last) && first >= 1 && last >= first && last - first < 400,
    "Check the page range.");
  const id = Number(run("INSERT INTO parts(file,title,first,last,created) VALUES(?,?,?,?,?)",
    f.id, title, first, last, Date.now()).lastInsertRowid);
  const dir = partDir({ file: f.id, id });
  fs.mkdirSync(dir, { recursive: true });
  await startPart(f.path, dir, first, last, String(req.body?.model || "").slice(0, 120));
  res.json({ id });
});

// Re-run processing for a part (e.g. after a failure)
app.post("/api/library/parts/:part/process", async (req, res) => {
  staff(req);
  const p = ownPart(req);
  await startPart(p.pdf, partDir(p), p.first, p.last, String(req.body?.model || "").slice(0, 120));
  res.json({ ok: true });
});

// Fast rebuild: chunks + embeddings from saved results (after manual corrections)
app.post("/api/library/parts/:part/rebuild", async (req, res) => {
  staff(req);
  const p = ownPart(req);
  check(fs.existsSync(path.join(partDir(p), "chapter.json")), "Process this part first.", 409);
  await startPart(p.pdf, partDir(p), p.first, p.last, "", "rebuild");
  res.json({ ok: true });
});

const BOX_TYPES = ["objectives", "learning_tip", "questions", "key_definitions", "investigation",
  "investigation_title", "worked_example", "activity", "command_word", "term", "other_box"];
// Headings + AI decisions + my edits, for the Review screen
app.get("/api/library/parts/:part/headings", (req, res) => {
  staff(req);
  const d = partDir(ownPart(req));
  const read = (f, def) => { try { return JSON.parse(fs.readFileSync(path.join(d, f), "utf8")); } catch { return def; } };
  res.json({ headings: read("headings.json", []), edits: read("edits.json", {}) });
});
// Save my edits (applied on top of the AI's decisions at the next rebuild)
app.post("/api/library/parts/:part/edits", (req, res) => {
  staff(req);
  const p = ownPart(req);
  const input = req.body?.edits;
  check(input && typeof input === "object", "No edits.", 400);
  const out = {};
  for (const [k, e] of Object.entries(input).slice(0, 3000)) {
    const id = Number(k);
    if (!Number.isInteger(id) || id < 0 || !e || typeof e !== "object") continue;
    const v = {};
    if (e.level !== undefined) {
      check([1, 2, 3, 4].includes(Number(e.level)), "Levels are 1 to 4.");
      v.level = Number(e.level);
    } else if (e.box !== undefined) {
      check(BOX_TYPES.includes(e.box), "Unknown box type.");
      v.box = e.box;
    }
    if (e.title) v.title = clean(e.title, 200);
    if (e.section_title) v.section_title = clean(e.section_title, 200);
    if (Object.keys(v).length) out[id] = v;
  }
  fs.writeFileSync(path.join(partDir(p), "edits.json"), JSON.stringify(out));
  res.json({ ok: true });
});

const readJSON = (dir, f, def) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return def; } };
// Formula and figure data for the Review screen
app.get("/api/library/parts/:part/review", (req, res) => {
  staff(req);
  const d = partDir(ownPart(req));
  res.json({
    formulas: readJSON(d, "formulas_index.json", []),
    latex: readJSON(d, "formulas.json", {}),
    formulaEdits: readJSON(d, "formula_edits.json", {}),
    formulaRemoved: readJSON(d, "formula_removed.json", []),
    figures: readJSON(d, "figures_index.json", []),
    figureEdits: readJSON(d, "figure_edits.json", { remove: [], captions: {} }),
  });
});
// Images for the Review screen (formula crops, figures)
app.get("/api/library/parts/:part/file/:kind/:name", (req, res) => {
  staff(req);
  const p = ownPart(req);
  check(["formulas", "figures"].includes(req.params.kind) && /^[A-Za-z0-9_.-]+\.png$/.test(req.params.name), "Not found.", 404);
  const f = path.join(partDir(p), req.params.kind, req.params.name);
  check(fs.existsSync(f), "Not found.", 404);
  res.sendFile(f);
});
// Save formula corrections: { "#/texts/123": "v = u + at" }
app.post("/api/library/parts/:part/formula-edits", (req, res) => {
  staff(req);
  const p = ownPart(req);
  const out = {};
  for (const [ref, tex] of Object.entries(req.body?.edits || {}).slice(0, 3000))
    if (/^#\/texts\/\d+$/.test(ref) && typeof tex === "string" && tex.trim()) out[ref] = tex.slice(0, 2000);
  fs.writeFileSync(path.join(partDir(p), "formula_edits.json"), JSON.stringify(out));
  res.json({ ok: true });
});
// Save figure corrections: { remove: [refs], captions: { ref: text } }
app.post("/api/library/parts/:part/figure-edits", (req, res) => {
  staff(req);
  const p = ownPart(req);
  const ok = (r) => /^#\/(pictures|texts|tables)\/\d+$/.test(r);
  const remove = (Array.isArray(req.body?.remove) ? req.body.remove : []).filter(ok).slice(0, 3000);
  const captions = {};
  for (const [ref, t] of Object.entries(req.body?.captions || {}).slice(0, 3000))
    if (ok(ref) && typeof t === "string" && t.trim()) captions[ref] = t.slice(0, 500);
  fs.writeFileSync(path.join(partDir(p), "figure_edits.json"), JSON.stringify({ remove, captions }));
  const removed = (Array.isArray(req.body?.remove) ? req.body.remove : [])
    .filter((r) => /^#\/texts\/\d+$/.test(r)).slice(0, 3000);
  fs.writeFileSync(path.join(partDir(p), "formula_removed.json"), JSON.stringify(removed));
  res.json({ ok: true });
});

// Delete a part (blocked if used in a workspace)
app.delete("/api/library/parts/:part", (req, res) => {
  staff(req);
  const p = ownPart(req);
  check(!get("SELECT 1 FROM workspace_parts WHERE part=?", p.id),
    "This part is used in workspaces. Remove it from them first.", 409);
  run("DELETE FROM parts WHERE id=?", p.id);
  fs.rmSync(partDir(p), { recursive: true, force: true });
  res.json({ ok: true });
});

// Share / unshare a part with a specific teacher
app.post("/api/library/parts/:part/share", (req, res) => {
  staff(req);
  const p = ownPart(req);
  const u = get("SELECT id, role FROM users WHERE id=?", Number(req.body?.u));
  check(u && u.role !== "student" && u.id !== p.owner, "Choose a teacher.", 400);
  run(req.body?.on ? "INSERT OR IGNORE INTO part_shares VALUES(?,?)" : "DELETE FROM part_shares WHERE part=? AND u=?",
    p.id, u.id);
  res.json({ ok: true });
});

// Add / remove a part in a workspace I manage
app.post("/api/w/:id/parts", (req, res) => {
  manage(req);
  const pid = Number(req.body?.part);
  const p = get("SELECT parts.*, files.owner FROM parts JOIN files ON files.id=parts.file WHERE parts.id=?", pid);
  check(
    p && (p.owner === req.user.id || admin(req) || get("SELECT 1 FROM part_shares WHERE part=? AND u=?", pid, req.user.id)),
    "Part not found.", 404,
  );
  if (req.body?.on) check(partStatus(p).stage === "done", "This part hasn't finished processing.", 409);
  run(req.body?.on ? "INSERT OR IGNORE INTO workspace_parts VALUES(?,?)" : "DELETE FROM workspace_parts WHERE w=? AND part=?",
    req.workspace.id, pid);
  res.json({ ok: true });
});

// Heading tree of each library part in this workspace (headings only, no text)
app.get("/api/w/:id/tree", (req, res) => {
  const parts = all(
    "SELECT parts.id, parts.file, parts.title FROM workspace_parts JOIN parts ON parts.id=workspace_parts.part WHERE workspace_parts.w=?",
    req.workspace.id,
  );
  res.json(parts.map((p) => {
    let tree = [];
    try { tree = JSON.parse(fs.readFileSync(path.join(partDir(p), "tree.json"), "utf8")); } catch {}
    let stack = [];
    return {
      part: p.id,
      title: p.title,
      nodes: tree.map((n) => {
        stack = [...stack.slice(0, n.level - 1), n.title];  // same heading path as the chunks
        return { level: n.level, title: n.title, page: n.page, path: stack.join(" › ") };
      }),
    };
  }));
});

// All chunks under one heading (and its subsections) of a linked part
app.get("/api/w/:id/preview", (req, res) => {
  check(req.user.role !== "student", "Staff only.", 403);
  const p = linkedPart(req.workspace.id, req.query.part);
  check(p, "Not found.", 404);
  const want = String(req.query.path || "");
  const items = readJSON(partDir(p), "chunks.json", [])
    .filter((c) => { const at = c.path.join(" › "); return at === want || at.startsWith(want + " › "); })
    .slice(0, 60)
    .map((c) => ({
      title: c.path.slice(2).join(" › ") || c.path.join(" › "),
      box: c.box, page: c.page, figures: c.figures,
      text: c.text.split("\n\n").slice(1).join("\n\n"),
    }));
  res.json({ part: p.id, items });
});

app.get("/api/w/:id/figure/:part/:fig", (req, res) => {
  check(/^FIG-\d+-[A-Z0-9]+$/.test(req.params.fig), "Figure not found.", 404);  // no odd file names
  const p = linkedPart(req.workspace.id, req.params.part);
  check(p, "Figure not found.", 404);
  const file = path.join(partDir(p), "figures", req.params.fig + ".png");
  check(fs.existsSync(file), "Figure not found.", 404);
  res.sendFile(file);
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
