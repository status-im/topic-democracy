#!/usr/bin/env python3
"""Build RISC Zero's v3.1.0 Ethereum verifier with its pinned compiler on Linux x86-64 (including WSL)."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

COMMIT = "ff30da77ba4afdd496290ebebedb205348b15d83"
OPENZEPPELIN = "acd4ff74de833399287ed6b31b4debf6b2b35527"
COMPILER = "solc-linux-amd64-v0.8.26+commit.8a97fa7a"
SOLC_HASH = "d5f23436f443edb85d8e76906d12f0a86ce0490e7663a9e608efeb7a93f149ef"
SAFECAST_HASH = "9769274bf53f26a7c7896c526ea1980dc9bea5bf5c2a5fd04870008c4afc1de9"
cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
build = cache / "topic-democracy-verifier" / "v3.1.0"
build.mkdir(parents=True, exist_ok=True)
repo = Path(os.environ.get("RISC0_ETHEREUM_REPO", cache / "topic-democracy-risc0-v3"))
if not repo.exists():
    subprocess.run(["git", "clone", "--depth=1", "--branch=v3.1.0",
                    "https://github.com/risc0/risc0-ethereum.git", repo], check=True)
git = ["git", "-C", repo]
if subprocess.run([*git, "cat-file", "-e", COMMIT + "^{commit}"], stderr=subprocess.DEVNULL).returncode:
    subprocess.run([*git, "fetch", "--depth=1", "https://github.com/risc0/risc0-ethereum.git", COMMIT], check=True)


def source(path):
    return subprocess.check_output([*git, "show", f"{COMMIT}:{path}"]).decode()


def download(path, url, digest):
    if not path.exists():
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as pending:
            try:
                subprocess.run(["curl", "-fsSL", "--retry", "3", url], stdout=pending, check=True)
                pending.flush()
                if hashlib.sha256(Path(pending.name).read_bytes()).hexdigest() != digest:
                    raise ValueError(f"Unexpected SHA-256 for {url}")
                os.replace(pending.name, path)
            finally:
                Path(pending.name).unlink(missing_ok=True)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Unexpected SHA-256 for {path}")
    return path


known = Path.home() / ".local/share/svm/0.8.26/solc-0.8.26"
solc = download(known if known.exists() else build / COMPILER,
                "https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/" + COMPILER, SOLC_HASH)
solc.chmod(solc.stat().st_mode | 0o100)
safe = download(build / "SafeCast.sol", "https://raw.githubusercontent.com/OpenZeppelin/openzeppelin-contracts/"
                + OPENZEPPELIN + "/contracts/utils/math/SafeCast.sol", SAFECAST_HASH)
units = ["IRiscZeroVerifier", "IRiscZeroSelectable", "StructHash", "Util", "groth16/ControlID",
         "groth16/Groth16Verifier", "groth16/RiscZeroGroth16Verifier"]
sources = {"src/" + name + ".sol": {"content": source("contracts/src/" + name + ".sol")} for name in units}
sources["openzeppelin/contracts/utils/math/SafeCast.sol"] = {"content": safe.read_text()}
name = "RiscZeroGroth16Verifier"
unit = "src/groth16/" + name + ".sol"
settings = {"viaIR": True, "optimizer": {"enabled": True, "runs": 10000}, "evmVersion": "cancun",
            "metadata": {"bytecodeHash": "none"}, "outputSelection": {unit: {name: ["abi", "evm.bytecode.object"]}}}
response = json.loads(subprocess.check_output([solc, "--standard-json"],
                      input=json.dumps({"language": "Solidity", "sources": sources, "settings": settings}).encode()))
for error in response.get("errors", []):
    if error["severity"] == "error":
        sys.exit(error["formattedMessage"])


def constant(solidity, var):
    return "0x" + re.search(r"\b" + var + r'\s*=\s*hex"([a-fA-F0-9]+)"', solidity)[1]


contract = response["contracts"][unit][name]
control = sources["src/groth16/ControlID.sol"]["content"]
artifact = {"contractName": name, "commit": COMMIT, "abi": contract["abi"],
            "bytecode": {"object": "0x" + contract["evm"]["bytecode"]["object"]},
            "constructorArgs": [constant(control, "CONTROL_ROOT"), constant(control, "BN254_CONTROL_ID")]}
output = Path(sys.argv[1]) if len(sys.argv) > 1 else build / (name + ".json")
output.parent.mkdir(parents=True, exist_ok=True)
output.write_text(json.dumps(artifact, separators=(",", ":")) + "\n")
print(output.resolve())
