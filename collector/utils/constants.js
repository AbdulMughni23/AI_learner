exports.WATCH_DIRECTORY = require("node:os").tmpdir();
exports.SUPPORTED_FILETYPE_CONVERTERS = {
  ".txt": "./convert/asTxt",
  ".md": "./convert/asTxt",
  ".docx": "./convert/asDocx",
  ".pdf": "./convert/asPDF",
};
