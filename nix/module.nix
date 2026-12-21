self:
{ config, lib, pkgs, ... }:
let
  cfg = config.services.nsite-gateway;
in
{
  options.services.nsite-gateway = {
    enable = lib.mkEnableOption "nsite gateway";
    package = lib.mkPackageOption self.packages.${pkgs.stdenv.hostPlatform.system} "nsite-gateway" { };
    host = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "Address on which the gateway listens.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 3000;
      description = "TCP port on which the gateway listens.";
    };
    openFirewall = lib.mkEnableOption "opening the gateway TCP port in the firewall";
    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      example = { PUBLIC_DOMAIN = "sites.example.com"; };
      description = "Additional non-secret gateway environment variables.";
    };
    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/run/secrets/nsite-gateway.env";
      description = "Runtime path to an optional systemd environment file for secrets.";
    };
  };

  config = lib.mkIf cfg.enable {
    users.groups.nsite-gateway = { };
    users.users.nsite-gateway = {
      isSystemUser = true;
      group = "nsite-gateway";
    };
    networking.firewall.allowedTCPPorts = lib.optional cfg.openFirewall cfg.port;
    systemd.services.nsite-gateway = {
      description = "Nsite HTTP gateway";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      environment = {
        DENO_DIR = "/var/cache/nsite-gateway/deno";
        CACHE_PATH = "/var/lib/nsite-gateway/gateway.kv";
        STATS_PATH = "/var/lib/nsite-gateway/stats.db";
        BLOB_CACHE_DIR = "/var/cache/nsite-gateway/blobs";
      } // cfg.environment // {
        NSITE_HOST = cfg.host;
        NSITE_PORT = toString cfg.port;
      };
      serviceConfig = {
        ExecStart = lib.getExe cfg.package;
        Restart = "on-failure";
        RestartSec = 5;
        User = "nsite-gateway";
        Group = "nsite-gateway";
        StateDirectory = "nsite-gateway";
        StateDirectoryMode = "0700";
        CacheDirectory = "nsite-gateway";
        CacheDirectoryMode = "0700";
        WorkingDirectory = "/var/lib/nsite-gateway";
        UMask = "0077";
        NoNewPrivileges = true;
        PrivateDevices = true;
        PrivateTmp = true;
        ProtectControlGroups = true;
        ProtectHome = true;
        ProtectKernelModules = true;
        ProtectKernelTunables = true;
        ProtectSystem = "strict";
        RestrictSUIDSGID = true;
      } // lib.optionalAttrs (cfg.environmentFile != null) {
        EnvironmentFile = cfg.environmentFile;
      };
    };
  };
}
