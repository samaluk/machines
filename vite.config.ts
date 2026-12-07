import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    arrowParens: "avoid",
    ignorePatterns: [".github/workflows/pullfrog.yml", "LICENSES/**"],
  },
  lint: {
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    options: { typeAware: true, typeCheck: true },
  },
});
