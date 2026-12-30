#!/usr/bin/env python3
"""Upsert DealersCloud bot keys into the VPS env file.

Reads values from the process environment. Never prints secret values.
Empty or missing values are skipped so an unset GitHub secret leaves the
existing key unchanged. Other keys in the file are preserved.

The hourly sync flags are written only when DEALERSCLOUD_DEALS_SYNC_ORG_ID
is already present. Apply mode requires that org id. On-read sync does not:
it uses the deal's organization and the bot credentials alone.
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
SYNC_FLAG_KEYS = (
    "DEALERSCLOUD_DEALS_SYNC_ENABLED",
    "DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH",
)


def quote(value: str) -> str:
    return "'" + value.replace("'", "'\"'\"'") + "'"


def file_value(lines: list[str], key: str) -> str:
    found = ""
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        name, raw = stripped.split("=", 1)
        if name == key:
            found = raw.strip().strip("'").strip('"')
    return found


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

    org_id = os.environ.get("DEALERSCLOUD_DEALS_SYNC_ORG_ID", "").strip() or file_value(lines, "DEALERSCLOUD_DEALS_SYNC_ORG_ID")
    if org_id:
        for key in SYNC_FLAG_KEYS:
            value = os.environ.get(key, "")
            if value.strip():
                updates[key] = value
    else:
        print("DealersCloud sync flags skipped: DEALERSCLOUD_DEALS_SYNC_ORG_ID is unset")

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
