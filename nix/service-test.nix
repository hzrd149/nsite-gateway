{ pkgs, module }:
pkgs.testers.runNixOSTest {
  name = "nsite-gateway";
  nodes.machine = { ... }: {
    imports = [ module ];
    environment.etc."gateway.env".text = "PUBLIC_DOMAIN=sites.example.test";
    services.nsite-gateway = {
      enable = true;
      port = 3180;
      openFirewall = true;
      environmentFile = "/etc/gateway.env";
    };
  };
  testScript = ''
    import json

    machine.wait_for_unit("nsite-gateway.service")
    machine.wait_for_open_port(3180)
    url = "http://127.0.0.1:3180"
    health = machine.succeed(f"curl -fsS -H 'Host: sites.example.test' {url}/health")
    assert json.loads(health)["status"] == "ok"
    for name, digest in [
        ("favicon.ico", "${builtins.hashFile "sha256" ../public/favicon.ico}"),
        ("styles.css", "${builtins.hashFile "sha256" ../public/styles.css}"),
    ]:
        actual = machine.succeed(f"curl -fsS {url}/{name} | sha256sum")
        assert actual.split()[0] == digest
    machine.succeed("test -s /var/lib/nsite-gateway/stats.db && test -s /var/lib/nsite-gateway/gateway.kv")
    assert machine.succeed("stat -c %a /var/cache/nsite-gateway/blobs").strip() == "700"
    machine.succeed("systemctl restart nsite-gateway.service")
    machine.wait_for_open_port(3180)
    machine.succeed(f"curl -fsS {url}/health")
  '';
}
