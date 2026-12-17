const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { createServer } = require("node:http");
test("Local app and workspace boundaries", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "study-test-"));
  let prompt, server;
  const mock = createServer(async (req, res) => {
    let data = "";
    for await (const b of req) data += b;
    prompt = JSON.parse(data);
    res.write('{"message":{"content":"Sample "},"done":false}\n');
    res.end('{"message":{"content":"[1]"},"done":true}\n');
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(async () => {
    mock.close();
    if (server?.exitCode === null) {
      server.kill();
      await once(server, "exit");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const free = createServer();
  free.listen(0, "127.0.0.1");
  await once(free, "listening");
  const port = free.address().port;
  await new Promise((r) => free.close(r));
  const base = "http://127.0.0.1:" + port;
  async function start() {
    server = spawn(process.execPath, ["server/index.js"], {
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: dir,
        OLLAMA_URL: "http://127.0.0.1:" + mock.address().port,
        OPENAI_API_KEY: "",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await once(server.stdout, "data", { signal: AbortSignal.timeout(8000) });
  }
  await start();
  function client() {
    let cookie = "";
    return async (
      route,
      body,
      status = 200,
      method = body === undefined ? "GET" : "POST",
    ) => {
      const file = Buffer.isBuffer(body);
      const res = await fetch(base + "/api/" + route, {
        method,
        headers: {
          cookie,
          "X-Workspace": "1",
          "Content-Type": file
            ? "application/octet-stream"
            : "application/json",
        },
        body: file ? body : JSON.stringify(body),
      });
      if (res.headers.has("set-cookie"))
        cookie = res.headers.get("set-cookie").split(";")[0];
      const text = await res.text();
      assert.equal(res.status, status, route + " " + text.slice(0, 160));
      return res.headers.get("content-type").includes("ndjson")
        ? text
            .trim()
            .split("\n")
            .map((s) => JSON.parse(s))
        : JSON.parse(text);
    };
  }
  const admin = client(),
    teacher = client(),
    student = client(),
    password = "test password for fixtures";
  let id, wp, uid;
  await t.test("Production UI, first admin and sign-in", async () => {
    assert.match(await (await fetch(base)).text(), /assets\//);
    await admin("workspaces", undefined, 401);
    await admin("login", { name: "admin", password, setup: true });
    await student("login", { name: "two", password, setup: true }, 409);
    await admin("users", { name: "teacher", role: "teacher", password });
    uid = (await admin("users", { name: "student", role: "student", password }))
      .id;
    await teacher("login", { name: "teacher", password });
    await student("login", { name: "student", password: "wrong" }, 401);
    await student("login", { name: "student", password });
  });
  await t.test("Teacher workspace and student restrictions", async () => {
    id = (await teacher("workspaces", { name: "Physics" })).id;
    wp = "w/" + id;
    await teacher("users", {}, 403);
    await student("workspaces", { name: "Denied" }, 403);
    assert.deepEqual(await student("workspaces"), []);
    await student(wp, undefined, 404);
    await student(wp + "/upload?name=test.txt", Buffer.from("test"), 404);
    await student(wp + "/chat", { q: "prism" }, 404);
    await teacher(wp + "/member", { id: uid, enabled: true });
    await student(wp + "/settings", {}, 403);
    await student(wp + "/upload?name=test.txt", Buffer.from("test"), 403);
    await student(wp, undefined, 403, "DELETE");
  });
  const upload = (name, buf, status = 200) =>
    teacher(wp + "/upload?name=" + name, buf, status);
  await t.test(
    "PDF, DOCX, TXT and Markdown indexing and retrieval",
    async () => {
      await upload("wrong.exe", Buffer.from("no"), 400);
      for (const [name, keyword] of [
        ["example.pdf", "prism"],
        ["example.docx", "chlorophyll"],
        ["notes.txt", "voltage"],
        ["guide.md", "sulphur"],
      ]) {
        const bytes = name.startsWith("example")
          ? fs.readFileSync(path.join(__dirname, "files", name))
          : Buffer.from("Learn about " + keyword);
        await upload(name, bytes);
        const result = await student(wp + "/chat", { q: keyword });
        assert.equal(result.at(-1).sources[0].title, name);
        if (keyword === "prism") assert.equal(result.at(-1).sources[0].page, 1);
      }
      assert.equal((await teacher(wp)).history.length, 0);
      await upload("notes.txt", Buffer.from("duplicate"), 409);
    },
  );
  await t.test(
    "Restart preserves session, workspace and citations",
    async () => {
      server.kill();
      await once(server, "exit");
      await start();
      const state = await student(wp);
      assert.equal(state.history.length, 4);
      assert.equal(state.history[0].sources[0].title, "example.pdf");
    },
  );
  await t.test(
    "Model selection, mock Ollama streaming and missing cloud key",
    async () => {
      const config = {
        name: "Physics",
        temperature: 0.3,
        model: "test",
        provider: "ollama",
      };
      await teacher(wp + "/settings", config);
      const result = await student(wp + "/chat", { q: "prism" });
      assert.equal(result[0].text + result[1].text, "Sample [1]");
      assert.match(prompt.messages.at(-1).content, /sunlight/);
      assert.equal(prompt.model, "test");
      await teacher(wp + "/settings", { ...config, provider: "openai" });
      await student(wp + "/chat", { q: "prism" }, 409);
      await teacher(wp + "/settings", { ...config, provider: "search" });
    },
  );
  await t.test(
    "Deleted content leaves search; access revocation and logout",
    async () => {
      const { docs } = await teacher(wp);
      await teacher(
        wp + "/docs/" + docs.find((d) => d.name === "example.pdf").id,
        undefined,
        200,
        "DELETE",
      );
      assert.deepEqual(
        (await student(wp + "/chat", { q: "prism" })).at(-1).sources,
        [],
      );
      await student(wp + "/chat", undefined, 200, "DELETE");
      assert.equal((await student(wp)).history.length, 0);
      await teacher(wp + "/member", { id: uid, enabled: false });
      await student(wp, undefined, 404);
      await student(wp + "/chat", { q: "prism" }, 404);
      await student("logout", {});
      await student("workspaces", undefined, 401);
      await admin(wp, undefined, 200, "DELETE");
      assert.deepEqual(await teacher("workspaces"), []);
    },
  );
});
test("OpenAI streaming parser with simulated SSE", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "study-mock-"));
  process.env.DATA_DIR = tmp;
  const { generate } = require("../server/utils/chats/stream");
  t.mock.method(global, "fetch", async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(JSON.parse(options.body).model, "test-model");
    return new Response(
      'data: {"choices":[{"delta":{"content":"Test [1]"}}]}\n\ndata: [DONE]\n\n',
    );
  });
  const result = await Array.fromAsync(
    generate(
      { provider: "openai", model: "test-model" },
      [],
      AbortSignal.timeout(1000),
    ),
  );
  assert.deepEqual(result, ["Test [1]"]);
  require("../server/db").close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
