import argparse
import os
from pathlib import Path
import shutil


SKILLS = ("feishu-cli", "remote")


def main():
    parser = argparse.ArgumentParser(description="Install the custom Codex skills in this repository.")
    parser.add_argument("--codex-home", type=Path, default=os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    parser.add_argument("--force", action="store_true", help="Replace differing skill source files.")
    parser.add_argument("--skills", nargs="+", choices=SKILLS, default=SKILLS, help="Install only these skills.")
    args = parser.parse_args()
    source = Path(__file__).resolve().parent / "skills"
    destination = args.codex_home.expanduser() / "skills"
    selected = [name for name in SKILLS if name in args.skills]
    files = [source / name / "SKILL.md" for name in selected]
    if "remote" in selected:
        files.extend(sorted(path for path in (source / "remote" / "scripts").iterdir() if path.is_file()))
    copies = [(path, destination / path.relative_to(source)) for path in files]
    conflicts = [
        target for path, target in copies
        if target.exists() and target.read_text(encoding="utf-8") != path.read_text(encoding="utf-8")
    ]
    if conflicts and not args.force:
        parser.error("Local skill files differ. Review before using --force:\n" + "\n".join(map(str, conflicts)))
    for path, target in copies:
        target.parent.mkdir(parents=True, exist_ok=True)
        if path.resolve() != target.resolve():
            shutil.copy2(path, target)
    if "remote" in selected:
        for name in ("hosts", "threads"):
            (destination / "remote" / name).mkdir(exist_ok=True)
    print(f"Installed {', '.join(selected)} in {destination}")


if __name__ == "__main__":
    main()
