// Parse outside the HTTP process. Only the server creates the temporary path.
const {
  parentPort,
  workerData: { file, name },
} = require("node:worker_threads");
const { processSingleFile } = require("./processSingleFile");
const { TextSplitter } = require("../server/utils/TextSplitter");
async function parse() {
  const result = await processSingleFile(name, {
    absolutePath: file,
    originalFilename: name,
    parseOnly: true,
  });
  if (!result.success) throw Error("Parse failed");
  const chunks = [],
    splitter = new TextSplitter({ chunkSize: 850, chunkOverlap: 100 });
  let total = 0;
  for (const { pageContent, page } of result.documents) {
    const content = pageContent.replaceAll("\0", "").trim();
    if ((total += content.length) > 1500000) throw Error("Too much text");
    for (const text of await splitter.splitText(content))
      chunks.push({ text, page: page || null });
  }
  parentPort.postMessage(chunks);
}
parse().catch(() => parentPort.postMessage([]));
