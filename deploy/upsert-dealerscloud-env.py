#!/usr/bin/env python3
"""Upsert DealersCloud bot keys into the VPS env file.

Reads values from the process environment. Never prints secret values.
Empty or missing values are skipped so an unset GitHub secret leaves the
existing key unchanged. Other keys in the file are preserved.

This script writes bot credentials only. It does not turn on the closed-deal
scheduler or Suprah apply. Those flags stay whatever the VPS already has.
"""

from __future__ import annotations

import os
from pathlib import Path

ENV_PATH = Path(os.environ.get("DEALERSCLOUD_ENV_FILE", "/opt/actionauto/.env"))
CREDENTIAL_KEYS = (
    "DEALERSCLOUD_BOT_URL",
    "DEALERSCLOUD_BOT_USERNAME",
    "DEALERSCLOUD_BOT_PASSWORD",
)


def quote(value: str) -> str:
    return "'" + value.replace("'", "'\"'\"'") + "'"


def main() -> None:
    if not ENV_PATH.is_file():
        raise SystemExit("DealersCloud env upsert failed: /opt/actionauto/.env was not found")

    lines = ENV_PATH.read_text().splitlines()
    updates: dict[str, str] = {}
    for key in CREDENTIAL_KEYS:
        value = os.environ.get(key, "")
        if "\n" in value or "\r" in value:
            raise SystemExit(f"DealersCloud env upsert failed: {key} contains a newline")
        if value.strip():
            updates[key] = value

    if not updates:
        print("DealersCloud env upsert skipped: no values were provided")
        return

    seen: set[str] = set()
    out: list[str] = []
    for line in lines:
        stripped = line.strip()
        key = ""
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0]
        if key in updates:
            out.append(f"{key}={quote(updates[key])}")
            seen.add(key)
        else:
            out.append(line)
    for key, value in updates.items():
        if key not in seen:
            out.append(f"{key}={quote(value)}")
    ENV_PATH.write_text("\n".join(out) + "\n")
    print("DealersCloud env keys upserted:", ", ".join(sorted(updates)))


if __name__ == "__main__":
    main()
