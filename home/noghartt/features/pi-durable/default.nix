# pi-durable: a durable coding agent (crash-safe sessions in SQLite) with pi's
# TUI pieces, sharing pi's agent dir: logins, settings, models, skills, prompt
# templates, AGENTS.md. Source in ./src; see docs/pi-durable.md.
{
  config,
  lib,
  pkgs,
  agentPath,
  ...
}:
let
  agentDir = "${config.xdg.configHome}/pi/agent";
  chrome = config.programs.google-chrome;
  durable = pkgs.callPackage ./package.nix {
    git-twig = pkgs.callPackage ../git-twig/package.nix { };
    # The same sbx the sandbox feature installs: sandbox subagents, sessions and tools (docs/pi-durable.md).
    sbx = pkgs.callPackage ../sandbox/package.nix { };
  };
  # A port checked against another Pi is left out with a warning instead of
  # failing the host's build.
  usable =
    lib.warnIf durable.meta.broken
      "pi-durable: checked against another Pi than ${pkgs.pi-coding-agent.version}; re-port home/noghartt/features/pi-durable (docs/pi-durable.md)"
      (!durable.meta.broken);
in
{
  home.packages = lib.optional usable (
    pkgs.writeShellScriptBin "pi-durable" ''
      export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-${agentDir}}"
      # /tree opens `pi-durable follow` panes in Rex with this very wrapper, whatever PATH the pane gets.
      export PI_DURABLE_BIN="''${PI_DURABLE_BIN:-$0}"
      ${lib.optionalString chrome.enable ''
        # web_fetch renders JavaScript pages in this Chrome, headless (docs/deep-research.md).
        export PI_DURABLE_CHROME="''${PI_DURABLE_CHROME:-${chrome.package}/bin/google-chrome-stable}"
      ''}
      exec -a pi-durable ${agentPath.wrap durable}/bin/pi-durable "$@"
    ''
  );

  # Agents (subagent personas), one link per file so hand-added agents beside them survive.
  # Skills here drive pi-durable's own tools (research: its research tools and profiles,
  # docs/deep-research.md; artifacts: the artifact tool, docs/artifacts.md), so they ship
  # here rather than in cli/agents/skills.nix; one link per skill directory.
  xdg.configFile =
    lib.mapAttrs' (
      name: _: lib.nameValuePair "pi/agent/agents/${name}" { source = ./agents/${name}; }
    ) (lib.filterAttrs (name: _: lib.hasSuffix ".md" name) (builtins.readDir ./agents))
    // lib.mapAttrs' (
      name: _: lib.nameValuePair "pi/agent/skills/${name}" { source = ./skills/${name}; }
    ) (lib.filterAttrs (_: type: type == "directory") (builtins.readDir ./skills))
    // {
      # Models Pi's bundled and pi.dev catalogs do not list yet (GPT-6.3 Astra on the
      # Codex subscription); an entry replaces the catalog's own once it has that ID.
      # Shared with `pi`, which reads the same agent dir.
      "pi/agent/models.json".source = ./models.json;
    };
}
