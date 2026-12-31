import json
import pathlib
import subprocess
import sys

out = pathlib.Path(sys.argv[1])
config = json.loads(subprocess.check_output([
    "docker", "inspect", "--format", "{{json .Config.Healthcheck.Test}}", "ouro-butler",
], text=True))
if config[0] == "CMD":
    command = config[1:]
elif config[0] == "CMD-SHELL":
    command = ["sh", "-c", config[1]]
else:
    raise RuntimeError(f"Unknown health command format: {config[0]}")
result = subprocess.run(["docker", "exec", "ouro-butler", *command], capture_output=True, text=True)
(out / "planned-health-failure.txt").write_text(result.stdout + result.stderr)
assert result.returncode != 0, "The planned missing-file health check did not fail"
assert "package-managed" in result.stdout + result.stderr, "The health check failed for another reason"
