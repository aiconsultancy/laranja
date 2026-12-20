import { defineConfig, type OxfmtConfig } from "oxfmt";

export default defineConfig({
  semi: true,
  singleQuote: false,
  tabWidth: 2,
  useTabs: false,
  printWidth: 80,
  endOfLine: "lf",
  trailingComma: "all",
  sortImports: {},
  sortPackageJson: true,
  ignorePatterns: [
    ".agents/**",
    "product/**",
    "upstream/**",
    ".quality-test.*/**",
    "bun.lock",
    "**/*.md",
    "**/LICENSE",
    ".local/**",
    "tests/.effect-fence-tmp/**",
    ".arbitre/**",
  ],
} satisfies OxfmtConfig);
