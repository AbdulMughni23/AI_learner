const { transforms } = require("mammoth");
const { read: readDocx } = require("mammoth/lib/docx/docx-reader");
const { convertElementToRawText } = require("mammoth/lib/raw-text");
const { openZip } = require("mammoth/lib/unzip");
const { trashFile } = require("../../utils/files");

const preserveBreaks = transforms.run((run) => ({
  ...run,
  children: run.children.map((child) =>
    child.type === "break" ? { type: "text", value: "\n" } : child,
  ),
}));

async function asDocX({
  fullFilePath = "",
  filename = "",
  options = {},
  metadata = {},
}) {
  let content = "";
  try {
    const { value } = await readDocx(await openZip({ path: fullFilePath }));
    content = convertElementToRawText(preserveBreaks(value));
  } catch (error) {
    console.error(`Could not parse docx file ${filename}`, error);
  }

  if (!content?.trim()) {
    console.error(`Resulting text content was empty for ${filename}.`);
    if (!options.absolutePath) trashFile(fullFilePath);
    return {
      success: false,
      reason: `No text content found in ${filename}.`,
      documents: [],
    };
  }

  const document = { title: metadata.title || filename, pageContent: content };
  if (!options.absolutePath) trashFile(fullFilePath);
  return { success: true, reason: null, documents: [document] };
}

module.exports = asDocX;
