import { defineConfig } from "fumadocs-mdx/config";

export default defineConfig({
  mdxOptions: {
    rehypeCodeOptions: {
      addLanguageClass: true,
      // CodeBlock reads the code from its children, which the default "html" output leaves empty.
      tokens: "jsx",
      themes: {
        light: "min-light",
        dark: "github-dark",
      },
    },
  },
});
