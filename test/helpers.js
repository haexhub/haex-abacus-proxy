import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "abacus-proxy-test-"));
}

/** A fake `abacusai` executable: prints what the script body decides. */
export function fakeCli(dir, body) {
  const file = path.join(dir, "abacusai");
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}
