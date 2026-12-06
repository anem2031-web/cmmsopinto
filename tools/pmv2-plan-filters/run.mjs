import { startVitest } from "vitest/node";
import base from "../maintenance-team-tickets/execution-vitest.config.mjs";

const files = [
  "server/pmv2/simplified/router.test.ts",
  "server/pmv2/simplified/plan-filters.test.ts",
  "server/pmv2/simplified/setup-sql.test.ts",
  "server/tests/simplifiedPmv2Filters.test.ts",
  "server/tests/simplifiedPmv2Form.test.ts",
];
const runner = await startVitest("test", files, { config: false, watch: false, cache: false }, {
  ...base, test: { ...base.test, include: files },
});
process.exitCode = !runner || runner.state.getFiles().length !== files.length
  || runner.state.getFiles().some(file => file.result?.state === "fail")
  || runner.state.getUnhandledErrors().length ? 1 : 0;
await runner?.close();
