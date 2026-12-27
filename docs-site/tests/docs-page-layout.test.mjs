import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const docsSiteDir = join(dirname(fileURLToPath(import.meta.url)), "..");

test("docs page sizes within its layout grid track instead of 100vw", async () => {
  const page = await readFile(
    join(docsSiteDir, "app", "docs", "[[...slug]]", "page.tsx"),
    "utf8",
  );
  const docsPageTag = page.match(/<DocsPage\b[\s\S]*?>/)?.[0];

  assert.ok(docsPageTag, "docs page route should render <DocsPage>");
  assert.doesNotMatch(
    docsPageTag,
    /\b100vw\b/,
    "<DocsPage> must not size itself from the viewport width (overlaps #nd-toc between 1280px and ~1440px)",
  );
  assert.doesNotMatch(
    docsPageTag,
    /\bwidth\s*:/,
    "<DocsPage> must rely on Fumadocs's w-full / max-w-[900px] sizing inside its grid track",
  );
  assert.match(
    docsPageTag,
    /\bmin-w-0\b/,
    "<DocsPage> should keep min-w-0 so wide content cannot expand the grid track",
  );
});
