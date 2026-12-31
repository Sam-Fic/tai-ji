import path from "node:path";
import { fileURLToPath } from "node:url";

import { taijiTestConfig } from "../../../test-guard/factory.ts";

const dir = path.dirname(fileURLToPath(import.meta.url));

export default taijiTestConfig({
  test: {
    include: ["src/**/*.test.ts"],
    root: dir,
  },
});
