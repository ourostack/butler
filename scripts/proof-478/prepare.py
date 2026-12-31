import pathlib
import shutil

root = pathlib.Path(__file__).parent
source = root.parent
shutil.copytree(source / "try-release", root / "try-release", dirs_exist_ok=True)
driver = (source / "try-release.sh").read_text()
lines = driver.splitlines()
assert sum(line.startswith("newest()") for line in lines) == 1
driver = "\n".join(
    'newest() { echo "$PROOF_VERSION"; }' if line.startswith("newest()") else line
    for line in lines
) + "\n"
assert driver.count("OPTIONS=()") == 1
driver = driver.replace("OPTIONS=()", 'OPTIONS=(--version "$PROOF_VERSION")')
assert driver.count("PROCESS=$(telegram_process)") == 1
driver = driver[:driver.index("PROCESS=$(telegram_process)")]
driver += (root / "restart.sh").read_text()
(root / "try-release.sh").write_text(driver)
(root / "try-release.sh").chmod(0o755)
model = root / "try-release" / "stand-ins.mjs"
text = model.read_text()
assert text.count("function answer(body) {") == 1
text = text.replace(
    "function answer(body) {",
    (root / "replay.mjs").read_text() + "\nfunction answer(body) {\n"
    "  const replayed = replay(body); if (replayed) return replayed",
)
model.write_text(text)
