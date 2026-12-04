#!/usr/bin/env node
// Manages the vendored OpenCode pins, their build artifacts and the runtime image.
// Run without arguments for usage. Background: resource/opencode/README.md
import process from "node:process";
import { buildApp, buildCli, buildImage, packApp, packImage, prefetch } from "./lib/commands/build.mjs";
import { demo, defaultDemoImage } from "./lib/commands/demo.mjs";
import { e2e } from "./lib/commands/e2e.mjs";
import { exportPatches, initPatchwork, rebasePatches } from "./lib/commands/patchwork.mjs";
import { protocol } from "./lib/commands/protocol.mjs";
import { smoke } from "./lib/commands/smoke.mjs";
import { activatePin, applyPin, pinStatus, vendorPin, verifyPin } from "./lib/commands/vendor.mjs";
import { defaultContext } from "./lib/paths.mjs";
import { assertPinId, resolvePinId } from "./lib/pins.mjs";

const USAGE = `Usage: node resource/opencode/tools/pin.mjs <command> [options]

Commands:
  status                                 Active pin and every vendored pin
  vendor --tag <tag> [--pin <id>]        Vendor an upstream tag under resource/opencode/upstream/<id>
        [--source <url-or-path>]         Default pin id is the tag; default source is the upstream repository
  verify [--pin <id>] [--patches]        Index and working tree still hold the recorded upstream tree;
                                         with --patches, also replay the patch series on a throwaway export
  apply [--pin <id>]                     Materialize the build tree: upstream, then overlays, then patches
  patch-init [--pin <id>]                Create the git repository where patches are authored as commits
  patch-save [--pin <id>]                Export those commits as patches/<id>/*.patch
  patch-rebase [--pin <id>] --from <id>  Carry another pin's patches onto this one with git am -3.
                                         When git stops on a patch, follow its message in the patchwork
                                         directory, then run patch-save
  build-app [--pin <id>]                 Build the official App as static files in dist-app/<id>
  build-cli [--pin <id>]                 Build the CLI executable locally, for smoke tests on this machine
  build-image [--pin <id>]               Build innoscale-opencode-runtime:<id> with Docker
  prefetch [--pin <id>] [--out <dir>]    Save what an offline build needs (requirement F2): the pin's
                                         builder and runtime-base images in one tar with a manifest.
                                         Run it on a machine with network access
  pack-app [--pin <id>]                  Pack dist-app/<id> into a tarball with a checksum
  pack-image [--pin <id>] [--image <image>] [--out <file>]
                                         Save the built image as docker save writes it, gzipped, with
                                         a checksum and a manifest naming what it holds: the file handed
                                         to whoever runs sandboxes. Every blob of the archive is
                                         checked against its digest on the way out.
                                         Default dist-image/innoscale-opencode-runtime-<pin>.tar.gz
  smoke (--binary <path> | --image <image>) [--pin <id>]
                                         Run a prompt, the read tool, the file tools (write, edit, glob,
                                         grep), a question to the user, permission replies (once, always,
                                         reject), an interrupt, a model call the Relay refuses, commands the
                                         control plane denied, the Gateway's tickets (that a ticket buys no
                                         pairing code, and that one signed to outlive the hour is refused)
                                         and a session export against a mock Relay, the session flows through a
                                         mock Gateway that forwards declared routes only, as the protocol
                                         note says, and is asked for the refused routes under other
                                         spellings; ask every route what a client the Gateway admits can
                                         get, which must not be a credential nor a file outside the
                                         workspace; then stop the runtime, read the L2 database and start
                                         it again on the same data. No server password is passed unless
                                         --password is given. With an image, also that the entrypoint
                                         refuses a workspace its user cannot write to, and that a git
                                         commit works in the sandbox.
                                         Writes .build/smoke/<time>.json
  e2e [--pin <id>] [--image <image> | --binary <path>]
                                         The official App in a headless browser against one runtime through
                                         the mock Gateway, which forwards declared routes only, as the
                                         protocol note says: a streamed round, the approval card's once,
                                         always and reject, the stop button, what a reload and a failed reply
                                         each come back as, the base-path mount and the iframe fallback.
                                         Writes .build/e2e/<time>.json
  demo [--pin <id>] [--image <image> | --binary <path>]
                                         Serve a page that mounts the official App (dist-app/<id>/embed) into
                                         #opencode-slot behind a mock Gateway that proxies /api/opencode with
                                         Runtime Tickets and forwards declared routes only; prints the URL
                                         and runs until Ctrl+C
  protocol [--pin <id>]                  Write pins/<id>/protocol.md from the OpenAPI document and the
                                         newest smoke report
  activate [--pin <id>]                  Make a pin the active one; requires a passing smoke report

Options:
  --pin <id>          Act on this pin instead of the active one
  --out <dir|file>    apply and build-*: where to stage the build tree (default .build/<id>);
                      pack-app: the tarball to write
  --fresh             apply and build-*: rebuild the staging tree from scratch
  --skip-install      build-app, build-cli: reuse the dependencies already in the staging tree
  --bun <path>        build-app, build-cli: the Bun executable (default: bun on PATH, or INNOSCALE_BUN)
  --registry <url>    build-app, build-cli: npm registry for the dependency install
  --target <t>        build-cli, build-image: compile target (image default: linux-x86-64 without AVX2)
  --tag <image>       build-image: the image tag (default innoscale-opencode-runtime:<pin>)
  --lean              build-image, prefetch: skip the all-platform install inside the CLI build (less tested;
                      a bundle saved this way is smaller and builds the same way offline)
  --with-app          build-image: also export the official App into dist-app/<id> from that build
  --offline <dir>     build-image: build from a bundle that prefetch wrote, every step with --network=none
  --build-arg N=V     build-image, prefetch: extra Docker build argument, repeatable
  --model <id>        smoke, demo, e2e: the model id the Relay serves
  --secrets <mode>    smoke, demo, e2e --image: credentials as mounted files (default: files) or as env variables (env)
  --password          smoke, demo, e2e: have the Broker pass a server password as well. By default it passes
                      none: the server makes one up that nobody inside the sandbox can read, and the Gateway's
                      tickets are the only way in
  --expect-version <v> smoke: the version the runtime must report
  --no-egress         smoke, e2e with --image: the sandbox's container on a Docker network with no way
                      out, reaching the mock Relay through a link container of the same image, so that
                      the whole run proves the image needs nothing from the network but the Relay
  --dump              smoke: print every event as it arrives
  --port <n>          demo: the Gateway's port (default: a free one)
  --minutes <n>       demo: stop by itself after this many minutes instead of waiting for Ctrl+C
  --browser <path>    e2e: the Chromium-based browser to drive (default: Chrome or Edge where installed)
  --json              Print the result as JSON instead of progress text
  --help              This text

Without --pin, commands act on the active pin in resource/opencode/pins/active.json.`;

class UsageError extends Error {}

/** The options that take a value. One given without it is a mistake, not the flag being set. */
const VALUED = new Set([
  "pin", "out", "bun", "registry", "target", "tag", "offline", "build-arg", "model", "secrets", "expect-version",
  "port", "minutes", "browser", "source", "from", "smoke",
]);

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (!argument.startsWith("--")) throw new UsageError(`Unexpected argument "${argument}"`);
    const key = argument.slice(2);
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) {
      if (VALUED.has(key)) throw new UsageError(`--${key} needs a value`);
      options[key] = true;
      continue;
    }
    index += 1;
    const existing = options[key];
    if (existing === undefined) options[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else options[key] = [existing, value];
  }
  return { command, options };
}

const list = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** The value of an option every run of `command` must carry. */
function required(options, key, command) {
  const value = options[key];
  if (value === undefined || value === true) throw new UsageError(`${command} needs --${key} <value>`);
  return value;
}

async function main(argv) {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "help") {
    console.log(USAGE);
    return 0;
  }
  const { command, options } = parseArgs(argv);
  const ctx = defaultContext;
  const json = options.json === true;
  const log = json ? () => {} : console.log;
  const buildOptions = (pinId) => ({
    pinId,
    out: options.out,
    fresh: options.fresh === true,
    skipInstall: options["skip-install"] === true,
    bun: options.bun,
    registry: options.registry,
    log,
  });
  // "vendor" names a pin that does not exist yet; every other command defaults to the active pin.
  const pinIdOf = (fallback) =>
    command === "vendor" ? assertPinId(options.pin ?? fallback) : resolvePinId(ctx, options.pin);

  let result;
  switch (command) {
    case "status": {
      result = pinStatus(ctx);
      result.pins.forEach((pin) => log(`${pin.pinId === result.active ? "*" : " "} ${pin.pinId}  ${pin.tag}  ${pin.commit}`));
      if (result.pins.length === 0) log("no pins vendored yet");
      break;
    }
    case "vendor": {
      const tag = required(options, "tag", command);
      result = vendorPin(ctx, {
        tag,
        pinId: pinIdOf(tag),
        source: options.source,
        refresh: options.refresh === true,
        log,
      });
      break;
    }
    case "verify": {
      result = verifyPin(ctx, { pinId: pinIdOf(), patches: options.patches === true, log });
      if (!result.ok) return 1;
      break;
    }
    case "apply": {
      result = applyPin(ctx, { pinId: pinIdOf(), out: options.out, fresh: options.fresh === true, log });
      break;
    }
    case "patch-init": {
      result = initPatchwork(ctx, { pinId: pinIdOf(), log });
      break;
    }
    case "patch-save": {
      result = exportPatches(ctx, { pinId: pinIdOf(), log });
      break;
    }
    case "patch-rebase": {
      result = rebasePatches(ctx, { pinId: pinIdOf(), from: assertPinId(required(options, "from", command)), log });
      break;
    }
    case "build-app": {
      result = await buildApp(ctx, buildOptions(pinIdOf()));
      break;
    }
    case "build-cli": {
      result = await buildCli(ctx, { ...buildOptions(pinIdOf()), target: options.target });
      break;
    }
    case "build-image": {
      result = buildImage(ctx, {
        ...buildOptions(pinIdOf()),
        target: options.target,
        tag: options.tag,
        withApp: options["with-app"] === true,
        lean: options.lean === true,
        offline: options.offline === true ? undefined : options.offline,
        buildArgs: list(options["build-arg"]),
      });
      break;
    }
    case "prefetch": {
      result = prefetch(ctx, {
        ...buildOptions(pinIdOf()),
        target: options.target,
        lean: options.lean === true,
        buildArgs: list(options["build-arg"]),
      });
      break;
    }
    case "pack-app": {
      result = await packApp(ctx, { pinId: pinIdOf(), out: options.out, log });
      break;
    }
    case "pack-image": {
      result = await packImage(ctx, { pinId: pinIdOf(), image: typeof options.image === "string" ? options.image : undefined, out: options.out, log });
      break;
    }
    case "smoke": {
      if ((options.binary === undefined) === (options.image === undefined)) {
        throw new UsageError("smoke needs exactly one of --binary <path> or --image <image>");
      }
      result = await smoke(ctx, {
        pinId: options.pin,
        binary: options.binary,
        image: options.image,
        secrets: options.secrets,
        password: options.password === true,
        noEgress: options["no-egress"] === true,
        model: options.model,
        expectedVersion: options["expect-version"],
        dump: options.dump === true,
        log,
      });
      if (!result.ok) return 1;
      break;
    }
    case "protocol": {
      result = protocol(ctx, { pinId: pinIdOf(), smoke: options.smoke, log });
      break;
    }
    case "demo": {
      const demoPin = pinIdOf();
      result = await demo(ctx, {
        pinId: demoPin,
        binary: options.binary,
        image: options.image ?? defaultDemoImage(ctx, demoPin),
        secrets: options.secrets,
        password: options.password === true,
        model: options.model,
        port: options.port === undefined ? undefined : Number(options.port),
        minutes: options.minutes === undefined ? undefined : Number(options.minutes),
        log,
      });
      break;
    }
    case "e2e": {
      const e2ePin = pinIdOf();
      const image = options.image ?? (options.binary === undefined ? defaultDemoImage(ctx, e2ePin) : undefined);
      if ((options.binary === undefined) === (image === undefined)) {
        throw new UsageError("e2e needs exactly one of --binary <path> or --image <image>");
      }
      result = await e2e(ctx, {
        pinId: e2ePin,
        binary: options.binary,
        image,
        secrets: options.secrets,
        password: options.password === true,
        noEgress: options["no-egress"] === true,
        model: options.model,
        browser: typeof options.browser === "string" ? options.browser : undefined,
        log,
      });
      if (!result.ok) return 1;
      break;
    }
    case "activate": {
      result = activatePin(ctx, { pinId: pinIdOf(), force: options.force === true, log });
      break;
    }
    default:
      throw new UsageError(`Unknown command "${command}". Run without arguments for usage.`);
  }
  if (json) console.log(JSON.stringify(result, null, 2));
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`${error instanceof UsageError ? "usage" : "pin"}: ${error.message}`);
    process.exitCode = 1;
  },
);
