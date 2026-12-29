// Synthetic subset of a 1.59.1 JSON file, including a nested describe block.
// Attachment paths and error output are opaque, even when hostile.
const startTime = "2026-01-02T03:04:05.000Z";
const metadata = { actualWorkers: 1 };
const project = { id: "", name: "", repeatEach: 1, retries: 0, metadata };
const config = {
  version: "1.59.1",
  workers: 1,
  metadata,
  reporter: [["json"]],
  shard: null,
  projects: [project],
};
const stats = {
  startTime,
  duration: 101.5,
  expected: 1,
  unexpected: 0,
  skipped: 0,
  flaky: 0,
};
const attempt = {
  workerIndex: 0,
  parallelIndex: 0,
  status: "passed",
  duration: 5,
  errors: [],
  stdout: [{ text: "private output" }],
  stderr: [],
  retry: 0,
  startTime,
  annotations: [],
  attachments: [],
};
const item = {
  timeout: 30000,
  annotations: [],
  expectedStatus: "passed",
  projectId: "",
  projectName: "",
  results: [attempt],
  status: "expected",
};
const location = { file: "site.spec.ts", line: 2, column: 1 };
const spec = {
  ...location,
  id: "a".repeat(20) + "-" + "b".repeat(20),
  title: "site",
  ok: true,
  tags: [],
  tests: [item],
};
const error = { message: "private error" };
const secondStart = "2026-01-02T03:04:05.005Z";
const failed = {
  ...spec,
  id: "a".repeat(20) + "-" + "c".repeat(20),
  title: "login",
  ok: false,
  line: 3,
  tests: [
    {
      ...item,
      status: "unexpected",
      results: [
        {
          ...attempt,
          status: "failed",
          startTime: secondStart,
          error,
          errors: [error],
          attachments: [
            { name: "log", contentType: "text/plain", path: "../../private" },
          ],
        },
      ],
    },
  ],
};
const suite = { ...location, title: "smoke", specs: [spec] };
const passed = { config, suites: [suite], errors: [], stats };
const failure = {
  ...passed,
  stats: { ...stats, unexpected: 1 },
  suites: [
    { ...suite, specs: [spec], suites: [{ ...suite, specs: [failed] }] },
  ],
};

export {
  attempt,
  config,
  error,
  failed,
  failure,
  item,
  passed,
  spec,
  secondStart,
  stats,
  suite,
};
