#!/usr/bin/env python3
"""Seed SYNTHETIC RSS facts into the SCRATCH platform instance only.

Run with the api checkout's venv so the System package matches the running
instance (scripts/e2e-webapp.mjs does this):

    <api-repo>/.venv/bin/python -I seed.py base|twin|fresh

Hard-wired to the scratch root from $READLY_E2E_SCRATCH (the same root
boot.sh uses). Pins MEMOGARDEN_DATA_DIR before importing system and refuses to
write unless the env-resolved soil database sits under that root. Entry facts
go through the same Soil public API the provider runtime uses (create_fact) —
the generic `/mg add` verb only accepts baseline types.

  base    4 Subscription + 130 Entry facts (two 100-row query pages)
  twin    a re-created fact for an existing (feed, entry_id) — read-flag inheritance
  fresh   one brand-new entry — the pull's change detector + top-up walk
"""
import datetime as dt
import json
import os
import sys
from pathlib import Path

SCRATCH = Path(os.environ.get("READLY_E2E_SCRATCH") or Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "memogarden-readly-e2e")
os.environ["MEMOGARDEN_DATA_DIR"] = str(SCRATCH / "data")
os.environ.pop("MEMOGARDEN_CONFIG", None)

from system.host.environment import get_db_path  # noqa: E402
from system.soil import Fact, generate_soil_uuid, get_soil  # noqa: E402
from utils import isodatetime  # noqa: E402

# Path guard BEFORE anything is opened: the env-pinned soil db must live in
# the scratch root, or this script refuses to run.
RESOLVED = str(get_db_path("soil"))
if not RESOLVED.startswith(str(SCRATCH.resolve())):
    raise SystemExit(f"REFUSING: soil db {RESOLVED!r} is not under {SCRATCH}")

FEEDS = [
    ("alpha", "Synthetic Alpha", ["Synthetic", "Tech"]),
    ("beta", "Synthetic Beta", ["Synthetic"]),
    ("gamma", "Synthetic Gamma", []),
    ("delta", "Synthetic Delta", ["Synthetic", "Ops"]),
]
TITLES = dict((slug, title) for slug, title, _ in FEEDS)


def xml_url(slug: str) -> str:
    return f"https://scratch.invalid/{slug}.xml"


def iso(days_ago: int) -> str:
    return (dt.datetime.now(dt.UTC) - dt.timedelta(days=days_ago)).strftime("%Y-%m-%dT%H:%M:%S+00:00")


def fact(_type: str, data: dict, metadata: dict, canonical_at: str) -> Fact:
    return Fact(
        uuid=generate_soil_uuid(),
        _type=_type,
        realized_at=isodatetime.now(),
        canonical_at=canonical_at,
        data=data,
        metadata=metadata,
        integrity_hash=None,  # computed by create_fact
        fidelity="full",
    )


def subscription(slug: str) -> Fact:
    _, title, categories = next(f for f in FEEDS if f[0] == slug)
    return fact(
        "Subscription",
        {"xml_url": xml_url(slug), "title": title, "html_url": f"https://scratch.invalid/{slug}/", "categories": categories},
        {"source": "manual"},
        isodatetime.now(),
    )


def entry(slug: str, n: int, published: str, title_suffix: str = "") -> Fact:
    return fact(
        "Entry",
        {
            "entry_id": f"{slug}-{n:03d}",
            "title": f"{TITLES[slug]} article {n:03d}{title_suffix}",
            "link": f"https://scratch.invalid/{slug}/{n:03d}",
            "published": published,
            "author": "Scratch Author",
            "description": f"<p>Synthetic body {n:03d} of {TITLES[slug]}{title_suffix}. Safe to read; scratch data only.</p>",
            "content_type": "text/html",
        },
        {"source": "rss", "feed": xml_url(slug), "feed_title": TITLES[slug]},
        published,
    )


def existing(soil, _type: str, key) -> set:
    rows = soil._get_connection().execute("SELECT data, metadata FROM item WHERE _type = ?", (_type,)).fetchall()
    return {key(json.loads(r["data"]), json.loads(r["metadata"] or "{}")) for r in rows}


def main() -> None:
    mode = sys.argv[1] if len(sys.argv) > 1 else "base"
    made = 0
    with get_soil() as soil:
        have_feeds = existing(soil, "Subscription", lambda d, m: d.get("xml_url"))
        # base rows only — a re-created twin shares the identity key by design
        have_base = existing(soil, "Entry", lambda d, m: None if "(re-created)" in (d.get("title") or "") else (m.get("feed"), d.get("entry_id")))

        def create(f: Fact) -> None:
            nonlocal made
            soil.create_fact(f)
            soil.commit()
            made += 1

        if mode == "base":
            for slug, _, _ in FEEDS:
                if xml_url(slug) not in have_feeds:
                    create(subscription(slug))
            # 130 entries: alpha 50, beta 40, gamma 25, delta 15 → the Entry
            # query spans two 100-row pages; round-robin realized_at keeps the
            # feeds mixed inside every page.
            plan = [("alpha", 50), ("beta", 40), ("gamma", 25), ("delta", 15)]
            remaining = dict(plan)
            day = 0
            while any(v > 0 for v in remaining.values()):
                for slug, total in plan:
                    if remaining[slug] <= 0:
                        continue
                    n = total - remaining[slug] + 1
                    published = iso(130 - day)
                    if (xml_url(slug), f"{slug}-{n:03d}") not in have_base:
                        create(entry(slug, n, published))
                    remaining[slug] -= 1
                    day += 1
        elif mode == "twin":
            # Same (feed, entry_id) identity chain as alpha article 001, as a
            # brand-new fact with a distinguishing title.
            create(entry("alpha", 1, iso(130), " (re-created)"))
        elif mode == "fresh":
            create(entry("gamma", 901, iso(0)))
        else:
            raise SystemExit(f"unknown mode {mode!r}")

    print(json.dumps({"mode": mode, "added": made}))


if __name__ == "__main__":
    main()
