{ pkgs, deno, buildDenoApplication }:
let
  inherit (pkgs) lib;
in
buildDenoApplication {
  pname = "nsite-gateway";
  version = (builtins.fromJSON (builtins.readFile ../deno.json)).version;
  inherit deno;
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../main.ts
      ../deno.json
      ../deno.lock
      ../public/favicon.ico
      ../public/styles.css
      (lib.fileset.difference ../src (lib.fileset.unions [
        ../src/helpers/__tests__
        ../src/helpers/integration
        ../src/nsite-clients.test.ts
        ../src/services/integration
      ]))
    ];
  };
  entrypoint = "main.ts";
  denoDepsHash = "sha256-Yw4BN/BVytZ8Ppc7EpW8//+kD4MvIeiV98+d4S5VuAc=";
  runFlags = [ "--vendor" "--node-modules-dir=auto" "--no-prompt" "-P=gateway" "--unstable-kv" ];
  meta = {
    description = "HTTP gateway for static websites published on Nostr";
    license = lib.licenses.mit;
  };
}
