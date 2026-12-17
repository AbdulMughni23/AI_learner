const PDFLoader = require("./PDFLoader");
module.exports = async ({ fullFilePath }) => {
  const pages = await new PDFLoader(fullFilePath).load();
  return {
    success: true,
    documents: pages.map((p) => ({
      pageContent: p.pageContent,
      page: p.metadata.loc.pageNumber,
    })),
  };
};
