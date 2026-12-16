import { URL } from "node:url";
import console from "node:console";
import process from "node:process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { strict as assert } from "node:assert";
import "./isolation.mjs";

const baseline = new URL("./baseline.json", import.meta.url);
const fixed = "ec21e801c861f1392c78b90e628c0cdfd5abd537";
const [mode, dir] = process.argv.slice(2);
const record = mode === "record";
const reports = dir || mkdtempSync(join(tmpdir(), "pre2-"));
const known = record ? {} : JSON.parse(readFileSync(baseline));
const failures = {};
const issues = [];
if (record) assert.equal(spawnSync("git", ["rev-parse", "HEAD"], {encoding:"utf8"}).stdout.trim(), fixed);
else assert.equal(known.commit, fixed);
for (const [app, path] of Object.entries({root: ".", web: "apps/web", api: "apps/api"})) {
  for (const kind of app === "api" ? ["test"] : ["lint", "test"]) {
    const id = app + "-" + kind;
    const report = join(reports, id + ".json");
    const lint = kind === "lint";
    let exit;
    if (!dir) {
      const args = lint ? ["run", "lint", "--", "--format", "json", "--output-file", report]
        : ["test", "--", "--maxWorkers=3", "--reporter=json", "--outputFile=" + report];
      exit = spawnSync("npm", ["--prefix", path, ...args], {stdio:"inherit"}).status;
    }
    const data = JSON.parse(readFileSync(report));
    const errors = [];
    if (lint) {
      assert.ok(data.length);
      for (const file of data) for (const msg of file.messages) {
        assert(!msg.fatal);
        if (msg.severity !== 2) continue;
        const text = readFileSync(file.filePath, "utf8").split("\n")[msg.line - 1]?.trim();
        errors.push([relative(".", file.filePath), msg.ruleId, msg.message.split("\n")[0], text].join(" | "));
      }
    } else {
      assert(data.numPassedTests > 0);
      let mysql = 0;
      for (const file of data.testResults) {
        const name = relative(".", file.name);
        assert(file.assertionResults.length, name + " empty suite");
        for (const test of file.assertionResults) {
          if (test.status === "passed") {
            if (/mysql|ledger\.integration/.test(name)) mysql++;
          } else if (test.status === "failed") {
            errors.push(name + " | " + test.fullName);
          } else if (name !== "apps/api/src/broker/providers/docker.e2e.test.ts") {
            issues.push("Skipped " + name + " " + test.fullName);
          }
        }
        if (file.status === "failed" && !file.assertionResults.some(t => t.status === "failed")) issues.push(name);
      }
      if (app !== "web") assert(mysql > 0, id + " requires MySQL");
      assert.equal(data.numFailedTests, errors.length);
      if (!data.success && !errors.length) issues.push(id + " runner failure");
    }
    if (!dir && exit !== (errors.length ? 1 : 0)) issues.push(id + " unexpected exit " + exit);
    failures[id] = errors.sort();
    const remaining = [...(known[id] || [])];
    for (const e of errors) {
      const index = remaining.indexOf(e);
      if (index < 0 && !record) issues.push(e);
      else if (index >= 0) remaining.splice(index, 1);
    }
    if (remaining.length) issues.push("Remove resolved entries from " + id + ":\n" + remaining.join("\n"));
    console.log(id, errors.length, "failures against", known[id]?.length || 0, "baseline entries");
  }
}
if (issues.length) { console.error(issues.join("\n")); process.exit(1); }
if (record) writeFileSync(baseline, JSON.stringify({commit:fixed, ...failures}, null, 2) + "\n");
