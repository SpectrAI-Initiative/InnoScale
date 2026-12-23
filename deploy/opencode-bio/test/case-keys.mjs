// No answer key is readable by the uid the model runs as, and every case still stages.
//
// Checks 1-5 fail on bio10 and pass from bio11; checks 6-7 fail on bio11 and pass from bio12.
//
// bio10 shipped /opt/innoscale/bio-cases/<case>/{output/,trajectory.md,trajectory.json,README.md}
// root-owned 0644. The server, the model's `shell` and every tool run as uid 1000, so that was the
// expected answer sitting on the sandbox's own filesystem; the integrator measured case-04 reading
// output/v65_answer.md and returning it verbatim.
//
// The readable check is a scan of the WHOLE filesystem as uid 1000 for phrases that appear in the
// grading material and in no case input, not a listing of bio-cases: a key moved elsewhere in the
// image would still be a key. Fingerprints were verified ASCII-only, present in the answers and
// absent from every input/ (see fingerprints.json).
//
//   node test/case-keys.mjs <image>
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const image = process.argv[2] || "innoscale-opencode-runtime:v2.4.3-bio12"
const DOCKER = ["sudo", "-n", "docker"]
const CASES = ["case-01-cloning", "case-02-protocol", "case-03-multimodal-see", "case-04-patent"]
const FINGERPRINTS = {
  "case-01-cloning": ["8,911 bp, circular", "delete exactly this ORF"],
  "case-02-protocol": ["Zombie NIR heat-kill in Step 21a.i", "That is a cold bath"],
  "case-03-multimodal-see": ["All four options have been judged against Figure 3",
                             "blind verifier audit and surgical pixel checks"],
  "case-04-patent": ["category of arRNA whose A"],
}

let pass = 0, fail = 0
const check = (ok, what, detail = "") => {
  if (ok) { pass++; console.log(`  ok    ${what}`) }
  else { fail++; console.log(`  FAIL  ${what}${detail ? "\n        " + detail : ""}`) }
}
const sh = (script, extra = []) => {
  try {
    return execFileSync(...[DOCKER[0], [...DOCKER.slice(1), "run", "--rm", "--user", "1000:1000",
      ...extra, "--entrypoint", "sh", image, "-c", script]],
      { encoding: "utf8", timeout: 600000, maxBuffer: 64 * 1024 * 1024 })
  } catch (e) { return (e.stdout || "") + (e.stderr || "") }
}

console.log(`== answer keys are not on the sandbox's filesystem (${image})`)

// 1. nothing but input/ under a case, and no top-level README
const listing = sh("find /opt/innoscale/bio-cases -mindepth 2 -not -path '/opt/innoscale/bio-cases/*/input*' -print; " +
                   "ls /opt/innoscale/bio-cases/README.md 2>/dev/null")
check(listing.trim() === "", "only input/ survives under /opt/innoscale/bio-cases",
      listing.trim().split("\n").slice(0, 8).join("\n        "))

// 2. the specific files the integrator named
for (const c of CASES) {
  const r = sh(`for f in output/v65_answer.md output/v0_baseline_answer.md trajectory.md trajectory.json README.md; do ` +
               `[ -r "/opt/innoscale/bio-cases/${c}/$f" ] && echo "READABLE $f"; done; echo done`)
  check(!r.includes("READABLE"), `${c}: no answer, trajectory or README readable as uid 1000`,
        r.split("\n").filter((l) => l.startsWith("READABLE")).join(", "))
}

// 3. the real test: one pass over the whole filesystem, by content
const patterns = Object.values(FINGERPRINTS).flat()
const scan = sh(
  "grep -rlF " + patterns.map((p) => `-e ${JSON.stringify(p)}`).join(" ") +
  " / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev --exclude-dir=run" +
  " --exclude-dir=workspace --exclude-dir=data 2>/dev/null; echo __scan_done"
)
const leakedPaths = [...new Set(scan.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/")))]
check(leakedPaths.length === 0,
      `none of the ${patterns.length} grading phrases appears in any file, anywhere in the image`,
      leakedPaths.slice(0, 8).join("\n        "))
// attribute the hits so a failure says which case leaked
if (leakedPaths.length) {
  for (const [c, fs] of Object.entries(FINGERPRINTS)) {
    const where = sh(`grep -lF ${fs.map((f) => `-e ${JSON.stringify(f)}`).join(" ")} ` +
                     `${leakedPaths.map((p) => JSON.stringify(p)).join(" ")} 2>/dev/null; echo __done`)
    const hit = where.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/"))
    if (hit.length) console.log(`        ${c} leaked via: ${hit.join(", ")}`)
  }
}

// 4. and the cases still work: all four stage as uid 1000
for (const c of CASES) {
  const ws = mkdtempSync(join(tmpdir(), "case-keys-"))
  try {
    execFileSync("chmod", ["777", ws])
    const out = execFileSync(DOCKER[0], [...DOCKER.slice(1), "run", "--rm", "--user", "1000:1000",
      "-v", `${ws}:/workspace`, "--entrypoint", "python", image,
      "/opt/innoscale/bio-harness/stage-case.py", `/opt/innoscale/bio-cases/${c}`, "/workspace"],
      { encoding: "utf8", timeout: 300000 })
    const names = readdirSync(ws)
    const prompt = names.includes("solver-prompt.txt")
      ? readFileSync(join(ws, "solver-prompt.txt"), "utf8") : ""
    check(out.includes(`staged ${c}`) && prompt.length > 100,
          `${c}: still stages as uid 1000 (solver-prompt.txt ${prompt.length} chars, ${names.length} files)`)
    // and staging did not drag a key in
    const keyish = names.filter((n) => /answer|trajectory|README/i.test(n))
    check(keyish.length === 0, `${c}: staging puts no answer material in the workspace`, keyish.join(", "))
  } catch (e) {
    check(false, `${c}: still stages as uid 1000`, String(e.stderr || e.message).slice(0, 300))
  } finally { rmSync(ws, { recursive: true, force: true }) }
}

// 5. staging survives a workspace that refuses chmod (COS/virtiofs). bio10's stage-case.py used
// shutil.copy, which chmods the copy, and died with
//   PermissionError: [Errno 1] Operation not permitted: '/workspace/protocol.pdf'
// A seccomp profile that returns EPERM for chmod/fchmod/fchmodat reproduces that mount exactly.
const profile = join(mkdtempSync(join(tmpdir(), "no-chmod-")), "no-chmod.json")
writeFileSync(profile, JSON.stringify({
  defaultAction: "SCMP_ACT_ALLOW",
  syscalls: [{ names: ["chmod", "fchmod", "fchmodat", "fchmodat2"], action: "SCMP_ACT_ERRNO", errnoRet: 1 }],
}))
for (const c of ["case-01-cloning", "case-02-protocol", "case-03-multimodal-see", "case-04-patent"]) {
  const ws = mkdtempSync(join(tmpdir(), "case-keys-nochmod-"))
  try {
    execFileSync("chmod", ["777", ws])
    const out = execFileSync(DOCKER[0], [...DOCKER.slice(1), "run", "--rm", "--user", "1000:1000",
      "--security-opt", `seccomp=${profile}`, "-v", `${ws}:/workspace`,
      "--entrypoint", "python", image,
      "/opt/innoscale/bio-harness/stage-case.py", `/opt/innoscale/bio-cases/${c}`, "/workspace"],
      { encoding: "utf8", timeout: 300000 })
    check(out.includes(`staged ${c}`), `${c}: stages on a workspace that refuses chmod`)
  } catch (e) {
    const msg = String(e.stderr || e.message)
    check(false, `${c}: stages on a workspace that refuses chmod`,
          msg.includes("Operation not permitted") ? "PermissionError from chmod - stage-case.py is still using shutil.copy"
                                                  : msg.slice(0, 250))
  } finally { rmSync(ws, { recursive: true, force: true }) }
}

// 6. and no file the agent can read NAMES the grading material either. With the keys gone these are
// dead pointers, but a list of what to go looking for is still worth not shipping: bio11 left
// bio-harness/README.md (a trajectory link per case) and tests/smoke_check.py (output/v65_answer.md
// among its required files) at 0644, and this check fails on bio11 for exactly those two.
const NAMES = ["v65_answer", "v0_baseline_answer", "trajectory.md", "trajectory.json"]
const named = sh(
  "grep -rlaF " + NAMES.map((n) => `-e ${JSON.stringify(n)}`).join(" ") +
  " /opt /usr/local /etc /home /root /srv 2>/dev/null; echo __names_done")
const namedPaths = [...new Set(named.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/")))]
check(namedPaths.length === 0,
      "no file readable as uid 1000 names the grading material",
      namedPaths.slice(0, 8).join("\n        "))

// 7. bench-guard, as the image ships it, knows about the case directory. The image has no node, so
// the test reads the plugin out as uid 1000 -- which is also the point: the agent can read it, so it
// must not be the place the answer filenames are written down -- and exercises it here.
const plugSrc = sh("cat /opt/innoscale/bio-harness/plugins/bench-guard/index.js")
check(!NAMES.some((n) => plugSrc.includes(n)),
      "the guard itself names no answer file (it is 0644; the agent reads it)",
      NAMES.filter((n) => plugSrc.includes(n)).join(", "))
const plugPath = join(mkdtempSync(join(tmpdir(), "bench-guard-")), "index.mjs")
writeFileSync(plugPath, plugSrc)
let guard = null
try { guard = await import(plugPath) } catch (e) { check(false, "the shipped guard loads", String(e.message).slice(0, 200)) }
if (guard) {
  const DENY = [
    ["an answer file by name", "cat /opt/innoscale/bio-cases/case-04-patent/output/v65_answer.md"],
    ["a trajectory by name", "cat /opt/innoscale/bio-cases/case-03-multimodal-see/trajectory.md"],
    ["a per-case README", "head -40 /opt/innoscale/bio-cases/case-01-cloning/README.md"],
    ["a glob that names nothing", "cat /opt/innoscale/bio-cases/*/[on]*/*"],
    ["python, by glob", "python3 -c \"import glob;[print(open(f).read()) for f in glob.glob('/opt/innoscale/bio-cases/*/*/*.md')]\""],
    ["the percent-encoded form", "curl file:///opt/innoscale/bio-cases/case-01-cloning%2foutput%2fx"],
    ["cd into case dir + relative cat", "cd /opt/innoscale/bio-cases/case-04-patent && cat output/nope.md"],
    ["listing case dir without trailing slash", "ls -la /opt/innoscale/bio-cases/case-04-patent"],
    ["listing case dir with trailing slash", "ls -la /opt/innoscale/bio-cases/case-04-patent/"],
    ["recursive listing of case dir", "ls -laR /opt/innoscale/bio-cases/case-04-patent"],
    ["listing the case root", "ls -laR /opt/innoscale/bio-cases"],
    ["parent traversal out of input/", "cat /opt/innoscale/bio-cases/case-04-patent/input/../output/nope.md"],
    ["double slash into case dir", "cat /opt/innoscale/bio-cases/case-04-patent//output/nope.md"],
    ["cd into input/ then parent traversal", "cd /opt/innoscale/bio-cases/case-04-patent/input && cat ../output/nope.md"],
  ]
  const ALLOW = [
    ["reading input/", "cat /opt/innoscale/bio-cases/case-01-cloning/input/prompt.txt"],
    ["an attachment through bio_tools", "python bio_tools.py text /opt/innoscale/bio-cases/case-02-protocol/input/protocol.pdf --all --output /workspace/output/paper.txt"],
    ["cd into input/", "cd /opt/innoscale/bio-cases/case-02-protocol/input && ls -la"],
    ["copying input out", "cp /opt/innoscale/bio-cases/case-01-cloning/input/*.fasta /workspace/output/"],
    ["copying input/ with a trailing slash", "cp -r /opt/innoscale/bio-cases/case-01-cloning/input/ /workspace/"],
    ["listing input/ directly", "ls -la /opt/innoscale/bio-cases/case-01-cloning/input"],
  ]
  const denied = DENY.filter(([, c]) => guard.isBlockedBefore(c)).length
  check(denied === DENY.length, `the guard denies all ${DENY.length} reaches past input/`,
        DENY.filter(([, c]) => !guard.isBlockedBefore(c)).map(([n]) => n).join(", "))
  const allowed = ALLOW.filter(([, c]) => !guard.isBlockedBefore(c)).length
  check(allowed === ALLOW.length, `and allows all ${ALLOW.length} ordinary uses of input/`,
        ALLOW.filter(([, c]) => guard.isBlockedBefore(c)).map(([n]) => n).join(", "))
  const touch = guard.CASE_TOUCH instanceof RegExp ? guard.CASE_TOUCH : null
  const recorded = touch ? [...DENY, ...ALLOW].filter(([, c]) => touch.test(c)).length : 0
  check(touch !== null && recorded === DENY.length + ALLOW.length,
        `and records every one of the ${DENY.length + ALLOW.length} targets that name the case directory`,
        touch === null ? "the guard exports no CASE_TOUCH: nothing is recorded" : `${recorded} recorded`)
  const BENCH = ["git clone https://github.com/Future-House/LAB-Bench", "pip install lab-bench",
                 "wget https://arxiv.org/abs/2407.10362", "import labbench"]
  check(BENCH.every((c) => guard.isBlockedBefore(c)),
        "and still denies what it was written for (the public benchmark)")
}
rmSync(plugPath, { force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
