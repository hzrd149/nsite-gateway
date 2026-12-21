{
  description = "Nsite gateway unit tests";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      # Use the upstream binary until nixpkgs ships the patched runtime.
      deno = pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
        pname = "deno";
        version = "2.9.9";
        src = pkgs.fetchurl {
          url = "https://github.com/denoland/deno/releases/download/v${finalAttrs.version}/deno-x86_64-unknown-linux-gnu.zip";
          hash = "sha256-ltBxp+/jEE86q2ZepM/XvoJoqbDh7NtGSLAQjakd2Qk=";
        };
        nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.unzip ];
        buildInputs = [ pkgs.stdenv.cc.cc.lib ];
        sourceRoot = ".";
        installPhase = ''
          runHook preInstall
          install -Dm755 deno "$out/bin/deno"
          runHook postInstall
        '';
      });
      test = pkgs.writeShellApplication {
        name = "nsite-gateway-test";
        runtimeInputs = [ deno ];
        text = ''
          export DENO_NO_UPDATE_CHECK=1
          export DENO_NO_PROMPT=1
          export SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
          exec deno task test --frozen
        '';
      };
      testApp = {
        type = "app";
        program = "${test}/bin/nsite-gateway-test";
        meta.description = "Run the nsite gateway unit tests";
      };
    in {
      apps.${system} = {
        default = testApp;
        test = testApp;
      };
    };
}
