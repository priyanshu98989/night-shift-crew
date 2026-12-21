import test from "node:test";
import assert from "node:assert/strict";
import { filterSafeIssues, isSafeIssue, extractFilePath } from "../src/sonarqube/filter.js";
import type { SonarIssue } from "../src/sonarqube/types.js";

function issue(overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: "ISSUE1",
    rule: "ts:S1",
    severity: "MINOR",
    component: "myproj:src/a.ts",
    project: "myproj",
    line: 10,
    message: "Fix this",
    type: "CODE_SMELL",
    status: "OPEN",
    ...overrides
  };
}

test("extractFilePath strips project prefix", () => {
  assert.equal(extractFilePath(issue()), "src/a.ts");
  assert.equal(extractFilePath(issue({ component: "myproj" })), null);
});

test("isSafeIssue accepts minor code smell in single file", () => {
  assert.equal(isSafeIssue(issue()), true);
});

test("isSafeIssue rejects major/security/multi-file", () => {
  assert.equal(isSafeIssue(issue({ severity: "MAJOR" })), false);
  assert.equal(isSafeIssue(issue({ type: "CODE_SMELL", rule: "typescript:S8786", severity: "MAJOR" })), true);
  assert.equal(isSafeIssue(issue({ type: "CODE_SMELL", rule: "typescript:S1234", severity: "MAJOR" })), false);
  assert.equal(isSafeIssue(issue({ type: "VULNERABILITY" })), false);
  assert.equal(isSafeIssue(issue({ type: "SECURITY_HOTSPOT" })), false);
  assert.equal(isSafeIssue(issue({ component: "myproj" })), false);
  assert.equal(isSafeIssue(issue({ tags: ["security"] })), false);
});

test("filterSafeIssues sorts and keeps only safe", () => {
  const issues = [
    issue({ key: "B", component: "myproj:src/b.ts", line: 5 }),
    issue({ key: "A", component: "myproj:src/a.ts", line: 20 }),
    issue({ key: "C", severity: "CRITICAL" })
  ];
  const safe = filterSafeIssues(issues);
  assert.deepEqual(safe.map((i) => i.key), ["A", "B"]);
});
