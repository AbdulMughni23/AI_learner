const crypto = require("node:crypto");
const derive = require("node:util").promisify(crypto.scrypt);
const { get, run } = require("./db");
const token = () => crypto.randomBytes(32).toString("hex");
const digest = (s) => crypto.createHash("sha256").update(s).digest("hex");
function check(ok, message, status = 400) {
  if (!ok) throw Object.assign(Error(message), { codeHTTP: status });
}
function clean(value, max = 80) {
  check(
    typeof value === "string" && value.trim() && value.length <= max,
    "Check the required fields and length.",
  );
  return value.trim();
}
async function add({ name, password, role }, first = false) {
  name = clean(name, 40);
  check(["admin", "teacher", "student"].includes(role), "Invalid role.");
  check(
    typeof password === "string" &&
      password.length >= 10 &&
      password.length <= 256,
    "Use a password of 10–256 characters.",
  );
  const salt = token(),
    hash = salt + ":" + (await derive(password, salt, 64)).toString("hex");
  if (first) check(!get("SELECT id FROM users"), "Setup is complete.", 409);
  check(
    !get("SELECT id FROM users WHERE name=?", name),
    "Username already in use.",
    409,
  );
  return run(
    "INSERT INTO users(name,role,hash) VALUES(?,?,?)",
    name,
    role,
    hash,
  ).lastInsertRowid;
}
function auth(app) {
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.method !== "GET")
      check(req.get("X-Workspace") === "1", "Invalid request.", 403);
    const id = req.headers.cookie?.match(/(?:^|; *)sid=([a-f0-9]{64})/)?.[1];
    req.sid = digest(id || "");
    req.user = get(
      "SELECT u.id,name,role FROM sessions s JOIN users u ON u.id=s.user WHERE token=? AND expires>?",
      req.sid,
      Date.now(),
    );
    next();
  });
  app.get("/api/session", (req, res) =>
    res.json({ setup: !get("SELECT id FROM users"), user: req.user || null }),
  );
  let attempts = 0,
    until = 0;
  app.post("/api/login", async (req, res) => {
    if (Date.now() > until) {
      attempts = 0;
      until = Date.now() + 60000;
    }
    check(++attempts <= 30, "Please wait a minute before trying again.", 429);
    const { name, password, setup } = req.body;
    if (setup) await add({ name, password, role: "admin" }, true);
    const user = get("SELECT * FROM users WHERE name=?", clean(name, 40));
    const [salt, hash] = user?.hash.split(":") || ["unused", ""];
    check(
      typeof password === "string" && password.length <= 256,
      "Invalid password.",
    );
    const candidate = await derive(password, salt, 64);
    check(
      user && crypto.timingSafeEqual(candidate, Buffer.from(hash, "hex")),
      "Incorrect username or password.",
      401,
    );
    const sid = token(),
      duration = 8 * 3600000;
    run(
      "DELETE FROM sessions WHERE expires<=? OR token=?",
      Date.now(),
      req.sid,
    );
    run(
      "INSERT INTO sessions VALUES(?,?,?)",
      digest(sid),
      user.id,
      Date.now() + duration,
    );
    res
      .cookie("sid", sid, {
        httpOnly: true,
        sameSite: "strict",
        maxAge: duration,
        path: "/",
      })
      .json({ ok: true });
  });
  app.use("/api", (req, res, next) => {
    check(req.user, "Please sign in again.", 401);
    next();
  });
  app.post("/api/logout", (req, res) => {
    run("DELETE FROM sessions WHERE token=?", req.sid);
    res.clearCookie("sid").json({ ok: true });
  });
}
module.exports = { auth, add, clean, check };
