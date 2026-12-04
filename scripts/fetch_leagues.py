#!/usr/bin/env python3
"""
fetch_leagues.py - the other leagues (LCK, LPL, LCS, LCP, CBLOL), for LOOKING only.

They are not part of the fantasy game: no draft, no points, no Pick'em. The
LEC tab shows them next to the LEC - schedule and results, tables, playoffs,
teams with rosters, and per-player statistics - from the same lolesports API
and through the same functions as fetch_lolesports.py.

Per league and season it writes:

    data/leagues/<league>-<year>.json        teams, players, schedule, standings
    data/leagues/<league>-<year>-stats.json  one row per player per game
    data/leagues/index.json                  which leagues/seasons exist

Only the NEW season: a league whose newest listed season is already over is
"waiting" - no files, just a line in the index - until Riot lists the next
one. Past seasons are not fetched.

Two differences to the LEC fetcher, both deliberate:
  * Matches come from the SCHEDULE, not getCompletedEvents: for the LPL that
    call is nearly empty (2026: 5 of 249 finished series), the schedule is not.
  * New games are capped per run (--max, default 150 per league). A whole LPL
    season is ~1500 games at ~4 requests each; a scheduled run must not try to
    backfill that. The first backfill is a manual run with --max 0.

    python scripts/fetch_leagues.py                  # current season of each
    python scripts/fetch_leagues.py --max 0          # no cap (backfill)
    python scripts/fetch_leagues.py --only lpl
"""
import argparse, datetime, json, os, re, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fetch_lolesports as F   # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data", "leagues")

# (league slug, names getTeams' homeLeague may use for its teams). The major
# regions plus the two smaller ones that send teams to MSI and Worlds: LCP
# (Pacific - its teams may still be registered under PCS/VCS/LJL) and CBLOL.
LEAGUES = [("lck", ("LCK",)), ("lpl", ("LPL",)), ("lcs", ("LCS", "LTA North")),
           ("lcp", ("LCP", "PCS", "VCS", "LJL")), ("cblol-brazil", ("CBLOL", "LTA South"))]


def load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write(path, data):
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")


def year_of(t):
    """The season year in a slug. Not simply the last part: older slugs put
    it in the middle (lck_2020_split1), and "split1" sorts after "2026"."""
    found = re.findall(r"20\d\d", t["slug"]) or re.findall(r"20\d\d", t.get("startDate", ""))
    return found[-1] if found else "0000"


def one(league, home, all_teams, limit, today):
    """Fetch a league's upcoming or running season; returns its index entry."""
    tours = F.gw("getTournamentsForLeague", leagueId=league["id"])["leagues"][0]["tournaments"]
    year = max(year_of(t) for t in tours)
    season = sorted([t for t in tours if year_of(t) == year], key=lambda t: t["startDate"])
    if all(t["endDate"] < today for t in season):
        print(f"{league['slug']}: newest listed season {year} is over - waiting for the next one")
        return {"league": league["slug"], "name": league["name"], "logo": F.https(league.get("image")),
                "waiting": True, "after": year}
    print(f"{league['slug']} {year}: " + ", ".join(t["slug"] for t in season))

    sched = F.fetch_schedule(league["id"], season[0])
    for e in sched:
        d = e["start"][:10]
        e["tournament"] = next((t["slug"] for t in season if t["startDate"] <= d <= t["endDate"]), None)
    sched = [e for e in sched if e["tournament"]]
    print(f"  schedule: {len(sched)} matches, {sum(e['state'] != 'completed' for e in sched)} open")

    # teams = everyone named in this season's schedule; rosters as Riot
    # currently records them
    codes = {x["code"] for e in sched for x in e["teams"]} - {"TBD", ""}
    teams, players = F.teams_and_players(None, home=home, codes=codes, all_teams=all_teams)
    print(f"  {len(teams)} teams, {len(players)} players")

    base = os.path.join(OUT, f"{league['slug']}-{year}")
    old = load(base + "-stats.json", {})
    known = {}
    for r in old.get("games", []):
        known.setdefault(r["game"], []).append(r)

    rows, fresh_all = [], 0
    for t in season:
        done = [e for e in sched if e["tournament"] == t["slug"] and e["state"] == "completed"
                and len(e["teams"]) == 2]
        events = [{"match": {"id": e["match"], "teams": [{"code": x["code"]} for x in e["teams"]]},
                   "startTime": e["start"],
                   "_ngames": sum((x.get("wins") or 0) for x in e["teams"])} for e in done]
        left = None if limit is None else max(0, limit - fresh_all)
        r, fresh, cached = F.fetch_games(None, known, t["slug"], events=events, limit=left)
        fresh_all += fresh
        print(f"  {t['slug']}: {fresh} new, {cached} cached, {len(r)} rows")
        rows += r

    standings = {}
    for t in season:
        if t["startDate"] <= today:
            sd = F.fetch_standings(t)
            if sd:
                standings[t["slug"]] = sd

    total_games = sum(e.get("teams") and sum((x.get("wins") or 0) for x in e["teams"]) or 0
                      for e in sched if e["state"] == "completed")
    have_games = len({r["game"] for r in rows})
    now = int(time.time())
    tours_out = []
    for t in season:
        ev = [e for e in sched if e["tournament"] == t["slug"]]
        tours_out.append({"slug": t["slug"], "start": t["startDate"], "end": t["endDate"],
                          "matches": len(ev), "done": t["endDate"] < today and all(e["state"] == "completed" for e in ev)})
    write(base + ".json", {
        "league": {"slug": league["slug"], "name": league["name"], "logo": F.https(league.get("image"))},
        "season": year, "updated": now, "tournaments": tours_out,
        "teams": teams, "players": players, "schedule": sched, "standings": standings,
    })
    write(base + "-stats.json", {"league": league["slug"], "season": year, "updated": now,
                                 "games": rows, "complete": have_games >= total_games})
    print(f"  stats: {have_games}/{total_games} games" + (" (complete)" if have_games >= total_games else " - rest follows in later runs"))
    return {"league": league["slug"], "name": league["name"], "logo": F.https(league.get("image")),
            "season": year, "file": f"{league['slug']}-{year}.json", "stats": f"{league['slug']}-{year}-stats.json",
            "games": have_games, "gamesTotal": total_games, "updated": now}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--max", type=int, default=150, help="new games per league per run (0 = no cap)")
    ap.add_argument("--only", help="one league slug, e.g. lpl")
    a = ap.parse_args()
    limit = None if a.max == 0 else a.max
    today = datetime.date.today().isoformat()
    os.makedirs(OUT, exist_ok=True)

    leagues = {l["slug"]: l for l in F.gw("getLeagues")["leagues"]}
    all_teams = F.gw("getTeams")["teams"]
    index = load(os.path.join(OUT, "index.json"), {"leagues": []})
    old_entries = {e["league"]: e for e in index.get("leagues", [])}

    jobs = LEAGUES
    failed = 0
    entries = {}
    for slug, home in jobs:
        if a.only and slug != a.only:
            continue
        if slug not in leagues:
            print(f"{slug}: not in getLeagues", file=sys.stderr)
            continue
        try:
            e = one(leagues[slug], home, all_teams, limit, today)
        except Exception as ex:   # one league failing must not cost the others
            failed += 1
            print(f"!! {slug}: {ex}", file=sys.stderr)
            continue
        if e:
            entries[e["league"]] = e
        elif slug in old_entries:   # a failed run keeps what was there
            entries[slug] = old_entries[slug]

    order = {s: i for i, (s, _) in enumerate(LEAGUES)}
    out = sorted(entries.values(), key=lambda e: order.get(e["league"], 99))
    write(os.path.join(OUT, "index.json"), {"updated": int(time.time()), "leagues": out})
    print("index: " + ", ".join(e["league"] + (" (waiting)" if e.get("waiting") else " " + e["season"]) for e in out))
    return 1 if failed and failed == len(jobs) else 0


if __name__ == "__main__":
    sys.exit(main())
