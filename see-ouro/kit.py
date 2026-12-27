"""Shared bits: a made-up agent in a throwaway home, driven through the release gate's fake servers."""
import json, sys, time
from pathlib import Path
import run_lived_in as L

BIN, TAG, OUT = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]).resolve()
ctx = L.Context(bin_dir=BIN, artifacts_dir=OUT)

def say(*a):
    print(f"[{TAG}]", *a, flush=True)

def save(name, value):
    (OUT / name).write_text(value if isinstance(value, str) else json.dumps(value, indent=1, ensure_ascii=False))
