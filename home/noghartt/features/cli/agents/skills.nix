# Skills shared by every harness: pinned third-party ones and our own
# (`skills/`). Pi's agent dir is hand-managed,
# so its copy is linked into `skills/` there, one link per skill, leaving
# hand-added siblings alone.
{ lib, pkgs, ... }:
let
  cursorPlugins = "41e400932eca14f289e7db717a70455256b6d388";

  skillFile =
    name: url: hash:
    pkgs.linkFarm name [
      {
        name = "SKILL.md";
        path = pkgs.fetchurl { inherit url hash; };
      }
    ];

  skills = {
    thermo-nuclear-code-quality-review =
      skillFile "thermo-nuclear-code-quality-review"
        "https://raw.githubusercontent.com/cursor/plugins/${cursorPlugins}/cursor-team-kit/skills/thermo-nuclear-code-quality-review/SKILL.md"
        "sha256-f6ygi1G2Q7Ld0INvkq8VV0REAkaF3MHmd9u7Oa6Mno8=";
    pr-babysit = ./skills/pr-babysit;
  };

  # Our `rex` skill replaces the stub `rex skill setup` installs (which only says to run
  # `rex __internal skill`), so it sits exactly where Rex puts its own: `~/.claude/skills`
  # for Claude Code, `~/.agents/skills` for Codex, OpenCode and Pi. A second copy in
  # `~/.codex/skills` or Pi's agent dir would load the same skill twice there.
  rex = ./skills/rex;
  rexStubMarker = ''Installed by "rex skill setup"'';
in
{
  programs = {
    claude-code.skills = skills // {
      inherit rex;
    };
    codex.skills = skills;
  };

  home.file.".agents/skills/rex".source = rex;

  xdg.configFile = lib.mapAttrs' (
    name: source: lib.nameValuePair "pi/agent/skills/${name}" { inherit source; }
  ) skills;

  # Rex's stub is a real directory, which would block our link. Only the stub goes: `rex skill
  # setup` leaves a `rex` skill it did not install alone (a "conflict"), and keeps its hooks.
  home.activation.removeRexSkillStub = lib.hm.dag.entryBefore [ "checkLinkTargets" ] ''
    for dir in "$HOME/.claude/skills/rex" "$HOME/.agents/skills/rex"; do
      if [ ! -L "$dir" ] && [ -f "$dir/SKILL.md" ] && [ ! -L "$dir/SKILL.md" ] \
        && grep -qF ${lib.escapeShellArg rexStubMarker} "$dir/SKILL.md"; then
        run rm -f "$dir/SKILL.md" "$dir/.DS_Store"
        run rmdir "$dir" || true
      fi
    done
  '';
}
