import argparse
import os
from pathlib import Path
import shutil


def main():
    parser = argparse.ArgumentParser(description="Install the custom Codex skills in this repository.")
    parser.add_argument("--codex-home", type=Path, default=os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    parser.add_argument("--force", action="store_true", help="Replace differing skill source files.")
    args = parser.parse_args()
    source = Path(__file__).resolve().parent / "skills"
    destination = args.codex_home.expanduser() / "skills"
    files = [
        source / "feishu-cli" / "SKILL.md",
        source / "remote" / "SKILL.md",
        *sorted(path for path in (source / "remote" / "scripts").iterdir() if path.is_file()),
    ]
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
    for name in ("hosts", "threads"):
        (destination / "remote" / name).mkdir(exist_ok=True)
    print(f"Installed feishu-cli and remote in {destination}")


if __name__ == "__main__":
    main()
