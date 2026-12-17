import tailwind from "tailwindcss";
import { fileURLToPath } from "node:url";
const src = fileURLToPath(new URL("./src", import.meta.url)).replaceAll(
  "\\",
  "/",
);
export default {
  resolve: { alias: { "@": src } },
  esbuild: { jsx: "automatic" },
  css: { postcss: { plugins: [tailwind({ content: [src + "/**/*.jsx"] })] } },
};
