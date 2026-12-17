const { Worker } = require("node:worker_threads");
const fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os");
exports.parse = async (name, data) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lean-"));
  const file = path.join(dir, "upload" + path.extname(name).toLowerCase());
  let worker;
  try {
    await fs.writeFile(file, data);
    worker = new Worker(require.resolve("../collector"), {
      workerData: { file, name },
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve([]), 30000);
      function done(chunks) {
        clearTimeout(timer);
        resolve(chunks);
      }
      worker.once("message", done);
      worker.once("error", () => done([]));
      worker.once("exit", () => done([]));
    });
  } finally {
    await worker?.terminate();
    await fs.rm(dir, { recursive: true, force: true });
  }
};
