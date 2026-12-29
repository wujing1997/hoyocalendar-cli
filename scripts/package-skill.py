"""Build the standalone skill with its dependency-free Node CLI."""
import argparse
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("destination", type=Path)
out = parser.parse_args().destination.resolve()
out.mkdir(parents=True, exist_ok=True)
version = json.loads((root / "package.json").read_text(encoding="utf8"))["version"]
archive = out / f"hoyocalendar-skill-{version}.zip"

with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
    for name in ("SKILL.md", "agents/openai.yaml"):
        bundle.write(root / "skills/hoyocalendar" / name, f"hoyocalendar/{name}")
    for name in (
        "package.json",
        "src/cli/calendar.js",
        "src/cli/proposal.js",
        "src/cli/cloud.js",
        "src/cli/cloud-client.js",
        "src/cli/cloud-events.js",
        "src/cli/cloud-workflow.js",
        "src/core/date-utils.js",
        "src/core/event-store.js",
    ):
        bundle.write(root / name, f"hoyocalendar/scripts/cli/{name}")
print(archive)
