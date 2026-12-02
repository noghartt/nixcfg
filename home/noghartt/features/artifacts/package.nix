# The artifacts server and its web UI (docs/artifacts.md). One npm workspace
# (shared, server, web) installed from the pinned lock, Effect UI's pkg.pr.new
# snapshot tarballs included. The build type-checks, runs the vitest suites and
# builds the UI with Vite; the server then runs from source on Node 24 (type
# stripping) over the pruned production node_modules.
{
  lib,
  buildNpmPackage,
  makeBinaryWrapper,
  nodejs_24,
  curl,
}:
let
  fs = lib.fileset;
  node = lib.getExe nodejs_24;
in
buildNpmPackage {
  pname = "artifacts";
  version = "0.1.0";

  src = fs.toSource {
    root = ./.;
    fileset = fs.unions [
      ./package.json
      ./package-lock.json
      ./.npmrc
      ./tsconfig.base.json
      ./tsconfig.json
      ./vitest.config.ts
      ./shared
      ./server
      ./tests
      (fs.difference ./web (
        fs.unions [
          (fs.maybeMissing ./web/node_modules)
          (fs.maybeMissing ./web/dist)
        ]
      ))
    ];
  };

  nodejs = nodejs_24;
  npmDepsHash = "sha256-yUAd8meWM6jkfWjxxWvFoL7kljvDDmC9WFrRJ71NP6A=";
  # Effect UI's snapshots and @effect/platform-node declare peers that npm would
  # otherwise try to resolve (redis); the lock was made the same way (.npmrc).
  npmFlags = [ "--legacy-peer-deps" ];
  # No dependency needs an install script (the native bindings come as
  # per-platform packages); fsevents' would only try node-gyp.
  npmRebuildFlags = [ "--ignore-scripts" ];

  nativeBuildInputs = [ makeBinaryWrapper ];

  # The server's tests bind 127.0.0.1 on random ports.
  __darwinAllowLocalNetworking = true;

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME"
    node_modules/.bin/tsc -p tsconfig.json
    node_modules/.bin/tsc -p web/tsconfig.json
    node_modules/.bin/vitest run
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    npm prune --omit=dev --no-save --offline --legacy-peer-deps
    # The server imports shared/ by relative path; the workspace links are not needed.
    rm -rf node_modules/@artifacts node_modules/.bin node_modules/.package-lock.json
    # Only the compiled JavaScript runs: no TypeScript sources, typings or source maps.
    rm -rf node_modules/effect/src node_modules/effect/ai-docs
    find node_modules \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete
    find node_modules -type d -empty -delete
    lib="$out/lib/artifacts"
    mkdir -p "$lib" "$out/bin"
    cp -r package.json node_modules shared server "$lib/"
    cp -r web/dist "$lib/web"
    makeWrapper ${node} "$out/bin/artifacts" \
      --add-flags "--disable-warning=ExperimentalWarning $lib/server/src/cli.ts" \
      --set-default ARTIFACTS_WEB_DIR "$lib/web"
    runHook postInstall
  '';

  # The installed CLI on the pruned node_modules: usage, then a real server
  # serving the built UI and taking a publish.
  doInstallCheck = true;
  nativeInstallCheckInputs = [ curl ];
  installCheckPhase = ''
    runHook preInstallCheck
    export HOME="$TMPDIR/home" ARTIFACTS_STATE_DIR="$TMPDIR/state" XDG_CONFIG_HOME="$TMPDIR/config"
    "$out/bin/artifacts" --help | grep -q '^usage: artifacts'
    # A subshell, so its EXIT trap stops the server whatever fails, without
    # replacing stdenv's own EXIT handler. Port 0: the system picks a free one
    # (a random port can be taken where the build shares the host's network),
    # and the banner says which.
    (
      "$out/bin/artifacts" serve --port 0 >"$TMPDIR/serve.log" &
      server=$!
      trap 'kill $server 2>/dev/null' EXIT
      for _ in $(seq 50); do grep -q '^artifacts: serving ' "$TMPDIR/serve.log" && break; sleep 0.2; done
      base=$(sed -n 's/^artifacts: serving //p' "$TMPDIR/serve.log")
      curl -sf "$base/" >/dev/null
      curl -sf -D "$TMPDIR/headers" "$base/a/anything" | grep -q '<div id="app">'
      grep -qi '^content-security-policy:.*frame-ancestors' "$TMPDIR/headers"
      # No session, no API; the one-time link from `artifacts open` (no browser over "SSH") signs in.
      test "$(curl -s -o /dev/null -w '%{http_code}' "$base/api/artifacts")" = 401
      link=$(ARTIFACTS_URL="$base" SSH_CONNECTION=check "$out/bin/artifacts" open)
      curl -s -o /dev/null -c "$TMPDIR/cookies" "$link"
      curl -sf -b "$TMPDIR/cookies" "$base/api/artifacts" | grep -q '"artifacts"'
      printf '# Smoke\n\nok\n' > "$TMPDIR/smoke.md"
      ARTIFACTS_URL="$base" "$out/bin/artifacts" publish "$TMPDIR/smoke.md" | head -1 | grep -qx "$base/a/smoke"
    )
    runHook postInstallCheck
  '';

  meta = {
    description = "Self-hosted artifacts (docs, diagrams, charts) linked to live agent sessions";
    license = lib.licenses.mit;
    mainProgram = "artifacts";
  };
}
